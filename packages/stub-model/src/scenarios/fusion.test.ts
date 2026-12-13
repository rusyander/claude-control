import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { call } from '../clients/call.ts';
import {
  FUSION_JUDGE_DIALECT,
  FUSION_NO_CALL,
  FUSION_PLANNER_DIALECTS,
  fusionCallOf,
  fusionStepMark,
  fusionWithTools,
  startFusionStub,
  type FusionStub,
} from './fusion.mjs';

/**
 * Сценарий слияния планов (этап 18, P229): модель и шаг из запроса решают ответ — тело вызова
 * `step_done` текстом JSON, остановку потока или 500. Ход идёт через настоящий сервер заглушки и
 * клиентов-оракулов каждого диалекта планировщиков и судьи.
 */

const PLAN_A = {
  outcome: 'done',
  requirements: [],
  summary: 'a',
  units: [{ name: 'a', ownedPaths: ['src/**'] }],
};
const PLAN_B = {
  outcome: 'done',
  requirements: [],
  summary: 'b',
  units: [{ name: 'b', ownedPaths: ['lib/**'] }],
};

const WRITE_AND_PLAN = fusionWithTools(
  [{ name: 'write_file', args: { path: 'src/a.ts', content: 'edited' } }],
  PLAN_A,
);

let s: FusionStub;
beforeAll(async () => {
  s = await startFusionStub({
    models: [
      'qwen-coder',
      'gpt-codex',
      'gemini-pro',
      'gemini-plan',
      'opus',
      'constructor',
      'codex-write',
      'gemini-write',
      'qwen-bad',
    ],
    plan: {
      'codex-write': { 'plan-fusion-6:0': WRITE_AND_PLAN },
      'gemini-write': { 'plan-fusion-6:0': WRITE_AND_PLAN },
      'qwen-bad': {
        'bad-1:0': { tools: [{ name: 'write_file', args: {} }] } as never,
        'bad-2:0': { tools: 'x', done: PLAN_A } as never,
        'bad-3:0': { tools: null, done: PLAN_A } as never,
      },
      'qwen-coder': {
        'plan-fusion-1:0': PLAN_A,
        'typo:0': 'stal' as never,
        'plan-fusion-5:0': fusionWithTools(
          [{ name: 'write_file', args: { path: 'src/a.ts', content: 'edited' } }],
          PLAN_A,
        ),
      },
      'gemini-plan': { 'plan-fusion-4:0': PLAN_B },
      'gpt-codex': { 'plan-fusion-2:0': PLAN_B, 'plan-fusion-2:1': 'stall' },
      'gemini-pro': { '*': 'error' },
      opus: { 'plan:0': { ...PLAN_A, fusion: { verdict: 'pick', picked: 'C1', reasons: ['r'] } } },
    },
    usage: { opus: { input: 900, output: 120 } },
  });
});
afterAll(async () => {
  await s.close();
});

const ask = (dialect: string, model: string, key: string, signal?: AbortSignal) =>
  call(
    s.url,
    dialect as never,
    { stream: true, model, text: `plan it ${fusionStepMark(key)}`, includeUsage: true },
    signal,
  );

const textOf = (reply: unknown): string =>
  ((reply as { parts?: { kind: string; text?: string }[] }).parts ?? [])
    .filter((p) => p.kind === 'text')
    .map((p) => p.text ?? '')
    .join('');

describe('stage 18 P229: fusion scenario over the stub server', () => {
  it('the planners speak three different dialects, the judge Anthropic messages', () => {
    expect([...FUSION_PLANNER_DIALECTS]).toEqual([
      'openai-chat',
      'openai-responses',
      'google-genai',
    ]);
    expect(new Set(FUSION_PLANNER_DIALECTS).size).toBe(3);
    expect(FUSION_JUDGE_DIALECT).toBe('anthropic-messages');
  });

  it('each planner dialect returns its own plan as a step_done body', async () => {
    const qwen = await ask('openai-chat', 'qwen-coder', 'plan-fusion-1:0');
    expect(qwen.status).toBe(200);
    expect(fusionCallOf(textOf(qwen.reply))).toEqual(PLAN_A);
    const codex = await ask('openai-responses', 'gpt-codex', 'plan-fusion-2:0');
    expect(fusionCallOf(textOf(codex.reply))).toEqual(PLAN_B);
    const gemini = await ask('google-genai', 'gemini-plan', 'plan-fusion-4:0');
    expect(gemini.status).toBe(200);
    expect(fusionCallOf(textOf(gemini.reply))).toEqual(PLAN_B);
  });

  it('a turn with tools calls them, then hands the plan in the same reply', async () => {
    const got = await ask('openai-chat', 'qwen-coder', 'plan-fusion-5:0');
    const parts = (got.reply as { parts: { kind: string; name?: string; args?: unknown }[] }).parts;
    expect(parts.filter((p) => p.kind === 'tool')).toEqual([
      expect.objectContaining({
        name: 'write_file',
        args: { path: 'src/a.ts', content: 'edited' },
      }),
    ]);
    expect(fusionCallOf(textOf(got.reply))).toEqual(PLAN_A);
  });

  it('F-427 the write-tool turn holds on every planner dialect that writes: Codex responses and Gemini generateContent too', async () => {
    for (const [dialect, model] of [
      ['openai-responses', 'codex-write'],
      ['google-genai', 'gemini-write'],
    ] as const) {
      const got = await ask(dialect, model, 'plan-fusion-6:0');
      const parts = (got.reply as { parts: { kind: string; name?: string; args?: unknown }[] })
        .parts;
      expect(
        parts.filter((p) => p.kind === 'tool'),
        dialect,
      ).toEqual([
        expect.objectContaining({
          name: 'write_file',
          args: { path: 'src/a.ts', content: 'edited' },
        }),
      ]);
      expect(fusionCallOf(textOf(got.reply)), dialect).toEqual(PLAN_A);
    }
  });

  it('F-171 F-426 a request that already carries the tool result gets the plan only, never the same calls again', async () => {
    for (const dialect of ['anthropic-messages', ...FUSION_PLANNER_DIALECTS] as const) {
      const first = await call(s.url, dialect, {
        stream: true,
        model: 'qwen-coder',
        text: `plan it ${fusionStepMark('plan-fusion-5:0')}`,
      });
      const after = await call(s.url, dialect, {
        stream: true,
        model: 'qwen-coder',
        text: `plan it ${fusionStepMark('plan-fusion-5:0')}`,
        toolResult: true,
      });
      const kinds = (r: typeof first) =>
        (r.reply as { parts?: { kind: string }[] }).parts?.map((p) => p.kind) ?? [];
      expect(kinds(first), `${dialect} first`).toContain('tool');
      expect(kinds(after), `${dialect} after the tool result`).not.toContain('tool');
      expect(fusionCallOf(textOf(after.reply)), dialect).toEqual(PLAN_A);
    }
  });

  it('F-425 a half-written tools turn is a script failure, not a plan body made of it', async () => {
    for (const key of ['bad-1:0', 'bad-2:0', 'bad-3:0']) {
      const got = await ask('openai-chat', 'qwen-bad', key);
      expect(textOf(got.reply), key).toContain('STUB SCRIPT FAILED');
      expect(s.stub.requests.filter((r) => r.model === 'qwen-bad').at(-1)?.scriptError).toContain(
        'malformed tools turn',
      );
    }
  });

  it('an unknown action is a script failure, not an answer with no call', async () => {
    const got = await ask('openai-chat', 'qwen-coder', 'typo:0');
    expect(s.stub.requests.filter((r) => r.model === 'qwen-coder').at(-1)?.scriptError).toContain(
      'unknown action stal',
    );
    expect(textOf(got.reply)).toContain('STUB SCRIPT FAILED');
  });

  it('a model named like a prototype property has no plan row', async () => {
    const got = await ask('openai-chat', 'constructor', 'toString');
    expect(textOf(got.reply)).toBe(FUSION_NO_CALL);
  });

  it('fusionCallOf reads only a JSON object; anything else is no call', () => {
    expect(fusionCallOf('{bad')).toBeNull();
    expect(fusionCallOf('[1]')).toBeNull();
    expect(fusionCallOf('null')).toBeNull();
    expect(fusionCallOf(undefined)).toBeNull();
    expect(fusionCallOf(42)).toBeNull();
    expect(fusionCallOf('{"a":1}')).toEqual({ a: 1 });
  });

  it('the judge gets its verdict body with the usage of its model', async () => {
    const got = await ask(FUSION_JUDGE_DIALECT, 'opus', 'plan:0');
    expect(got.reply).toMatchObject({ kind: 'message', usage: { input: 900, output: 120 } });
    expect(fusionCallOf(textOf(got.reply))).toMatchObject({
      fusion: { verdict: 'pick', picked: 'C1' },
    });
  });

  it('error is a 500 of the model on the Google dialect; no plan row answers with no call', async () => {
    const bad = await ask('google-genai', 'gemini-pro', 'plan-fusion-3:0');
    expect(bad.status).toBe(500);
    expect(bad.reply.kind).toBe('error');
    const none = await ask('openai-chat', 'qwen-coder', 'review:0');
    expect(textOf(none.reply)).toBe(FUSION_NO_CALL);
    expect(fusionCallOf(textOf(none.reply))).toBeNull();
  });

  it('stall holds the stream until the client leaves: no outcome', async () => {
    const got = await ask(
      'openai-responses',
      'gpt-codex',
      'plan-fusion-2:1',
      AbortSignal.timeout(200),
    );
    expect(got.reply).toMatchObject({ kind: 'error', type: 'aborted' });
  });
});
