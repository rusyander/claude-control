import type { CheckRecord } from '@agentdeck/contracts/core/records';
import { describe, expect, it } from 'vitest';
import { fixtureRecord, red } from './__fixtures__/record.ts';
import { classifyRed } from './classify.ts';
import type { RedInput } from './red.types.ts';

/**
 * F10 (b): повтор дельты. Финал красный тестами, что на базе красны (старые), и тестом, что на базе
 * не красный: раньше — сразу дефект. Теперь у проверки с повтором (`retry` во входе) первым идёт
 * повтор по имени ровно тестов дельты: красные финала, не красные на базе (внутри изменения — все
 * открытые). Повтор доказал тест прошедшим — тест нестабилен, остальное судится базой как было;
 * повтор после финала уже был и не доказал — дефект как было. Итог раннера не сходится с именами —
 * повтора нет (A1r2-F04). Детерминированные классы и проверки без повтора — без изменений.
 *
 * @covers verifier/red/classify.ts
 */

const S = { file: 'src/old.test.ts', name: 'old > legacy' };
const H = { file: 'src/kill.test.ts', name: 'kill matrix on the real claude CLI' };
const X = { file: 'src/boot.test.ts', name: 'boot > half-made task' };
const I = { file: 'src/changed.test.ts', name: 'changed > new behaviour' };
const KEY = 'f'.repeat(64);

const final = (failing: CheckRecord['failing'], over: Partial<CheckRecord> = {}): CheckRecord =>
  red(failing, { key: KEY, startedAt: 100, ...over });
const base = (failing: CheckRecord['failing']): CheckRecord =>
  red(failing, { key: 'b'.repeat(64), grade: 'base', startedAt: 50 });
const retryRun = (over: Partial<CheckRecord>): CheckRecord =>
  fixtureRecord({ key: KEY, grade: 'retry', startedAt: 200, ...over });

const input = (over: Partial<RedInput>): RedInput => ({
  final: final([S, H, X]),
  base: base([S, H]),
  inChangedClosure: true,
  changed: ['src/changed.ts', 'src/changed.test.ts'],
  quarantined: [],
  scenarioRequired: false,
  ...over,
});

describe('F10 (b) classifyRed: the delta against the base is retried by name before it is a defect', () => {
  it('a red absent on the base, outside the change, is retried alone; the legacy reds and the describe are not', () => {
    expect(classifyRed(input({ retry: { runs: [] } }))).toMatchObject({
      kind: 'retry',
      tests: [X],
    });
  });

  it('a check without a retry keeps the old answer: defect, nothing retried', () => {
    expect(classifyRed(input({}))).toMatchObject({ kind: 'class', red: 'defect' });
  });

  it('a retry after the final that named the delta passing makes it flaky: the rest is stale on the base, the note names the test', () => {
    const out = classifyRed(
      input({
        retry: { runs: [retryRun({ verdict: { kind: 'pass' }, passing: [X] })] },
      }),
    );
    expect(out).toMatchObject({ kind: 'class', red: 'stale' });
    expect(out.kind === 'class' && out.why).toContain(X.name);
  });

  it('retries after the final that kept the delta red: defect, no second round of retries', () => {
    const runs = [
      retryRun({ verdict: { kind: 'fail', reason: 'red' }, failing: [X], failedCount: 1 }),
      retryRun({
        verdict: { kind: 'fail', reason: 'red' },
        failing: [X],
        failedCount: 1,
        startedAt: 300,
      }),
    ];
    expect(classifyRed(input({ retry: { runs } }))).toMatchObject({ kind: 'class', red: 'defect' });
  });

  it('a retry record older than the final proves nothing about it: the delta is retried', () => {
    const old = retryRun({ verdict: { kind: 'pass' }, passing: [X], startedAt: 10 });
    expect(classifyRed(input({ retry: { runs: [old] } }))).toMatchObject({
      kind: 'retry',
      tests: [X],
    });
  });

  it('A1r2-F04: the runner counted more failures than the parse named — no retry, defect as before', () => {
    const half = input({ final: final([S, H, X], { failedCount: 4 }), retry: { runs: [] } });
    expect(classifyRed(half)).toMatchObject({ kind: 'class', red: 'defect' });
  });

  it('a green base: every open red outside the change is the delta and is retried', () => {
    const green = fixtureRecord({ key: 'b'.repeat(64), grade: 'base', startedAt: 50 });
    expect(
      classifyRed(input({ final: final([X]), base: green, retry: { runs: [] } })),
    ).toMatchObject({ kind: 'retry', tests: [X] });
  });

  it('a red inside the change next to reds outside: the base is read first, then the delta (inside + absent on base) is retried in one go', () => {
    const mixed = final([S, X, I]);
    expect(classifyRed(input({ final: mixed, base: null, retry: { runs: [] } }))).toMatchObject({
      kind: 'need-base',
    });
    expect(
      classifyRed(input({ final: mixed, base: base([S]), retry: { runs: [] } })),
    ).toMatchObject({ kind: 'retry', tests: [X, I] });
  });

  it('a delta test whose name reads as a flag cannot be selected by name: defect, no retry', () => {
    const flag = { file: 'src/f.test.ts', name: '--update' };
    expect(
      classifyRed(input({ final: final([S, flag]), base: base([S]), retry: { runs: [] } })),
    ).toMatchObject({ kind: 'class', red: 'defect' });
  });
});
