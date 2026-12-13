import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AdapterEvent } from '../../adapters/adapter.types.ts';
import type { BriefPart } from '../../context/brief/index.ts';
import { BriefOverBudget, platformRulesPart } from '../../context/brief/index.ts';
import type { BaseKey } from '../../context/base/index.ts';
import { DELTA_TAG, sentAfter } from '../../context/sent/index.ts';
import type { SessionBinding } from '../../conductor/model-tools/model-tools.types.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { createContextWiring, SESSION_MEMORY_MAX } from './context.ts';

/**
 * Проводка контекста (зона C) на поддельной задаче: свёртка набора отданного повторена тем же
 * `sentAfter`, что даст редьюсер зоны L, — второй вызов той же сессии видит, что уже ушло (P13).
 */

interface Row {
  kind: string;
  data: Record<string, unknown>;
}

function fakeTask() {
  const rows: Row[] = [];
  const state = {
    sent: {} as Record<string, Record<string, string>>,
    bases: [] as BaseKey[],
  };
  const task = {
    state,
    append(row: Row) {
      rows.push(row);
      if (row.kind === 'brief.sent') {
        const sid = row.data.sessionId as string;
        state.sent[sid] = sentAfter(
          state.sent[sid] ?? {},
          row.data.sections as { id: string; sha256: string; bytes: number }[],
        );
      }
      if (row.kind === 'context.base') state.bases.push(row.data as unknown as BaseKey);
    },
  };
  return { task: task as unknown as LiveTask, rows };
}

const part = (id: BriefPart['id'], text: string): BriefPart => ({ id, text, from: 'test' });
const key: BaseKey = {
  adapter: 'claude',
  cliVersion: '2.1.310',
  stepKind: 'work',
  layerHash: 'l',
  mcpHash: 'm',
};
const dirs: string[] = [];
function home(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ctx-wiring-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('createContextWiring.opening', () => {
  const rules = platformRulesPart('work', '.agentdeck/notebook.agent.md')!;
  const parts = [part('task', 'T'), part('step', 'do'), rules];

  it('D4 first call builds the brief and journals NOTHING until delivered; brief.sent comes from delivered; same parts again send nothing', () => {
    const { task, rows } = fakeTask();
    const w = createContextWiring({ homeRoot: home() });
    const first = w.opening(task, 's1', parts, 'work')!;
    expect(first.form).toBe('brief');
    expect(first.text).toContain('## reminder');
    expect(rows).toEqual([]);
    // Не дошла — строки нет, и следующий заход строит ту же вводную целиком.
    expect(w.opening(task, 's1', parts, 'work')?.form).toBe('brief');
    w.delivered(task, 's1', first);
    expect(rows.map((r) => r.kind)).toEqual(['brief.sent']);
    expect(rows[0]!.data).toEqual({ sessionId: 's1', form: 'brief', sections: first.sections });
    expect(w.opening(task, 's1', parts, 'work')).toBeNull();
    expect(rows).toHaveLength(1);
  });

  it('F-37 delivered twice with the same opening writes ONE brief.sent; a changed section after it is written as its own row', () => {
    const { task, rows } = fakeTask();
    const w = createContextWiring({ homeRoot: home() });
    const first = w.opening(task, 's1', parts, 'work')!;
    w.delivered(task, 's1', first);
    w.delivered(task, 's1', first);
    expect(rows.map((r) => r.kind)).toEqual(['brief.sent']);
    const next = w.opening(task, 's1', [...parts, part('failing', 'unit: red')], 'work')!;
    w.delivered(task, 's1', next);
    expect(rows.map((r) => r.kind)).toEqual(['brief.sent', 'brief.sent']);
  });

  it('D4 delivered near-miss: an opening without sections writes no brief.sent', () => {
    const { task, rows } = fakeTask();
    const w = createContextWiring({ homeRoot: home() });
    w.delivered(task, 's1', { form: 'delta', text: 'x', sections: [] });
    expect(rows).toEqual([]);
  });

  it('a changed section goes as a delta; the rules section is never re-sent', () => {
    const { task } = fakeTask();
    const w = createContextWiring({ homeRoot: home() });
    w.delivered(task, 's1', w.opening(task, 's1', parts, 'work')!);
    const next = w.opening(task, 's1', [...parts, part('failing', 'unit: red')], 'work')!;
    expect(next.form).toBe('delta');
    expect(next.text.startsWith(`<${DELTA_TAG}>`)).toBe(true);
    expect(next.sections.map((s) => s.id)).toEqual(['failing']);
    expect(next.text).not.toContain('## reminder');
  });

  it('another session of the same task gets its own full brief', () => {
    const { task } = fakeTask();
    const w = createContextWiring({ homeRoot: home() });
    w.delivered(task, 's1', w.opening(task, 's1', parts, 'work')!);
    expect(w.opening(task, 's2', parts, 'work')?.form).toBe('brief');
  });

  it('refusal names the bin before any session; a brief within budget is no refusal', () => {
    const w = createContextWiring({ homeRoot: home() });
    expect(w.refusal([part('step', 'x'.repeat(5000))], 'work')).toMatch(
      /brief over budget for step kind work: step \(test\) fills the step bin/,
    );
    expect(w.refusal(parts, 'work')).toBeNull();
  });

  it('over budget throws BriefOverBudget and journals nothing', () => {
    const { task, rows } = fakeTask();
    const w = createContextWiring({ homeRoot: home() });
    expect(() => w.opening(task, 's1', [part('step', 'x'.repeat(5000))], 'work')).toThrow(
      BriefOverBudget,
    );
    expect(rows).toEqual([]);
  });
});

describe('createContextWiring.pack', () => {
  it('the same pack is not re-sent once delivered; a changed diff resends only that block', () => {
    const { task, rows } = fakeTask();
    const w = createContextWiring({ homeRoot: home() });
    const input = {
      unitId: 'u1',
      baseRef: 'main',
      files: [{ path: 'a.txt', added: 1, deleted: 0, binary: false, diff: '+a' }],
      records: [],
    };
    const first = w.pack(task, 's1', input)!;
    expect(first.sections).toHaveLength(2);
    expect(rows).toEqual([]);
    w.delivered(task, 's1', first);
    expect(rows.map((r) => r.kind)).toEqual(['brief.sent']);
    expect(w.pack(task, 's1', input)).toBeNull();
    const moved = { ...input, files: [{ ...input.files[0]!, diff: '+b' }] };
    expect(w.pack(task, 's1', moved)?.sections.map((s) => s.id)).toEqual(['review-pack:diff']);
  });
});

describe('createContextWiring.base and drift', () => {
  it('measures once, caches to the home, journals context.base once per task and key', async () => {
    const root = home();
    const { task, rows } = fakeTask();
    const w = createContextWiring({ homeRoot: root, now: () => 5 });
    let probes = 0;
    const probe = async () => {
      probes += 1;
      return { bodies: [JSON.stringify({ sys: 's'.repeat(400), m: 'MARK' })], brief: 'MARK' };
    };
    const a = await w.base(task, key, probe);
    const b = await w.base(task, key, probe);
    expect(a.ok && b.ok).toBe(true);
    expect(probes).toBe(1);
    expect(rows.filter((r) => r.kind === 'context.base')).toHaveLength(1);
    const cached = JSON.parse(readFileSync(join(root, 'cache', 'base-context.json'), 'utf8'));
    expect(cached.version).toBe(1);
  });

  it('first usage beyond 20 % raises context-drift and forgets the base; later turns are not judged', async () => {
    const root = home();
    const { task, rows } = fakeTask();
    const w = createContextWiring({ homeRoot: root });
    const probe = async () => ({ bodies: ['{"m":"MARK"}'], brief: 'MARK' });
    await w.base(task, key, probe);
    w.expect('s1', key, 1000, 400);
    const binding = { sessionId: 's1' } as SessionBinding;
    const usage = (input: number) =>
      ({ type: 'usage', input, output: 0, cacheRead: 0, cacheWrite: 0 }) as unknown as AdapterEvent;
    w.onEvent(task, binding, usage(2000));
    w.onEvent(task, binding, usage(9000));
    const drift = rows.filter((r) => r.kind === 'signal');
    expect(drift).toHaveLength(1);
    expect(drift[0]!.data).toMatchObject({ signal: 'context-drift', subject: 's1' });
    await new Promise((r) => setTimeout(r, 20));
    const cached = JSON.parse(readFileSync(join(root, 'cache', 'base-context.json'), 'utf8'));
    expect(Object.keys(cached.bases)).toEqual([]);
  });

  it('F-39 unsent: the first-turn expectation armed at assembly is dropped when the word never arrived — no drift verdict later, neither from a complete expectation nor from a lone half', () => {
    const { task, rows } = fakeTask();
    const w = createContextWiring({ homeRoot: home() });
    const usage = {
      type: 'usage',
      input: 9000,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    } as unknown as AdapterEvent;
    // Обе половины (старт сессии и слово) — полное ожидание.
    w.arm('s1', key, 1000);
    w.sent('s1', 400);
    w.unsent('s1');
    w.onEvent(task, { sessionId: 's1' } as SessionBinding, usage);
    // Одна половина без второй: слово, которое не ушло, её не достроит.
    w.sent('s2', 400);
    w.unsent('s2');
    w.arm('s2', key, 1000);
    w.onEvent(task, { sessionId: 's2' } as SessionBinding, usage);
    expect(rows).toEqual([]);
  });

  it('F-46: halves that arrive after unsent (the background base measurement lands late) never build an expectation', () => {
    const { task, rows } = fakeTask();
    const w = createContextWiring({ homeRoot: home() });
    w.unsent('s1');
    w.arm('s1', key, 1000);
    w.sent('s1', 400);
    w.onEvent(
      task,
      { sessionId: 's1' } as SessionBinding,
      {
        type: 'usage',
        input: 9000,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
      } as unknown as AdapterEvent,
    );
    expect(rows).toEqual([]);
  });

  it('the memory of unsent and first-seen sessions is bounded: past the cap the oldest is forgotten, the recent ones still hold', () => {
    const { task, rows } = fakeTask();
    const w = createContextWiring({ homeRoot: home() });
    const usage = {
      type: 'usage',
      input: 9000,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    } as unknown as AdapterEvent;
    for (let i = 0; i <= SESSION_MEMORY_MAX; i += 1) {
      w.unsent(`u${i}`);
      w.onEvent(task, { sessionId: `f${i}` } as SessionBinding, usage);
    }
    for (const id of ['u0', 'f0', `u${SESSION_MEMORY_MAX}`, `f${SESSION_MEMORY_MAX}`]) {
      w.arm(id, key, 1000);
      w.sent(id, 400);
      w.onEvent(task, { sessionId: id } as SessionBinding, usage);
    }
    // Забытые (u0, f0) судятся как незнакомые сессии; недавние — по-прежнему нет.
    expect(
      rows.filter((r) => r.kind === 'signal').map((r) => (r.data as { subject: string }).subject),
    ).toEqual(['u0', 'f0']);
  });

  it('F-39 near-miss: without unsent the same expectation is judged and raises context-drift', () => {
    const { task, rows } = fakeTask();
    const w = createContextWiring({ homeRoot: home() });
    w.arm('s1', key, 1000);
    w.sent('s1', 400);
    w.onEvent(
      task,
      { sessionId: 's1' } as SessionBinding,
      {
        type: 'usage',
        input: 9000,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
      } as unknown as AdapterEvent,
    );
    expect(rows.filter((r) => r.kind === 'signal')).toHaveLength(1);
  });

  it('usage within 20 % raises nothing', () => {
    const { task, rows } = fakeTask();
    const w = createContextWiring({ homeRoot: home() });
    w.expect('s1', key, 1000, 400);
    w.onEvent(
      task,
      { sessionId: 's1' } as SessionBinding,
      {
        type: 'usage',
        input: 1050,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
      } as unknown as AdapterEvent,
    );
    expect(rows).toEqual([]);
  });
});
