import type { CheckRecord } from '@agentdeck/contracts/core/records';
import { describe, expect, it } from 'vitest';
import { fixtureRecord, red } from './__fixtures__/record.ts';
import { classifyRed } from './classify.ts';
import type { RedInput } from './red.types.ts';

/**
 * F12: повтор на базе (dry rr-s-01, ci:dc29dc45). Тест вне изменения, которого нет в записи базы,
 * красный на финале и снова красный на повторе финала, — раньше сразу дефект «красный внесён
 * задачей», хотя на базе он прошёл один раз и нестабилен на ней самой (mr-state, предел 20 с).
 * Теперь до дефекта его файл гонится на дереве базы целиком: повтор базы, начатый после повтора
 * финала, что подтвердил тест, назвал его красным — флаки (с красными, общими с базой, — устарел с
 * заметкой); иначе — дефект с причиной (зелёный, без вердикта, красный файлом), и дефект называет
 * ровно свои тесты. Один круг, окончательный; тест в изменении, обязательная проверка и красный файла
 * целиком — как F10.
 *
 * @covers verifier/red/classify.ts
 */

const S = { file: 'src/old.test.ts', name: 'old > legacy' };
const X = {
  file: 'src/conductor/board/mr-state.integration.test.ts',
  name: 'MR state sweep (B10b) > only tasks in the MR column are read',
};
const I = { file: 'src/changed.test.ts', name: 'changed > new behaviour' };
const F = { file: 'src/env.test.ts', name: '[ src/env.test.ts ]' };
const KEY = 'f'.repeat(64);
const BASE_KEY = 'b'.repeat(64);
const UNSTABLE = 'красный и на повторе базы — нестабилен на базе, не внесён задачей';

const final = (failing: CheckRecord['failing']): CheckRecord =>
  red(failing, { key: KEY, startedAt: 100 });
const base = (failing: CheckRecord['failing']): CheckRecord =>
  red(failing, { key: BASE_KEY, grade: 'base', startedAt: 150 });
const finalRetryRed = (failing: CheckRecord['failing']): CheckRecord =>
  red(failing, { key: KEY, grade: 'retry', startedAt: 200 });
const baseRetry = (over: Partial<CheckRecord>): CheckRecord =>
  fixtureRecord({ key: BASE_KEY, grade: 'retry', startedAt: 300, ...over });
const baseRetryRed = (failing: CheckRecord['failing'], over: Partial<CheckRecord> = {}) =>
  baseRetry({
    verdict: { kind: 'fail', reason: 'red' },
    failing,
    failedCount: failing.length,
    ...over,
  });
const baseRetryGreen = (passing: CheckRecord['failing']) =>
  baseRetry({ verdict: { kind: 'pass' }, passing });

/** Финал S + X, база красна только S, повтор финала оставил X красным. */
const input = (over: Partial<RedInput> = {}): RedInput => ({
  final: final([S, X]),
  base: base([S]),
  inChangedClosure: true,
  changed: ['src/changed.ts', 'src/changed.test.ts'],
  quarantined: [],
  scenarioRequired: false,
  retry: { runs: [finalRetryRed([X])] },
  baseRetry: { runs: [] },
  ...over,
});

describe('F12 classifyRed: a delta test red twice on the final is retried on the base before it is a defect', () => {
  it('red on the final and on its retry, absent on the base: a retry of exactly that test on the BASE tree', () => {
    expect(classifyRed(input())).toMatchObject({ kind: 'retry-base', tests: [X] });
  });

  it('the base retry names it red: unstable on the base itself, not brought by the task — with the legacy reds the unit is stale and the note names it', () => {
    const out = classifyRed(input({ baseRetry: { runs: [baseRetryRed([X])] } }));
    expect(out).toMatchObject({ kind: 'class', red: 'stale' });
    expect(out.kind === 'class' && out.why).toContain(`${UNSTABLE}: ${X.name}`);
  });

  it('only that test red and the base retry red: class flaky with the base-unstable reason', () => {
    const green = fixtureRecord({ key: BASE_KEY, grade: 'base', startedAt: 150 });
    const out = classifyRed(
      input({ final: final([X]), base: green, baseRetry: { runs: [baseRetryRed([X])] } }),
    );
    expect(out).toEqual({ kind: 'class', red: 'flaky', why: `${UNSTABLE}: ${X.name}` });
  });

  it('the base retry names it passing: defect as before, and the defect names exactly that test and the base retry that cleared it', () => {
    const green = baseRetryGreen([X]);
    const out = classifyRed(input({ baseRetry: { runs: [green] } }));
    expect(out).toMatchObject({
      kind: 'class',
      red: 'defect',
      why: `на базе этот тест не красный — красный внесён задачей; повтор базы ${green.id} зелёный на файле теста`,
      tests: [X],
    });
  });

  it('terminal: a green file run that names no passing test (a jest-like report) is still the one answer — defect, never asked again', () => {
    const jest = baseRetry({ verdict: { kind: 'pass' }, argv: ['jest', X.file] });
    const out = classifyRed(input({ baseRetry: { runs: [jest] } }));
    expect(out).toMatchObject({ kind: 'class', red: 'defect', tests: [X] });
    expect(out.kind === 'class' && out.why).toContain(
      `повтор базы ${jest.id} зелёный на файле теста`,
    );
  });

  it('terminal: a base retry with no verdict, or red only as a whole file, is a defect with that reason, never a re-ask', () => {
    const none = baseRetry({
      verdict: { kind: 'no-verdict', reason: 'env' },
      exit: 1,
      argv: ['vitest', 'run', X.file],
    });
    const whole = baseRetryRed([{ file: X.file, name: `[ ${X.file} ]` }], {
      argv: ['vitest', 'run', X.file],
    });
    const a = classifyRed(input({ baseRetry: { runs: [none] } }));
    expect(a).toMatchObject({ kind: 'class', red: 'defect', tests: [X] });
    expect(a.kind === 'class' && a.why).toContain(`повтор базы ${none.id} без вердикта (env)`);
    const b = classifyRed(input({ baseRetry: { runs: [whole] } }));
    expect(b).toMatchObject({ kind: 'class', red: 'defect', tests: [X] });
    expect(b.kind === 'class' && b.why).toContain('красный файлом целиком, не этим тестом');
  });

  it('a base retry that ran neither the test nor its file says nothing about it: asked', () => {
    const other = baseRetry({
      verdict: { kind: 'pass' },
      argv: ['vitest', 'run', 'src/a.test.ts'],
    });
    expect(classifyRed(input({ baseRetry: { runs: [other] } }))).toMatchObject({
      kind: 'retry-base',
      tests: [X],
    });
  });

  it('a red base retry started after the base record but before the final retry that confirmed the test proves nothing: asked again', () => {
    const early = baseRetryRed([X], { startedAt: 180 });
    expect(classifyRed(input({ baseRetry: { runs: [early] } }))).toMatchObject({
      kind: 'retry-base',
      tests: [X],
    });
  });

  it('a base retry after the final retry but before a newer base record proves nothing either: asked again', () => {
    const newer = red([S], { key: BASE_KEY, grade: 'base', startedAt: 250 });
    const between = baseRetryRed([X], { startedAt: 220 });
    expect(classifyRed(input({ base: newer, baseRetry: { runs: [between] } }))).toMatchObject({
      kind: 'retry-base',
      tests: [X],
    });
  });

  it('a legacy red also named red by the base retry stays stale (red in the base record), never «unstable»', () => {
    const green = fixtureRecord({ key: BASE_KEY, grade: 'base', startedAt: 150 });
    const both = input({ baseRetry: { runs: [baseRetryRed([S, X])] } });
    expect(classifyRed(both)).toMatchObject({ kind: 'class', red: 'stale' });
    // И когда повтор финала тоже назвал S красным: красный в записи базы — устарел, не «нестабилен».
    const s = classifyRed({ ...both, retry: { runs: [finalRetryRed([S, X])] } });
    expect(s).toMatchObject({ kind: 'class', red: 'stale' });
    // База зелёная, повтор финала подтвердил оба: S тоже не красный в записи базы — оба нестабильны
    // на базе, класс флаки.
    const confirmed = { ...both, base: green, retry: { runs: [finalRetryRed([S, X])] } };
    expect(classifyRed(confirmed)).toMatchObject({ kind: 'class', red: 'flaky' });
  });

  it('one round only:a test the base retry already named (red or green) is never asked again', () => {
    for (const runs of [[baseRetryGreen([X])], [baseRetryRed([X])]])
      expect(classifyRed(input({ baseRetry: { runs } })).kind).toBe('class');
  });

  it('a base retry older than the base record, of another key or a final-grade record proves nothing: asked again', () => {
    for (const r of [
      baseRetryRed([X], { startedAt: 120 }),
      baseRetryRed([X], { key: 'c'.repeat(64) }),
      baseRetryRed([X], { grade: 'unit' }),
    ])
      expect(classifyRed(input({ baseRetry: { runs: [r] } }))).toMatchObject({
        kind: 'retry-base',
      });
  });

  it('a red inside the change is never base-retried: defect at once, naming the inside test', () => {
    const out = classifyRed(input({ final: final([S, I]), retry: { runs: [finalRetryRed([I])] } }));
    expect(out).toMatchObject({ kind: 'class', red: 'defect', tests: [I] });
  });

  it('a check the scenario names required keeps the F10 rule: defect, no base retry', () => {
    expect(classifyRed(input({ scenarioRequired: true }))).toMatchObject({
      kind: 'class',
      red: 'defect',
    });
  });

  it('only what the final retry named red goes to the base: a delta test the final retry never ran, a whole-file red — not', () => {
    const Y = { file: 'src/other.test.ts', name: 'other > not rerun' };
    const out = classifyRed(
      input({ final: final([S, X, Y, F]), retry: { runs: [finalRetryRed([X, F])] } }),
    );
    expect(out).toMatchObject({ kind: 'retry-base', tests: [X] });
  });

  it('a delta test a retry selected but that died with no verdict is asked again before the base; one selected in another file is not', () => {
    const Y = { file: 'src/other.test.ts', name: 'other > not rerun (1)' };
    const dead = (file: string): CheckRecord =>
      fixtureRecord({
        key: KEY,
        grade: 'retry',
        startedAt: 210,
        verdict: { kind: 'no-verdict', reason: 'env' },
        exit: 1,
        argv: ['vitest', 'run', file, '-t', 'other(?: > | )not rerun \\(1\\)'],
      });
    const ask = (r: CheckRecord) =>
      classifyRed(input({ final: final([S, X, Y]), retry: { runs: [finalRetryRed([X]), r] } }));
    expect(ask(dead('src/other.test.ts'))).toMatchObject({ kind: 'retry', tests: [Y] });
    expect(ask(dead('src/third.test.ts'))).toMatchObject({ kind: 'retry-base', tests: [X] });
  });

  it('the final retry named nothing (never ran it): no base retry, the delta is asked again', () => {
    const out = classifyRed(input({ retry: { runs: [finalRetryRed([])] } }));
    expect(out).toMatchObject({ kind: 'retry', tests: [X] });
  });

  it('a whole-file red absent on the base is not retried by name on the base either: defect', () => {
    const out = classifyRed(input({ final: final([S, F]), retry: { runs: [finalRetryRed([F])] } }));
    expect(out).toMatchObject({ kind: 'class', red: 'defect', tests: [F] });
  });

  it('a whole-file red is not taken as base-unstable even when a base retry names it red', () => {
    const out = classifyRed(
      input({
        final: final([S, F]),
        retry: { runs: [finalRetryRed([F])] },
        baseRetry: { runs: [baseRetryRed([F])] },
      }),
    );
    expect(out).toMatchObject({ kind: 'class', red: 'defect' });
  });

  it('no base retry input (a caller without F12): defect as in F10', () => {
    const { baseRetry: _drop, ...plain } = input();
    expect(classifyRed(plain)).toMatchObject({ kind: 'class', red: 'defect' });
  });
});
