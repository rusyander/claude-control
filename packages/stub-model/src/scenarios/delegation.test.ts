import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { call } from '../clients/call.ts';
import {
  DELEGATION_DIALECTS,
  startDelegationStub,
  stepMark,
  type DelegationStub,
} from './delegation.mjs';

/**
 * Сценарий делегирования (этап 18): модель и шаг из запроса решают ответ; расход — по модели.
 * Ход идёт через настоящий сервер заглушки и клиента-оракула Anthropic messages; те же три
 * действия проверены в каждом диалекте, которым ходят делегаты (`DELEGATION_DIALECTS`).
 */

let s: DelegationStub;
beforeAll(async () => {
  s = await startDelegationStub({
    models: ['qwen-coder', 'opus', 'constructor', 'typo', 'fallback'],
    plan: {
      'qwen-coder': { 'work:0': 'stall', 'work:2': 'busy' },
      typo: { 'work:0': 'stal' as never },
      fallback: { '*': 'busy', 'work:9': 'pass' },
    },
    usage: { 'qwen-coder': { input: 300, output: 40 }, opus: { input: 900, output: 120 } },
  });
});
afterAll(async () => {
  await s.close();
});

const ask = (model: string, key: string, signal?: AbortSignal) =>
  call(
    s.url,
    'anthropic-messages',
    { stream: true, model, text: `do it ${stepMark(key)}`, includeUsage: true },
    signal,
  );

describe('stage 18: delegation scenario over the stub server', () => {
  it('pass answers with the usage of the model asked', async () => {
    const got = await ask('opus', 'work:1');
    expect(got.status).toBe(200);
    expect(got.reply).toMatchObject({
      kind: 'message',
      usage: { input: 900, output: 120 },
      parts: [{ kind: 'text', text: 'opus work:1 done' }],
    });
    const mine = await ask('qwen-coder', 'review:0');
    expect(mine.reply).toMatchObject({ usage: { input: 300, output: 40 } });
  });

  it('stall holds the stream until the client leaves: no outcome', async () => {
    const got = await ask('qwen-coder', 'work:0', AbortSignal.timeout(200));
    expect(got.reply).toMatchObject({ kind: 'error', type: 'aborted' });
  });

  it('busy is a 503 refusal, like a model server with no free slot', async () => {
    const got = await ask('qwen-coder', 'work:2');
    expect(got.status).toBe(503);
    expect(got.reply.kind).toBe('error');
  });

  it('the trace names the model of every request', async () => {
    await ask('qwen-coder', 'review:0');
    await ask('opus', 'work:1');
    expect(s.stub.requests.map((r) => r.model)).toContain('qwen-coder');
    expect(s.stub.requests.map((r) => r.model)).toContain('opus');
  });

  it('stall marks the request aborted in the trace once the client leaves', async () => {
    const before = s.stub.requests.length;
    await ask('qwen-coder', 'work:0', AbortSignal.timeout(200));
    await vi.waitFor(() => {
      const mine = s.stub.requests.slice(before).filter((r) => r.model === 'qwen-coder');
      expect(mine.at(-1)?.aborted).toBe(true);
    });
  });

  it('the fallback row `*` answers a step without its own row; an own row wins over it', async () => {
    expect((await ask('fallback', 'work:1')).status).toBe(503);
    expect((await ask('fallback', 'work:9')).status).toBe(200);
  });

  it('a request with no step mark gets an empty step name; a model with no usage row gets the default usage', async () => {
    const bare = await call(s.url, 'anthropic-messages', {
      stream: true,
      model: 'opus',
      text: 'no mark here',
      includeUsage: true,
    });
    expect(textOf(bare.reply)).toBe('opus  done');
    const defaulted = await ask('fallback', 'work:9');
    expect(defaulted.reply).toMatchObject({ usage: { input: 1000, output: 200 } });
  });

  it('an unknown action is a script failure, not a quiet pass', async () => {
    const got = await ask('typo', 'work:0');
    expect(s.stub.requests.filter((r) => r.model === 'typo').at(-1)?.scriptError).toContain(
      'unknown action stal',
    );
    expect(textOf(got.reply)).toContain('STUB SCRIPT FAILED');
  });

  it('a model named like a prototype property is not a plan row', async () => {
    const got = await ask('constructor', 'toString');
    expect(got.status).toBe(200);
    expect(textOf(got.reply)).toBe('constructor toString done');
  });

  it('without a stream the reply is the plain JSON body', async () => {
    const got = await call(s.url, 'anthropic-messages', {
      stream: false,
      model: 'opus',
      text: stepMark('work:1'),
    });
    expect(got.status).toBe(200);
    expect(textOf(got.reply)).toBe('opus work:1 done');
  });
});

const textOf = (reply: unknown): string =>
  ((reply as { parts?: { kind: string; text?: string }[] }).parts ?? [])
    .filter((p) => p.kind === 'text')
    .map((p) => p.text ?? '')
    .join('');

/** Диалекты делегатов: Claude — Anthropic, Qwen/Goose/Kimi/OpenCode — chat, Codex — responses, Gemini — Google. */
describe('stage 18: every delegate dialect gets the same plan and usage', () => {
  it('the scenario names exactly the four wire protocols of the stub', () => {
    expect([...DELEGATION_DIALECTS]).toEqual([
      'anthropic-messages',
      'openai-chat',
      'openai-responses',
      'google-genai',
    ]);
  });

  describe.each(DELEGATION_DIALECTS)('%s', (dialect) => {
    const ask = (model: string, key: string, signal?: AbortSignal) =>
      call(
        s.url,
        dialect,
        { stream: true, model, text: `do it ${stepMark(key)}`, includeUsage: true },
        signal,
      );

    it('pass: text names the model and step, usage is that of the model asked', async () => {
      const mine = await ask('qwen-coder', 'review:0');
      expect(mine.status).toBe(200);
      expect(mine.reply).toMatchObject({
        kind: 'message',
        usage: { input: 300, output: 40 },
        parts: [{ kind: 'text', text: 'qwen-coder review:0 done' }],
      });
      const top = await ask('opus', 'work:1');
      expect(top.reply).toMatchObject({
        usage: { input: 900, output: 120 },
        parts: [{ kind: 'text', text: 'opus work:1 done' }],
      });
    });

    it('stall: no outcome once the client leaves', async () => {
      const got = await ask('qwen-coder', 'work:0', AbortSignal.timeout(200));
      expect(got.reply).toMatchObject({ kind: 'error', type: 'aborted' });
    });

    it('busy: a 503 refusal', async () => {
      const got = await ask('qwen-coder', 'work:2');
      expect(got.status).toBe(503);
      expect(got.reply.kind).toBe('error');
    });

    it('the trace records the dialect and the model of the request', async () => {
      await ask('qwen-coder', 'review:0');
      expect(s.stub.requests.some((r) => r.dialect === dialect && r.model === 'qwen-coder')).toBe(
        true,
      );
    });
  });
});
