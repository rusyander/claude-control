import type { CheckRecord } from '@agentdeck/contracts/core/records';
import { describe, expect, it } from 'vitest';
import { fixtureEntry, fixtureRegistry } from '../../verifier/__fixtures__/registry.ts';
import { red } from '../../verifier/red/__fixtures__/record.ts';
import type { RunResult, RunSpec } from '../../verifier/run/run.types.ts';
import type { RecordDraft } from '../../verifier/store/index.ts';
import { retryOnBase, type BaseRetryInput } from './base-retry.ts';

/**
 * F12 повтор на дереве базы: ровно названные тесты записи финала, шаблоном повтора проверки, в
 * пакете теста (F10 c) — файл раннера приводится к форме записи единицы (от корня репо); запись —
 * разряд `retry` под ключом базы, одна на группу. Нет шаблона или записи финала — не гоняется.
 *
 * @covers conductor/outcomes/base-retry.ts
 */

const BASE_KEY = 'b'.repeat(64);
const X = { file: 'apps/app/src/x.test.ts', name: 'xy works' };
const L = { file: 'apps/app/src/legacy.test.ts', name: 'legacy stays red' };
const entry = fixtureEntry({
  id: 'ci',
  unit: 'project',
  filter: undefined,
  retry: {
    kind: 'vitest',
    argv: ['pnpm', 'exec', 'vitest', 'run', '{files}', '-t', '{tests}'],
    units: ['app'],
  },
});
const FLAG = { file: 'apps/app/src/f.test.ts', name: '-u' };
const WHOLE = { file: 'apps/app/src/w.test.ts', name: '[ apps/app/src/w.test.ts ]' };
const finalRec: CheckRecord = red([L, X, FLAG, WHOLE], {
  key: 'f'.repeat(64),
  checkId: 'ci',
  unit: '.',
});

function result(over: Partial<RunResult>): RunResult {
  return {
    end: 'exit',
    exit: 1,
    signal: null,
    ms: 5,
    log: 'FAIL src/x.test.ts > xy works\n',
    logBytes: 30,
    truncated: false,
    failing: [{ file: 'src/x.test.ts', name: 'xy works' }],
    failedCount: 1,
    passing: [],
    standEpoch: null,
    standMoved: false,
    temp: { removed: true },
    ...over,
  };
}

function setup(over: Partial<BaseRetryInput> = {}) {
  const specs: RunSpec[] = [];
  const drafts: RecordDraft[] = [];
  const input: BaseRetryInput = {
    entry,
    registry: fixtureRegistry({ checks: [entry] }),
    unit: '.',
    retry: { of: finalRec.id, tests: [X.name] },
    key: { key: BASE_KEY, parts: finalRec.parts },
    baseDir: 'C:/tmp/base-1',
    env: { PATH: 'x' },
    taskId: '0192f000-0000-7000-8000-0000000000aa',
    store: {
      record: (id) => (id === finalRec.id ? { value: finalRec } : { unknown: 'no such record' }),
      write: (draft) => {
        drafts.push(draft);
        return { value: `${BASE_KEY}.${drafts.length}` };
      },
    },
    run: async (spec) => {
      specs.push(spec);
      return result({});
    },
    newId: () => '0192f000-0000-7000-8000-0000000000bb',
    now: () => 500,
    tempRoot: 'C:/tmp',
    deadlineMs: 60_000,
    ...over,
  };
  return { input, specs, drafts };
}

describe('F12 retryOnBase', () => {
  it('runs the named test FILE whole in its package on the base tree, no name filter; the record is grade retry under the base key, files from the repo root', async () => {
    const { input, specs, drafts } = setup();
    expect(await retryOnBase(input)).toBe(`retry fail ${BASE_KEY}.1`);
    expect(specs).toHaveLength(1);
    // Шаблон без `filesFrom: 'unit'` идёт от корня проверки: файл — от корня репо.
    expect(specs[0]?.argv).toEqual(['pnpm', 'exec', 'vitest', 'run', 'apps/app/src/x.test.ts']);
    expect(specs[0]?.entry.filter?.argv).not.toContain('-t');
    expect(specs[0]?.cwd).toBe('C:/tmp/base-1');
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      key: BASE_KEY,
      checkId: 'ci',
      unit: '.',
      grade: 'retry',
      origin: 'core',
      verdict: { kind: 'fail', reason: 'red' },
      startedAt: 500,
      retries: [],
      envPrepared: true,
      failedCount: 1,
      failing: [X],
    });
  });

  it('a green base retry is written with its passing tests', async () => {
    const green = result({
      exit: 0,
      failing: [],
      failedCount: 0,
      passing: [{ file: 'src/x.test.ts', name: 'xy works' }],
      // Узкий зелёный засчитан, только если раннер назвал хоть один выполненный тест (итог vitest).
      log: ' ✓ src/x.test.ts > xy works\n\n Test Files  1 passed (1)\n      Tests  1 passed (1)\n',
    });
    const { input, drafts } = setup({ run: async () => green });
    expect(await retryOnBase(input)).toBe(`retry pass ${BASE_KEY}.1`);
    expect(drafts[0]?.passing).toEqual([X]);
  });

  it('a red base retry that named an existing ignored file keeps it in the record (namedPresent); a run that named none writes no field', async () => {
    const named = setup({ run: async () => result({ namedPresent: ['.env.local'] }) });
    expect(await retryOnBase(named.input)).toBe(`retry fail ${BASE_KEY}.1`);
    expect(named.drafts[0]?.namedPresent).toEqual(['.env.local']);
    const bare = setup();
    await retryOnBase(bare.input);
    expect(bare.drafts[0]).not.toHaveProperty('namedPresent');
  });

  it('nothing runs without a retry template, with a template that takes no files, or without the final record', async () => {
    const noTemplate = setup({ entry: fixtureEntry({ id: 'ci', filter: undefined }) });
    const noFiles = setup({
      entry: fixtureEntry({
        id: 'ci',
        filter: undefined,
        retry: { kind: 'pytest', argv: ['pytest', '-q', '{tests}'] },
      }),
    });
    for (const s of [noTemplate, noFiles])
      expect(await retryOnBase(s.input)).toBe(
        'base retry: the check retry template takes no files',
      );
    const noRecord = setup({ retry: { of: 'gone', tests: [X.name] } });
    expect(await retryOnBase(noRecord.input)).toMatch(/^base retry: record gone: /);
    for (const s of [noTemplate, noFiles, noRecord]) expect(s.specs).toEqual([]);
  });

  it('the file run is judged narrow: a green exit that ran no test is not a green base retry', async () => {
    const empty = result({
      exit: 0,
      failing: [],
      failedCount: 0,
      passing: [],
      log: 'No test files found\n',
    });
    const { input, drafts } = setup({ run: async () => empty });
    expect(await retryOnBase(input)).toMatch(/^retry no-verdict /);
    expect(drafts[0]?.verdict.kind).toBe('no-verdict');
  });

  it('a name that reads as a flag, a whole-file red or a name of no test of the record is not retried', async () => {
    const { input, specs } = setup({
      retry: { of: finalRec.id, tests: ['-u', 'absent', WHOLE.name] },
    });
    expect(await retryOnBase(input)).toBe('base retry: nothing to retry');
    expect(specs).toEqual([]);
  });

  it('a test outside the retry packages runs its file from the check root, the file from the repo root', async () => {
    const R = { file: 'tools/r.test.ts', name: 'root works' };
    const rec = red([R], { key: 'f'.repeat(64), checkId: 'ci', unit: '.' });
    const { input, specs, drafts } = setup({
      retry: { of: rec.id, tests: [R.name] },
      run: async (spec) => {
        specs.push(spec);
        return result({ failing: [R], log: 'FAIL tools/r.test.ts > root works\n' });
      },
    });
    input.store = { ...input.store, record: () => ({ value: rec }) };
    expect(await retryOnBase(input)).toBe(`retry fail ${BASE_KEY}.1`);
    expect(specs[0]?.argv).toEqual(['pnpm', 'exec', 'vitest', 'run', 'tools/r.test.ts']);
    expect(drafts[0]?.failing).toEqual([R]);
  });
});
