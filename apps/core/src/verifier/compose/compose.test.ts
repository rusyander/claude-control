import type {
  CheckRecord,
  CompositionInput,
  CompositionKey,
} from '@agentdeck/contracts/core/records';
import { describe, expect, it } from 'vitest';
import { fixtureEntry, fixtureRegistry } from '../__fixtures__/registry.ts';
import { fixtureRecord, red } from '../red/__fixtures__/record.ts';
import { compose } from './compose.ts';
import { isCoverageSource } from './coverage.ts';

/**
 * Итог (D§3.6, 04:56-59, 04:82-86, P03 отказы итога): обязательный набор по замыканиям, зелёное
 * переиспользуется, второй итог на том же дереве — ноль прогонов, красный того же ключа остаётся
 * красным, сомнение → прогон, отказ называет всё сразу.
 */

const key = (checkId: string, unit: string): string =>
  `${checkId}-${unit}`.padEnd(64, '0').slice(0, 64);
const pair = (checkId: string, unit: string, base = false): CompositionKey => ({
  checkId,
  unit,
  key: { value: key(checkId, unit) },
  baseKey: base ? { value: key(`${checkId}-base`, unit) } : null,
});

// Реестр образца A: app потребляет shared; tests — по пакетам, lint — тоже, без фильтра.
const registry = fixtureRegistry();
const allKeys = [
  ...['app', 'admin', 'shared'].flatMap((u) => [pair('tests', u, true), pair('lint', u)]),
];

function input(over: Partial<CompositionInput> = {}): CompositionInput {
  return {
    repo: 'repo',
    tree: 't'.repeat(64),
    base: 'base',
    registry,
    changed: ['packages/shared/index.ts'],
    records: {},
    quarantine: [],
    coverage: 'warn',
    compositionId: '0192f000-0000-7000-8000-0000000000c0',
    keys: allKeys,
    covered: { value: ['packages/shared/index.ts'] },
    scenarioRequired: [],
    since: 10_000,
    ...over,
  };
}

const pass = (checkId: string, unit: string, over: Partial<CheckRecord> = {}): CheckRecord =>
  fixtureRecord({ key: key(checkId, unit), checkId, unit, ...over });
const recordsOf = (...recs: CheckRecord[]): Record<string, CheckRecord[]> => {
  const out: Record<string, CheckRecord[]> = {};
  for (const r of recs) (out[r.key] ??= []).push(r);
  return out;
};
const greens = () => [
  pass('tests', 'app'),
  pass('tests', 'shared'),
  pass('lint', 'app'),
  pass('lint', 'shared'),
];

describe('verifier/compose compose (D§3.6)', () => {
  it('required set = publish checks × units whose closure the change touches (consumer included); missing records → run', () => {
    const out = compose(input());
    expect(out).toEqual({
      kind: 'run',
      units: [
        { checkId: 'tests', unit: 'app', grade: 'unit' },
        { checkId: 'tests', unit: 'shared', grade: 'unit' },
        { checkId: 'lint', unit: 'app', grade: 'unit' },
        { checkId: 'lint', unit: 'shared', grade: 'unit' },
      ],
    });
    // обвязка задета — все единицы; проверка не publish/deliver — вне набора; единица репозитория — всегда
    const wide = compose(input({ changed: ['vitest.config.ts'] }));
    expect(wide.kind === 'run' && wide.units).toHaveLength(6);
    const projectOnly = compose(
      input({
        registry: fixtureRegistry({
          checks: [
            fixtureEntry({ id: 'e2e', unit: 'project' }),
            fixtureEntry({ id: 'stop-only', requiredAt: ['stop'] }),
          ],
        }),
        changed: ['README.md'],
        keys: [pair('e2e', '.')],
      }),
    );
    expect(projectOnly).toEqual({
      kind: 'run',
      units: [{ checkId: 'e2e', unit: '.', grade: 'unit' }],
    });
  });

  it('all green → ready, records reused; a second compose on the same tree runs nothing (04:57)', () => {
    const records = recordsOf(...greens());
    const out = compose(input({ records }));
    expect(out.kind).toBe('ready');
    if (out.kind !== 'ready') return;
    expect(out.compositionId).toBe('0192f000-0000-7000-8000-0000000000c0');
    expect(out.units.map((u) => [u.checkId, u.unit, u.verdict, u.reused])).toEqual([
      ['tests', 'app', 'pass', true],
      ['tests', 'shared', 'pass', true],
      ['lint', 'app', 'pass', true],
      ['lint', 'shared', 'pass', true],
    ]);
    const fresh = compose(input({ records, since: 0 }));
    expect(fresh.kind === 'ready' && fresh.units.every((u) => !u.reused)).toBe(true);
    expect(compose(input({ records }))).toEqual(out);
  });

  it.each([
    ['session origin', { origin: 'session' as const }],
    ['unattended (spooled) origin', { origin: 'unattended' as const }],
    ['env not core-prepared', { envPrepared: false }],
    ['narrow grade', { grade: 'narrow' as const }],
    [
      'no-verdict(aborted)',
      { verdict: { kind: 'no-verdict' as const, reason: 'aborted' as const } },
    ],
  ])('a record that does not compose (%s) → the unit runs again', (_name, over) => {
    const recs = greens();
    recs[0] = pass('tests', 'app', over);
    const out = compose(input({ records: recordsOf(...recs) }));
    expect(out).toEqual({ kind: 'run', units: [{ checkId: 'tests', unit: 'app', grade: 'unit' }] });
  });

  it('unknown key → run (doubt → run, 04:55)', () => {
    const keys = allKeys.map((k) =>
      k.checkId === 'tests' && k.unit === 'app' ? { ...k, key: { unknown: 'git timeout' } } : k,
    );
    expect(compose(input({ records: recordsOf(...greens()), keys }))).toEqual({
      kind: 'run',
      units: [{ checkId: 'tests', unit: 'app', grade: 'unit' }],
    });
  });

  it('red on the same key stays red (no rerun) and refuses with a fix step; every unmet condition is named at once (P03)', () => {
    const recs = greens();
    const s = { file: 'packages/shared/s.test.ts', name: 's > breaks' };
    recs[1] = red([s], { key: key('tests', 'shared'), unit: 'shared', startedAt: 20 });
    recs[2] = pass('lint', 'app', { verdict: { kind: 'no-verdict', reason: 'env' } });
    // F10: повтор после красного его не доказал — красный стоит, второго повтора нет.
    const retried = red([s], {
      key: key('tests', 'shared'),
      checkId: 'tests',
      unit: 'shared',
      grade: 'retry',
      startedAt: 30,
    });
    const out = compose(
      input({
        records: recordsOf(...recs, retried),
        coverage: 'require',
        changed: [
          'packages/shared/index.ts',
          'packages/shared/new.ts',
          'packages/shared/s.test.ts',
        ],
      }),
    );
    expect(out.kind).toBe('refuse');
    if (out.kind !== 'refuse') return;
    expect(out.unmet.map((u) => [u.code, u.subject.split(' ')[0]])).toEqual([
      ['red-unchanged', 'tests:shared'],
      ['service-env', 'lint:app'],
      ['coverage-gap', 'packages/shared/new.ts'],
    ]);
    expect(out.next).toMatch(/шаг исправления/);
    expect(out.next).toMatch(/окружение/);
  });

  it('an env no-verdict refusal names the record whose log holds the cause (a missing program, not only a service)', () => {
    const recs = greens();
    recs[2] = pass('lint', 'app', { verdict: { kind: 'no-verdict', reason: 'env' } });
    const out = compose(input({ records: recordsOf(...recs) }));
    expect(out.kind).toBe('refuse');
    if (out.kind !== 'refuse') return;
    expect(out.unmet.map((u) => u.code)).toEqual(['service-env']);
    expect(out.unmet[0]!.next).toContain(`запись ${recs[2]!.id}`);
    expect(out.unmet[0]!.next).toMatch(/не найдена программа/);
  });

  it('a narrow run that selected no test refuses with selection-empty (fix the binding), never as an environment fault', () => {
    const recs = greens();
    recs[2] = pass('lint', 'app', { verdict: { kind: 'no-verdict', reason: 'selection' } });
    const out = compose(input({ records: recordsOf(...recs) }));
    expect(out.kind).toBe('refuse');
    if (out.kind !== 'refuse') return;
    expect(out.unmet.map((u) => [u.code, u.subject.split(' ')[0]])).toEqual([
      ['selection-empty', 'lint:app'],
    ]);
    expect(out.next).toMatch(/имя теста в привязке/);
    expect(out.next).not.toMatch(/почините сервис/);
  });

  it('a red outside the change with no base record asks for a base run; base red too → stale, ready, listed', () => {
    const legacy = { file: 'apps/app/old.test.ts', name: 'old > legacy' };
    const recs = greens();
    recs[0] = red([legacy], { key: key('tests', 'app') });
    const first = compose(input({ records: recordsOf(...recs) }));
    expect(first).toEqual({
      kind: 'run',
      units: [{ checkId: 'tests', unit: 'app', grade: 'base' }],
    });
    const base = red([legacy], { key: key('tests-base', 'app'), grade: 'base' });
    const out = compose(input({ records: recordsOf(...recs, base) }));
    expect(out).toMatchObject({ kind: 'ready', stale: ['tests:app'], flaky: [] });
    // база без подготовленного окружения в итог не входит — снова прогон базы
    const sessionBase = red([legacy], {
      key: key('tests-base', 'app'),
      grade: 'base',
      origin: 'session',
    });
    expect(compose(input({ records: recordsOf(...recs, sessionBase) })).kind).toBe('run');
  });

  it('pass-flaky composes, listed as flaky; quarantine green 3× → listed for un-quarantine; coverage warn lists gaps', () => {
    const recs = greens();
    recs[0] = pass('tests', 'app', { verdict: { kind: 'pass-flaky', retries: ['r.1'] } });
    const out = compose(
      input({
        records: recordsOf(...recs),
        changed: [
          'packages/shared/index.ts',
          'packages/shared/gap.ts',
          'packages/shared/x.test.ts',
        ],
        quarantine: [
          { test: 'q > three', checkId: 'tests', since: 'r.0', greensInRow: 3 },
          { test: 'q > two', checkId: 'tests', since: 'r.0', greensInRow: 2 },
        ],
      }),
    );
    expect(out).toMatchObject({
      kind: 'ready',
      flaky: ['tests:app'],
      coverageGaps: ['packages/shared/gap.ts'],
      unquarantine: ['q > three'],
    });
    // покрытие неизвестно — каждый изменённый исходник назван пробелом, не «покрыт»
    const unknown = compose(
      input({ records: recordsOf(...greens()), covered: { unknown: 'tests unread' } }),
    );
    expect(unknown).toMatchObject({ kind: 'ready', coverageGaps: ['packages/shared/index.ts'] });
  });

  it('a plain green after a red on the same key is flaky-unresolved (one judge with decide): retryable → retry run, otherwise the red stands — never ready/pass', () => {
    const recs = greens();
    const redApp = red([{ file: 'apps/app/a.test.ts', name: 'a > works' }], {
      key: key('tests', 'app'),
      startedAt: 1,
    });
    const greenApp = pass('tests', 'app', { startedAt: 2 });
    recs[0] = greenApp;
    const out = compose(input({ records: recordsOf(...recs, redApp) }));
    expect(out).toEqual({
      kind: 'run',
      units: [{ checkId: 'tests', unit: 'app', grade: 'retry' }],
    });
    // lint без фильтра не повторяется: красный остаётся красным, отказ с шагом исправления
    const redLint = red([], { key: key('lint', 'app'), checkId: 'lint', startedAt: 1 });
    const lint = greens();
    lint[2] = pass('lint', 'app', { startedAt: 2 });
    const refused = compose(input({ records: recordsOf(...lint, redLint) }));
    expect(refused.kind).toBe('refuse');
    if (refused.kind !== 'refuse') return;
    expect(refused.unmet.map((u) => [u.code, u.subject.split(' ')[0]])).toEqual([
      ['red-unchanged', 'lint:app'],
    ]);
    // доказанный переход после красного — зелёный
    const proven = pass('tests', 'app', {
      startedAt: 3,
      verdict: { kind: 'pass-flaky', retries: ['r.1'] },
    });
    const flipped = greens();
    flipped[0] = proven;
    expect(compose(input({ records: recordsOf(...flipped, redApp) }))).toMatchObject({
      kind: 'ready',
      flaky: ['tests:app'],
    });
  });

  it('F8 a whole-suite test check (no filter): an extra red absent from another complete run of the same key is flaky, the rest stale on base → ready; a narrowable check keeps refusing', () => {
    const S = { file: 'apps/app/old.test.ts', name: 'old > legacy' };
    const X0 = { file: 'apps/app/live.test.ts', name: 'live > load' };
    const X1 = { file: 'apps/app/cold.test.ts', name: 'cold > load' };
    const k = key('tests', 'app');
    const recs = greens();
    recs[0] = red([S, X1], { key: k, startedAt: 2 });
    const other = red([S, X0], { key: k, startedAt: 1 });
    const base = red([S], { key: key('tests-base', 'app'), grade: 'base' });
    const records = recordsOf(...recs, other, base);
    const whole = fixtureRegistry({
      checks: [
        fixtureEntry({ filter: undefined }),
        fixtureEntry({ id: 'lint', class: 'static', filter: undefined }),
      ],
    });
    expect(compose(input({ registry: whole, records }))).toMatchObject({
      kind: 'ready',
      stale: ['tests:app'],
    });
    // F9: проверка CI с повтором упавших по имени (без узкого прогона) — тот же весь набор: другой
    // законченный прогон того же ключа доказывает флаки и у неё.
    const withRetry = fixtureRegistry({
      checks: [
        fixtureEntry({
          filter: undefined,
          report: 'vitest',
          retry: { kind: 'vitest', argv: ['vitest', 'run', '-t', '{tests}'] },
        }),
        fixtureEntry({ id: 'lint', class: 'static', filter: undefined }),
      ],
    });
    expect(compose(input({ registry: withRetry, records }))).toMatchObject({
      kind: 'ready',
      stale: ['tests:app'],
    });
    // Только один законченный прогон — дефект, как было.
    const single = recordsOf(...recs, base);
    expect(compose(input({ registry: whole, records: single })).kind).toBe('refuse');
    // Узкая проверка с фильтром: второй прогон того же ключа ничего не доказывает — дефект.
    // F10: у неё дельта с базой (X1) идёт на повтор по имени, второй прогон ключа не в счёт.
    expect(compose(input({ records }))).toEqual({
      kind: 'run',
      units: [
        {
          checkId: 'tests',
          unit: 'app',
          grade: 'retry',
          retry: { of: recs[0]?.id, tests: ['cold > load'] },
        },
      ],
    });
  });

  it('a code change that no required pair covers refuses (never ready with zero units); a docs-only change composes nothing', () => {
    const outside = compose(
      input({ records: recordsOf(...greens()), changed: ['scripts/deploy.ts'] }),
    );
    expect(outside.kind).toBe('refuse');
    if (outside.kind !== 'refuse') return;
    // Реестр прочитан — отказ «код вне единиц», а не «реестр не читается».
    expect(outside.unmet.map((u) => [u.code, u.subject])).toEqual([
      ['unit-unknown', 'scripts/deploy.ts'],
    ]);
    const noChecks = compose(
      input({ registry: fixtureRegistry({ checks: [] }), changed: ['apps/app/main.ts'] }),
    );
    expect(noChecks).toMatchObject({ kind: 'refuse', unmet: [{ subject: 'apps/app/main.ts' }] });
    expect(compose(input({ changed: ['README.md'] }))).toMatchObject({ kind: 'ready', units: [] });
  });

  it('quarantine matches by (file, test): an entry for the same path in another file does not quarantine the changed red test', () => {
    const t = { file: 'packages/shared/s.test.ts', name: 's > breaks' };
    const recs = greens();
    recs[1] = red([t], { key: key('tests', 'shared'), unit: 'shared', startedAt: 20 });
    const base = red([t], { key: key('tests-base', 'shared'), unit: 'shared', grade: 'base' });
    const retried = red([t], {
      key: key('tests', 'shared'),
      checkId: 'tests',
      unit: 'shared',
      grade: 'retry',
      startedAt: 30,
    });
    const changed = ['packages/shared/index.ts', t.file];
    const elsewhere = compose(
      input({
        records: recordsOf(...recs, base, retried),
        changed,
        quarantine: [
          {
            test: t.name,
            file: 'apps/admin/s.test.ts',
            checkId: 'tests',
            since: 'r',
            greensInRow: 0,
          },
        ],
      }),
    );
    expect(elsewhere).toMatchObject({ kind: 'refuse', unmet: [{ code: 'red-unchanged' }] });
    const own = compose(
      input({
        records: recordsOf(...recs, base),
        changed,
        quarantine: [{ test: t.name, file: t.file, checkId: 'tests', since: 'r', greensInRow: 0 }],
      }),
    );
    expect(own).toMatchObject({ kind: 'ready', flaky: ['tests:shared'] });
  });

  it('coverage source: code, not tests or docs', () => {
    expect(['a/b.ts', 'x.py', 'm.go', 'w.vue'].every(isCoverageSource)).toBe(true);
    expect(
      ['a/b.test.ts', 'a/__tests__/b.ts', 'x_test.go', 'tests/t.py', 'README.md', 'c.json'].some(
        isCoverageSource,
      ),
    ).toBe(false);
  });
});

describe('compose: split part judged on its own units (s13 ts-l-01)', () => {
  // Форма ts-l-01: скрипт корня `js:typecheck` на весь репо, его пакетная форма `pkg:typecheck`
  // вне набора публикации; api потребляет core-lib.
  const W = 'js:typecheck';
  const T = 'pkg:typecheck';
  const whole = fixtureEntry({
    id: W,
    class: 'static',
    unit: 'project',
    filter: undefined,
    unitForm: T,
  });
  const twin = fixtureEntry({ id: T, class: 'static', requiredAt: [], filter: undefined });
  const pkgTest = fixtureEntry({ id: 'pkg:test' });
  const splitRegistry = (checks = [whole, twin], machinery: string[] = []) =>
    fixtureRegistry({
      units: {
        'core-lib': { paths: ['packages/core-lib/'], consumes: [] },
        api: { paths: ['packages/api/'], consumes: ['core-lib'] },
      },
      machinery,
      checks,
    });
  const keys = [
    pair(W, '.'),
    ...['core-lib', 'api'].flatMap((u) => [pair(T, u), pair('pkg:test', u)]),
  ];
  const PART = { own: ['core-lib'], siblings: ['api'] };
  const CHANGED = ['packages/core-lib/money.ts'];
  const wRed = () => red([], { key: key(W, '.'), checkId: W, unit: '.' });
  const partInput = (over: Partial<CompositionInput> = {}): CompositionInput =>
    input({
      registry: splitRegistry(),
      changed: CHANGED,
      covered: { value: CHANGED },
      keys,
      part: PART,
      ...over,
    });
  const subjects = (out: ReturnType<typeof compose>) =>
    out.kind === 'refuse' ? out.unmet.map((u) => u.subject) : [];

  it('(1) whole-repo red, package form green on the touched own unit → ready, the whole-repo pair deferred to the integration', () => {
    const out = compose(partInput({ records: recordsOf(wRed(), pass(T, 'core-lib')) }));
    expect(out.kind).toBe('ready');
    if (out.kind !== 'ready') return;
    expect(out.deferred).toEqual([
      {
        ref: `${W}:.`,
        why: `red on the whole repo; own units core-lib green by ${T}; the integration judges the whole`,
      },
    ]);
    expect(out.units.map((u) => `${u.checkId}:${u.unit}`)).toEqual([`${T}:core-lib`]);
  });

  it('(2) the same input without a part refuses as before: the whole-repo red is a defect', () => {
    const { part: _drop, ...noPart } = partInput({
      records: recordsOf(wRed(), pass(T, 'core-lib')),
    });
    const out = compose(noPart);
    expect(out.kind).toBe('refuse');
    if (out.kind !== 'refuse') return;
    expect(out.unmet.map((u) => u.code)).toEqual(['red-unchanged']);
    expect(out.unmet[0]?.subject).toMatch(/^js:typecheck:\. \(defect: /);
    expect(out.unmet[0]?.subject).not.toMatch(/part gate/);
  });

  it('(3) a red package form is the part’s own defect; the whole-repo red names the twin', () => {
    const twinRed = red([], { key: key(T, 'core-lib'), checkId: T, unit: 'core-lib' });
    const out = compose(partInput({ records: recordsOf(wRed(), twinRed) }));
    expect(out.kind).toBe('refuse');
    const s = subjects(out);
    expect(s.some((x) => x.startsWith(`${T}:core-lib (defect: `))).toBe(true);
    expect(s.find((x) => x.startsWith(`${W}:.`))).toMatch(
      /; part gate: twin pkg:typecheck:core-lib fail\/defect$/,
    );
  });

  it('(4) a missing package form runs first; the whole-repo red is held, not an unmet of this round', () => {
    expect(compose(partInput({ records: recordsOf(wRed()) }))).toEqual({
      kind: 'run',
      units: [{ checkId: T, unit: 'core-lib', grade: 'unit' }],
      held: [
        expect.objectContaining({
          code: 'red-unchanged',
          subject: expect.stringMatching(
            /^js:typecheck:\. \(defect: .*; part gate: twin pkg:typecheck:core-lib not run yet$/,
          ),
        }),
      ],
    });
  });

  it('(12) a refusal while the package form still needs a run names the whole-repo red too (P03)', () => {
    const records = recordsOf(
      wRed(),
      red([], { key: key('pkg:test', 'core-lib'), checkId: 'pkg:test', unit: 'core-lib' }),
    );
    const over = { registry: splitRegistry([whole, twin, pkgTest]), records };
    const out = compose(partInput(over));
    expect(out.kind).toBe('refuse');
    if (out.kind !== 'refuse') return;
    expect(out.unmet.map((u) => u.code)).toEqual([
      'red-unchanged',
      'red-unchanged',
      'record-missing',
    ]);
    expect(out.unmet[0]?.subject).toMatch(
      /^js:typecheck:\. \(defect: .*; part gate: twin pkg:typecheck:core-lib not run yet$/,
    );
    expect(out.unmet[1]?.subject).toMatch(/^pkg:test:core-lib \(defect: /);
    expect(out.unmet[2]?.subject).toBe(`${T}:core-lib`);
    // Без части то же красное на весь репо тоже в отказе — часть его не теряет.
    const { part: _drop, ...noPart } = partInput(over);
    const plain = compose(noPart);
    expect(plain.kind === 'refuse' && plain.unmet[0]?.subject).toMatch(
      /^js:typecheck:\. \(defect: /,
    );
  });

  it('(5) changed code outside the own units keeps the whole-repo red', () => {
    const changed = [...CHANGED, 'scripts/x.ts'];
    const out = compose(
      partInput({
        changed,
        covered: { value: changed },
        records: recordsOf(wRed(), pass(T, 'core-lib')),
      }),
    );
    expect(out.kind).toBe('refuse');
    expect(subjects(out)).toEqual([
      expect.stringMatching(/; part gate: changed code outside own units: scripts\/x\.ts$/),
    ]);
  });

  it('(6) a whole-repo check without a package form keeps its red', () => {
    const bare = { ...whole };
    delete bare.unitForm;
    const out = compose(
      partInput({ registry: splitRegistry([bare, twin]), records: recordsOf(wRed()) }),
    );
    expect(subjects(out)).toEqual([
      expect.stringMatching(/; part gate: no package form of this check$/),
    ]);
  });

  it('(7) a machinery change turns the part off: the output equals the no-part output', () => {
    const changed = [...CHANGED, 'pnpm-lock.yaml'];
    const over = {
      registry: splitRegistry([whole, twin], ['pnpm-lock.yaml']),
      changed,
      covered: { value: changed },
      records: recordsOf(wRed(), pass(T, 'core-lib')),
    };
    const { part: _drop, ...noPart } = partInput(over);
    const out = compose(partInput(over));
    expect(out).toEqual(compose(noPart));
    expect(out.kind).toBe('refuse');
  });

  it('(8) a required package check: the sibling pair is deferred unjudged (its red ignored), the own pair is required', () => {
    const records = recordsOf(
      wRed(),
      pass(T, 'core-lib'),
      pass('pkg:test', 'core-lib'),
      red([], { key: key('pkg:test', 'api'), checkId: 'pkg:test', unit: 'api' }),
    );
    const out = compose(partInput({ registry: splitRegistry([whole, twin, pkgTest]), records }));
    expect(out.kind).toBe('ready');
    if (out.kind !== 'ready') return;
    expect(out.deferred?.map((d) => d.ref)).toEqual(['pkg:test:api', `${W}:.`]);
    expect(out.deferred?.[0]?.why).toBe('owned by a sibling part; the integration judges it');
    expect(out.units.map((u) => `${u.checkId}:${u.unit}`).sort()).toEqual([
      'pkg:test:core-lib',
      `${T}:core-lib`,
    ]);
  });

  it('(9) a changed path under a sibling unit keeps that unit’s pair required', () => {
    const changed = [...CHANGED, 'packages/api/x.ts'];
    const records = recordsOf(
      wRed(),
      pass(T, 'core-lib'),
      pass('pkg:test', 'core-lib'),
      red([], { key: key('pkg:test', 'api'), checkId: 'pkg:test', unit: 'api' }),
    );
    const out = compose(
      partInput({
        registry: splitRegistry([whole, twin, pkgTest]),
        changed,
        covered: { value: changed },
        records,
      }),
    );
    expect(out.kind).toBe('refuse');
    expect(subjects(out).some((s) => s.startsWith('pkg:test:api (defect: '))).toBe(true);
  });

  it('(11) a change touching no own unit keeps the whole-repo red (no package form proves anything)', () => {
    const changed = ['docs/guide.md'];
    const out = compose(
      partInput({ changed, covered: { value: changed }, records: recordsOf(wRed()) }),
    );
    expect(subjects(out)).toEqual([expect.stringMatching(/; part gate: no own unit touched$/)]);
  });

  it('(10) a changed code path outside every closure is still unproven in part mode', () => {
    const changed = [...CHANGED, 'scripts/x.ts'];
    const out = compose(
      partInput({
        registry: splitRegistry([pkgTest]),
        changed,
        covered: { value: changed },
        records: recordsOf(pass('pkg:test', 'core-lib')),
      }),
    );
    expect(out.kind).toBe('refuse');
    if (out.kind !== 'refuse') return;
    expect(out.unmet).toEqual([
      expect.objectContaining({ code: 'unit-unknown', subject: 'scripts/x.ts' }),
    ]);
  });

  it('a green whole-repo pair in part mode gives ready with no deferred field', () => {
    const out = compose(
      partInput({
        records: recordsOf(pass(W, '.'), pass(T, 'core-lib')),
      }),
    );
    expect(out.kind).toBe('ready');
    expect(out).not.toHaveProperty('deferred');
  });
});

describe('compose: a red located in files (go-m-01)', () => {
  const G = 'go:vet';
  const goVet = fixtureEntry({ id: G, class: 'static', unit: 'project', filter: undefined });
  const goRegistry = fixtureRegistry({ units: {}, machinery: [], checks: [goVet] });
  const OWN = 'services/ledger/internal/httpapi/handler.go';
  const MATE = 'services/ledger/cmd/ledgerd/main.go';
  const MASKS = {
    own: ['services/ledger/internal/**'],
    siblings: [['services/ledger/cmd/**']],
    foldCase: false,
  };
  const gRed = (located?: string[]) =>
    red([], { key: key(G, '.'), checkId: G, unit: '.', ...(located ? { located } : {}) });
  const goInput = (over: Partial<CompositionInput> = {}): CompositionInput =>
    input({
      registry: goRegistry,
      changed: [OWN],
      covered: { value: [OWN] },
      keys: [pair(G, '.')],
      part: { own: [], siblings: [], masks: MASKS },
      ...over,
    });
  const refused = (out: ReturnType<typeof compose>) => (out.kind === 'refuse' ? out.unmet : []);

  it('a defect red names its located files in the subject and in `files`', () => {
    const located = ['a/1.go', 'a/2.go', 'a/3.go', 'a/4.go'];
    const { part: _drop, ...plain } = goInput({ records: recordsOf(gRed(located)) });
    const [unmet] = refused(compose(plain));
    expect(unmet?.files).toEqual(located);
    expect(unmet?.subject).toMatch(/\(defect: .*\) in a\/1\.go, a\/2\.go, a\/3\.go \+1$/);
  });

  it('a red with no located files keeps the old subject and has no `files`', () => {
    const { part: _drop, ...plain } = goInput({ records: recordsOf(gRed()) });
    const [unmet] = refused(compose(plain));
    expect(unmet).not.toHaveProperty('files');
    expect(unmet?.subject).not.toContain(' in ');
  });

  it('part with masks only: a red located only in a sibling part is deferred, with the files named', () => {
    const out = compose(goInput({ records: recordsOf(gRed([MATE])) }));
    expect(out.kind).toBe('ready');
    if (out.kind !== 'ready') return;
    expect(out.deferred).toEqual([
      {
        ref: `${G}:.`,
        why: `red on the whole repo located only in sibling parts: ${MATE}; the integration judges the whole`,
      },
    ]);
  });

  it('a located file of the own part keeps the red, with no part-gate tail', () => {
    const out = compose(goInput({ records: recordsOf(gRed([OWN, MATE])) }));
    expect(out.kind).toBe('refuse');
    const [unmet] = refused(out);
    expect(unmet?.code).toBe('red-unchanged');
    expect(unmet?.subject).not.toContain('part gate');
  });

  it('a file handed over to this part (named by its own masks AND a sibling’s) is its own: the red stays', () => {
    const masks = { ...MASKS, own: [...MASKS.own, MATE] };
    const out = compose(
      goInput({ part: { own: [], siblings: [], masks }, records: recordsOf(gRed([MATE])) }),
    );
    expect(out.kind).toBe('refuse');
  });

  it('a located file in no part mask keeps the red', () => {
    const out = compose(goInput({ records: recordsOf(gRed(['tools/gen.go'])) }));
    expect(out.kind).toBe('refuse');
  });

  it('changed code outside the own masks keeps the red even when it is located in a sibling', () => {
    const changed = [OWN, 'scripts/gen.go'];
    const out = compose(
      goInput({ changed, covered: { value: changed }, records: recordsOf(gRed([MATE])) }),
    );
    expect(out.kind).toBe('refuse');
  });

  it('a red with no located files keeps the red in part mode (nothing proves where it is)', () => {
    expect(compose(goInput({ records: recordsOf(gRed()) })).kind).toBe('refuse');
  });
});

describe('F10 (b) compose: the delta against the base is retried by name before the defect', () => {
  const S = { file: 'apps/app/old.test.ts', name: 'old > legacy' };
  const X = { file: 'apps/app/cold.test.ts', name: 'cold > load' };
  const k = key('tests', 'app');
  const scene = (...extra: CheckRecord[]) => {
    const recs = greens();
    recs[0] = red([S, X], { key: k, startedAt: 20 });
    const base = red([S], { key: key('tests-base', 'app'), grade: 'base', startedAt: 30 });
    return { final: recs[0], records: recordsOf(...recs, base, ...extra) };
  };
  const retryRec = (over: Partial<CheckRecord>): CheckRecord =>
    fixtureRecord({
      key: k,
      checkId: 'tests',
      unit: 'app',
      grade: 'retry',
      startedAt: 40,
      ...over,
    });

  it('a red absent on the base asks one retry of exactly that test, naming the record it retries', () => {
    const { final, records } = scene();
    expect(compose(input({ records }))).toEqual({
      kind: 'run',
      units: [
        {
          checkId: 'tests',
          unit: 'app',
          grade: 'retry',
          retry: { of: final.id, tests: ['cold > load'] },
        },
      ],
    });
  });

  it('the retry named it passing: ready, the unit stale on the base; it stays red on retry: the final retry is never asked again (F12: the base is)', () => {
    const green = retryRec({ verdict: { kind: 'pass' }, passing: [X] });
    expect(compose(input({ records: scene(green).records }))).toMatchObject({
      kind: 'ready',
      stale: ['tests:app'],
    });
    const stillRed = retryRec({
      verdict: { kind: 'fail', reason: 'red' },
      failing: [X],
      failedCount: 1,
    });
    const { final, records } = scene(stillRed);
    expect(compose(input({ records }))).toEqual({
      kind: 'run',
      units: [
        {
          checkId: 'tests',
          unit: 'app',
          grade: 'retry',
          retry: { of: final.id, tests: ['cold > load'], tree: 'base' },
        },
      ],
    });
  });

  it('a retry chunk that died with no verdict reaches the class: the test it selected is asked again, not charged as a defect', () => {
    const Y = { file: 'apps/app/warm.test.ts', name: 'warm > start' };
    const recs = greens();
    recs[0] = red([S, X, Y], { key: k, startedAt: 20 });
    const base = red([S], { key: key('tests-base', 'app'), grade: 'base', startedAt: 30 });
    const answered = retryRec({
      verdict: { kind: 'fail', reason: 'red' },
      failing: [X],
      failedCount: 1,
      argv: ['vitest', 'run', 'apps/app/cold.test.ts', '-t', 'cold(?: > | )load'],
    });
    // Кусок с Y умер без вердикта (команда не влезла): списков нет, но argv называет, кого просили.
    const dead = retryRec({
      startedAt: 41,
      verdict: { kind: 'no-verdict', reason: 'env' },
      exit: 1,
      argv: ['vitest', 'run', 'apps/app/warm.test.ts', '-t', 'warm(?: > | )start'],
    });
    expect(compose(input({ records: recordsOf(...recs, base, answered, dead) }))).toEqual({
      kind: 'run',
      units: [
        {
          checkId: 'tests',
          unit: 'app',
          grade: 'retry',
          retry: { of: recs[0]?.id, tests: ['warm > start'] },
        },
      ],
    });
  });

  describe('F12: the base retry decides a delta red twice on the final', () => {
    const baseKey = key('tests-base', 'app');
    const stillRed = () =>
      retryRec({ verdict: { kind: 'fail', reason: 'red' }, failing: [X], failedCount: 1 });
    const onBase = (over: Partial<CheckRecord>): CheckRecord =>
      fixtureRecord({
        key: baseKey,
        checkId: 'tests',
        unit: 'app',
        grade: 'retry',
        startedAt: 50,
        ...over,
      });
    const LOCATED = ['apps/app/old.test.ts', 'packages/env/a.ts', 'packages/env/b.ts', X.file];
    const located = (records: Record<string, CheckRecord[]>, id: string) => {
      const k = key('tests', 'app');
      records[k] = (records[k] ?? []).map((r) => (r.id === id ? { ...r, located: LOCATED } : r));
      return records;
    };

    it('the base retry names it red: ready, the unit stale on the base, nothing run again', () => {
      const red1 = onBase({
        verdict: { kind: 'fail', reason: 'red' },
        failing: [X],
        failedCount: 1,
      });
      expect(compose(input({ records: scene(stillRed(), red1).records }))).toMatchObject({
        kind: 'ready',
        stale: ['tests:app'],
      });
    });

    it('the base retry names it passing: refuse; the defect files drop only the files of reds shared with the base, the source frames stay', () => {
      const green = onBase({ verdict: { kind: 'pass' }, passing: [X] });
      const { final, records } = scene(stillRed(), green);
      const out = compose(input({ records: located(records, final.id) }));
      expect(out.kind).toBe('refuse');
      if (out.kind !== 'refuse') return;
      const [unmet] = out.unmet;
      expect(unmet?.code).toBe('red-unchanged');
      // Файл теста дефекта — первым (rr-l-01 9f47), имя теста — в скобках перед причиной.
      expect(unmet?.files).toEqual([X.file, 'packages/env/a.ts', 'packages/env/b.ts']);
      expect(unmet?.subject).toMatch(
        /\(defect: cold > load — на базе этот тест не красный .*повтор базы \S+ зелёный на файле теста\) in apps\/app\/cold\.test\.ts, packages\/env\/a\.ts, packages\/env\/b\.ts$/,
      );
    });

    it('one base retry is terminal: green with no passing names (jest-like runner), without a verdict, red only by the whole file — refuse, never asked again', () => {
      const file = ['vitest', 'run', X.file];
      for (const [r, why] of [
        [onBase({ verdict: { kind: 'pass' }, argv: file }), 'зелёный на файле теста'],
        [
          onBase({ verdict: { kind: 'no-verdict', reason: 'env' }, argv: file }),
          'без вердикта (env)',
        ],
        [
          onBase({
            verdict: { kind: 'fail', reason: 'red' },
            argv: file,
            failing: [{ file: X.file, name: `[ ${X.file} ]` }],
            failedCount: 1,
          }),
          'красный файлом целиком',
        ],
      ] as const) {
        const out = compose(input({ records: scene(stillRed(), r).records }));
        expect(out.kind).toBe('refuse');
        expect(out.kind === 'refuse' ? out.unmet[0]?.subject : '').toContain(why);
      }
    });

    it('a base retry of another tree key or grade says nothing: the base retry is asked again', () => {
      for (const r of [
        onBase({ key: key('tests', 'app'), failing: [X] }),
        // Свежий прогон БАЗЫ (не повтор) с тем же красным S: красный базы прежний, X на базе нет.
        onBase({
          grade: 'base',
          verdict: { kind: 'fail', reason: 'red' },
          failing: [S],
          failedCount: 1,
        }),
      ])
        expect(compose(input({ records: scene(stillRed(), r).records }))).toMatchObject({
          kind: 'run',
          units: [{ grade: 'retry', retry: { tree: 'base' } }],
        });
    });

    it('a retry template that takes no files (pytest by node id): no base retry, the delta red twice on the final is a defect at once', () => {
      const py = fixtureEntry({ filter: { kind: 'pytest', argv: ['pytest', '{tests}'] } });
      const out = compose(
        input({
          registry: fixtureRegistry({ checks: [py, registry.checks[1]!] }),
          records: scene(stillRed()).records,
        }),
      );
      expect(out.kind).toBe('refuse');
      expect(out.kind === 'refuse' ? out.unmet.map((u) => u.code) : []).toContain('red-unchanged');
    });
  });

  it('a defect red of a runner below the repo root (cwd apps/core) keeps the source frames, drops the base-shared file and adds the test file from the repo root when the located list missed it', () => {
    const W = 'ci:whole';
    const ci = fixtureEntry({ id: W, unit: 'project', cwd: 'apps/core', filter: undefined });
    const reg = fixtureRegistry({ checks: [ci] });
    const legacy = { file: 'src/env.test.ts', name: '[ src/env.test.ts ]' };
    const mr = { file: 'src/conductor/board/mr-state.integration.test.ts', name: 'MR > column' };
    const finalRec = red([legacy, mr], {
      key: key(W, '.'),
      checkId: W,
      unit: '.',
      startedAt: 20,
      located: ['apps/core/src/env.test.ts', 'apps/core/src/a.ts', 'packages/x/b.ts'],
    });
    const baseRec = red([legacy], {
      key: key(`${W}-base`, '.'),
      checkId: W,
      unit: '.',
      grade: 'base',
      startedAt: 30,
    });
    const out = compose(
      input({
        registry: reg,
        keys: [pair(W, '.', true)],
        records: recordsOf(finalRec, baseRec),
      }),
    );
    expect(out.kind).toBe('refuse');
    if (out.kind !== 'refuse') return;
    expect(out.unmet[0]?.files).toEqual([
      'apps/core/src/conductor/board/mr-state.integration.test.ts',
      'apps/core/src/a.ts',
      'packages/x/b.ts',
    ]);
    // Раннер печатает от корня пакета, а cwd проверки — корень репо (`pnpm -r`): путь строк ошибок
    // с тем же хвостом — он, не `src/…` от корня репо.
    const atRoot = fixtureEntry({ id: W, unit: 'project', cwd: '', filter: undefined });
    const found = 'apps/core/src/conductor/board/mr-state.integration.test.ts';
    const rootIn = (located: string[]) =>
      compose(
        input({
          registry: fixtureRegistry({ checks: [atRoot] }),
          keys: [pair(W, '.', true)],
          records: recordsOf({ ...finalRec, located }, baseRec),
        }),
      );
    const rootOut = rootIn([...(finalRec.located ?? []), found]);
    expect(rootOut.kind === 'refuse' ? rootOut.unmet[0]?.files : rootOut).toEqual([
      found,
      'apps/core/src/a.ts',
      'packages/x/b.ts',
    ]);
    // Строки ошибок файл теста не назвали (их ≤50): `src/…` от корня репо не лежит ни под одной
    // единицей — несуществующий путь не называется, остаются строки ошибок записи.
    const missed = rootIn(finalRec.located ?? []);
    expect(missed.kind === 'refuse' ? missed.unmet[0]?.files : missed).toEqual([
      'apps/core/src/a.ts',
      'packages/x/b.ts',
    ]);
    // Красный, общий с базой, в том же файле, что тест дефекта: файл теста дефекта не вычитается
    // (вернуть его путь от корня здесь нечем — он не под каталогом единицы).
    const mate = { file: mr.file, name: 'MR > legacy column' };
    const sameFile = compose(
      input({
        registry: fixtureRegistry({ checks: [atRoot] }),
        keys: [pair(W, '.', true)],
        records: recordsOf(
          {
            ...finalRec,
            failing: [legacy, mate, mr],
            failedCount: 3,
            located: [...(finalRec.located ?? []), found],
          },
          { ...baseRec, failing: [legacy, mate], failedCount: 2 },
        ),
      }),
    );
    expect(sameFile.kind === 'refuse' ? sameFile.unmet[0]?.files : sameFile).toEqual([
      found,
      'apps/core/src/a.ts',
      'packages/x/b.ts',
    ]);
    // Путь от корня под каталогом единицы реестра — путь репо, добавляется.
    const underUnit = { file: 'apps/app/src/new.test.ts', name: 'new > red' };
    const viaUnit = compose(
      input({
        registry: fixtureRegistry({ checks: [atRoot] }),
        keys: [pair(W, '.', true)],
        records: recordsOf({ ...finalRec, failing: [legacy, underUnit], failedCount: 2 }, baseRec),
      }),
    );
    expect(viaUnit.kind === 'refuse' ? viaUnit.unmet[0]?.files : viaUnit).toEqual([
      underUnit.file,
      'apps/core/src/a.ts',
      'packages/x/b.ts',
    ]);
  });

  it('scenario B: a split part whose own source frame breaks a sibling test is refused, not deferred (the source frame survives the narrowing)', () => {
    const W = 'ci:whole';
    const ci = fixtureEntry({ id: W, unit: 'project', cwd: '', filter: undefined });
    const OWN = 'packages/own/a.ts';
    const mateX = { file: 'packages/mate/x.test.ts', name: 'mate > x' };
    const old = { file: 'packages/mate/old.test.ts', name: 'mate > old' };
    const finalRec = red([old, mateX], {
      key: key(W, '.'),
      checkId: W,
      unit: '.',
      startedAt: 20,
      located: [OWN, mateX.file, old.file],
    });
    const baseRec = red([old], {
      key: key(`${W}-base`, '.'),
      checkId: W,
      unit: '.',
      grade: 'base',
      startedAt: 30,
    });
    const out = compose(
      input({
        registry: fixtureRegistry({ units: {}, checks: [ci] }),
        changed: [OWN],
        covered: { value: [OWN] },
        keys: [pair(W, '.', true)],
        records: recordsOf(finalRec, baseRec),
        part: {
          own: [],
          siblings: [],
          masks: { own: ['packages/own/**'], siblings: [['packages/mate/**']], foldCase: false },
        },
      }),
    );
    expect(out.kind).toBe('refuse');
    if (out.kind !== 'refuse') return;
    expect(out.unmet[0]?.code).toBe('red-unchanged');
    // Файл теста дефекта первым, кадр исходника части — следом: он остаётся, и суд части его видит.
    expect(out.unmet[0]?.files).toEqual([mateX.file, OWN]);
  });

  it('a deterministic check (static) is never retried: its delta is a defect at once', () => {
    const lintKey = key('lint', 'app');
    const recs = greens().map((r) =>
      r.key === lintKey ? red([X], { key: lintKey, checkId: 'lint', startedAt: 20 }) : r,
    );
    const out = compose(input({ records: recordsOf(...recs) }));
    expect(out.kind === 'run' ? out.units.map((u) => u.grade) : []).not.toContain('retry');
  });
});

describe('final-gate subject names the defect test (rr-l-01 9f47)', () => {
  const CAT = {
    file: 'apps/app/src/observer/catalog.test.ts',
    name: 'stage 8 signal catalog > (c) every named selftest exists as a test',
  };
  const ENV = { file: 'apps/app/src/env.test.ts', name: 'env > stand is up' };
  // Кадры помощников стенда: их печатает и красный базы — подпись по ним не говорит, где дефект.
  const HELPERS = [
    'apps/app/src/stand/clean-base.ts',
    'apps/app/src/stand/live.ts',
    'apps/app/src/stand/stand.ts',
  ];
  const k = key('tests', 'app');
  const bk = key('tests-base', 'app');
  const gate = (finalLocated: string[], changed?: string[]) => {
    const recs = greens();
    recs[0] = red([CAT, ENV], { key: k, startedAt: 20, located: finalLocated });
    const base = red([ENV], {
      key: bk,
      grade: 'base',
      startedAt: 30,
      located: [...HELPERS, ENV.file],
    });
    const again = (over: Partial<CheckRecord>): CheckRecord =>
      fixtureRecord({ checkId: 'tests', unit: 'app', grade: 'retry', ...over });
    const stillRed = again({
      key: k,
      startedAt: 40,
      verdict: { kind: 'fail', reason: 'red' },
      failing: [CAT],
      failedCount: 1,
    });
    const greenOnBase = again({
      key: bk,
      startedAt: 50,
      verdict: { kind: 'pass' },
      passing: [CAT],
    });
    const out = compose(
      input({
        records: recordsOf(...recs, base, stillRed, greenOnBase),
        ...(changed ? { changed, covered: { value: changed } } : {}),
      }),
    );
    return out.kind === 'refuse' ? out.unmet[0] : undefined;
  };

  it('a task-introduced red whose helper frames are shared with the base names the test and its file first, not the helpers', () => {
    const unmet = gate([...HELPERS, CAT.file]);
    expect(unmet?.code).toBe('red-unchanged');
    expect(unmet?.subject).toContain('stage 8 signal catalog');
    expect(unmet?.subject).toMatch(
      /^tests:app \(defect: stage 8 signal catalog > \(c\) every named selftest exists as a test — на базе этот тест не красный/,
    );
    expect(unmet?.files?.[0]).toMatch(/observer\/catalog\.test\.ts$/);
    expect((unmet?.files ?? []).filter((f) => HELPERS.includes(f))).toEqual([]);
    expect(unmet?.subject).toMatch(/\) in apps\/app\/src\/observer\/catalog\.test\.ts$/);
  });

  it('a changed file framed by the red stays named even when the base frames it too, right after the test files', () => {
    const own = 'apps/app/src/stand/live.ts';
    const unmet = gate([...HELPERS, CAT.file], ['packages/shared/index.ts', own]);
    expect(unmet?.files).toEqual([CAT.file, own]);
  });
});

describe('a partial ci: command outside the change (rr-l-01 e192c730)', () => {
  const W = 'ci:x';
  const ci = fixtureEntry({
    id: W,
    unit: 'project',
    cwd: '',
    filter: undefined,
    report: 'vitest',
    selects: ['packages/web'],
  });
  const reg = fixtureRegistry({
    units: {
      'apps/core': { paths: ['apps/core/'], consumes: [] },
      'packages/web': { paths: ['packages/web/'], consumes: ['packages/ui'] },
      'packages/ui': { paths: ['packages/ui/'], consumes: [] },
    },
    machinery: ['vitest.config.ts'],
    checks: [ci],
  });
  const gate = (changed: string[], entry = ci) =>
    compose(
      input({
        registry: { ...reg, checks: [entry] },
        changed,
        covered: { value: changed },
        keys: [pair(W, '.', true)],
        records: recordsOf(red([], { key: key(W, '.'), checkId: W, unit: '.', startedAt: 20 })),
      }),
    );

  it('its unnamed red with untouched selected packages asks for a base run, not red-unchanged', () => {
    expect(gate(['apps/core/src/economy/a.ts'])).toEqual({
      kind: 'run',
      units: [{ checkId: W, unit: '.', grade: 'base' }],
    });
  });

  it('a touched selected package (or its closure, or the machinery) keeps the unnamed red a defect at once', () => {
    for (const changed of [
      ['packages/web/src/a.ts'],
      ['packages/ui/src/b.ts'],
      ['vitest.config.ts', 'apps/core/src/economy/a.ts'],
    ]) {
      const out = gate(changed);
      expect(out.kind === 'refuse' ? out.unmet.map((u) => u.code) : out).toEqual(['red-unchanged']);
    }
    // Без `selects` (команда на весь репо, файл проекта) — по-прежнему всё в замыкании изменения.
    const { selects: _drop, ...whole } = ci;
    const out = gate(['apps/core/src/economy/a.ts'], whole);
    expect(out.kind === 'refuse' ? out.unmet.map((u) => u.code) : out).toEqual(['red-unchanged']);
  });
});

describe('an unnamed red outside the change with a green base asks for one rerun (real6 review 🟡2)', () => {
  const W = 'ci:x';
  const base = {
    id: W,
    unit: 'project' as const,
    cwd: '',
    filter: undefined,
    report: 'vitest' as const,
    selects: ['packages/web'],
  };
  const plain = fixtureEntry(base);
  // С шаблоном повтора проверка повторяема: путь «красный и зелёный рядом» не должен уйти в повтор по именам.
  const retryableEntry = fixtureEntry({
    ...base,
    retry: { kind: 'vitest', argv: ['vitest', 'run', '{files}', '-t', '{tests}'] },
  });
  const reg = (entry: typeof plain) =>
    fixtureRegistry({
      units: {
        'apps/core': { paths: ['apps/core/'], consumes: [] },
        'packages/web': { paths: ['packages/web/'], consumes: ['packages/ui'] },
        'packages/ui': { paths: ['packages/ui/'], consumes: [] },
      },
      machinery: ['vitest.config.ts'],
      checks: [entry],
    });
  const k = key(W, '.');
  const bk = key(`${W}-base`, '.');
  const outside = ['apps/core/src/economy/a.ts'];
  const unnamed = (startedAt: number): CheckRecord =>
    red([], { key: k, checkId: W, unit: '.', startedAt });
  const greenBase = fixtureRecord({
    key: bk,
    checkId: W,
    unit: '.',
    grade: 'base',
    startedAt: 30,
  });
  const gate = (entry: typeof plain, changed: string[], ...recs: CheckRecord[]) =>
    compose(
      input({
        registry: reg(entry),
        changed,
        covered: { value: changed },
        keys: [pair(W, '.', true)],
        records: recordsOf(...recs),
      }),
    );

  it.each([
    ['not retryable', plain],
    ['retryable', retryableEntry],
  ])(
    'base green, nothing else yet (%s): the final tree is rerun once, by the red record, with no test names',
    (_name, entry) => {
      const first = unnamed(20);
      expect(gate(entry, outside, first, greenBase)).toEqual({
        kind: 'run',
        units: [{ checkId: W, unit: '.', grade: 'retry', retry: { of: first.id, tests: [] } }],
      });
    },
  );

  it.each([
    ['not retryable', plain],
    ['retryable', retryableEntry],
  ])('the rerun is green (%s): the red was transient → ready, listed as flaky', (_name, entry) => {
    const rerun = fixtureRecord({ key: k, checkId: W, unit: '.', startedAt: 40 });
    const out = gate(entry, outside, unnamed(20), greenBase, rerun);
    expect(out).toMatchObject({ kind: 'ready', flaky: [`${W}:.`] });
  });

  it('the rerun is red again: it decides — red-unchanged at once, no third run', () => {
    const out = gate(plain, outside, unnamed(20), greenBase, unnamed(40));
    expect(out.kind === 'refuse' ? out.unmet.map((u) => u.code) : out).toEqual(['red-unchanged']);
  });

  it('a rerun that gave no verdict because of the environment closes the question: red-unchanged, not a second rerun', () => {
    const lost = fixtureRecord({
      key: k,
      checkId: W,
      unit: '.',
      startedAt: 40,
      verdict: { kind: 'no-verdict', reason: 'env' },
    });
    const out = gate(plain, outside, unnamed(20), greenBase, lost);
    expect(out.kind === 'refuse' ? out.unmet.map((u) => u.code) : out).toEqual(['red-unchanged']);
  });

  it('a rerun that was aborted does not count: it is asked again', () => {
    const aborted = fixtureRecord({
      key: k,
      checkId: W,
      unit: '.',
      startedAt: 40,
      verdict: { kind: 'no-verdict', reason: 'aborted' },
    });
    const first = unnamed(20);
    expect(gate(plain, outside, first, greenBase, aborted)).toMatchObject({
      kind: 'run',
      units: [{ grade: 'retry', retry: { of: first.id, tests: [] } }],
    });
  });

  it('inside the changed closure the unnamed red stays a defect at once: no base run, no rerun', () => {
    for (const changed of [['packages/web/src/a.ts'], ['vitest.config.ts']]) {
      const out = gate(plain, changed, unnamed(20), greenBase);
      expect(out.kind === 'refuse' ? out.unmet.map((u) => u.code) : out).toEqual(['red-unchanged']);
    }
  });

  it('a named red outside the change with a green base is not this rule: defect as before', () => {
    const t = { file: 'apps/core/src/economy/b.test.ts', name: 'b > breaks' };
    const out = gate(
      plain,
      outside,
      red([t], { key: k, checkId: W, unit: '.', startedAt: 20 }),
      greenBase,
    );
    expect(out.kind === 'refuse' ? out.unmet.map((u) => u.code) : out).toEqual(['red-unchanged']);
  });
});
