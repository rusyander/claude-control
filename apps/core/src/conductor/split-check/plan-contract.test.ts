import { describe, expect, it } from 'vitest';
import { kindCheckFor } from '../../verifier/classes/kinds.ts';
import { decideSplit } from './split-check.ts';
import type { SplitCheckInput, SplitPlanContract, SplitUnit } from './split-check.types.ts';

/**
 * Договор плана ведущего (этап 11, D6, P137) поверх P39: у каждого куска решаемая проверка,
 * годная роль, критерии кусков покрывают все открытые требования, входы — от кусков-зависимостей,
 * общий интерфейс — через кусок-каркас `implement`, механика без полной спецификации понижена до
 * `implement`. Все пробелы — в одном отказе. Без договора правила плана не действуют.
 */

const R1 = '01920000-0000-7000-8000-0000000000e1';
const R2 = '01920000-0000-7000-8000-0000000000e2';
const CHECKS = new Set(['r1:test', 'r1:lint']);

const plan = (open: string[] = [R1]): SplitPlanContract => ({
  resolvesCheck: (repoKey, checkId) => CHECKS.has(`${repoKey}:${checkId}`),
  openRequirements: open,
});

const piece = (name: string, over: Partial<SplitUnit> = {}): SplitUnit => ({
  name,
  repoKey: 'r1',
  ownedPaths: [`${name}/**`],
  deps: [],
  contract: false,
  estimate: { minutes: null, tokens: null },
  check: 'test',
  role: 'implement',
  acRefs: [R1],
  ...over,
});

const input = (units: SplitUnit[], over: Partial<SplitCheckInput> = {}): SplitCheckInput => ({
  units,
  deliverable: { kind: 'change' },
  capacity: { slots: 4, minutes: null },
  foldCase: false,
  plan: plan(),
  ...over,
});

const codes = (i: SplitCheckInput): string[] => {
  const d = decideSplit(i);
  return d.verdict === 'refused' ? d.problems.map((p) => p.code).sort() : [];
};

const FULL_SPEC = { files: ['b/x.ts'], interface: 'export function x(): number', check: 'test' };

describe('split check: lead plan contract', () => {
  it('D6 table: one row per rule, every gap of a plan in one refusal', () => {
    const rows: { name: string; in: SplitCheckInput; codes: string[] }[] = [
      { name: 'complete plan', in: input([piece('a'), piece('b', { deps: ['a'] })]), codes: [] },
      {
        name: 'piece without a check',
        in: input([piece('a'), piece('b', { check: undefined })]),
        codes: ['no-check'],
      },
      {
        name: 'check the registry does not resolve',
        in: input([piece('a'), piece('b', { check: 'e2e' })]),
        codes: ['unknown-check'],
      },
      {
        name: 'role that is not a piece role',
        in: input([piece('a'), piece('b', { role: 'recon' })]),
        codes: ['bad-role'],
      },
      {
        name: 'open requirement no piece covers',
        in: input([piece('a'), piece('b')], { plan: plan([R1, R2]) }),
        codes: ['uncovered-requirement'],
      },
      {
        name: 'input from a piece that is not a dep',
        in: input([piece('a'), piece('b', { inputs: [{ from: 'a', iface: 'A' }] })]),
        codes: ['input-not-dep'],
      },
      {
        name: 'input from an unknown piece',
        in: input([piece('a'), piece('b', { inputs: [{ from: 'zz', iface: 'A' }] })]),
        codes: ['input-not-dep'],
      },
      {
        name: 'shared interface without an implement skeleton',
        in: input([
          piece('a', { role: 'mechanical', spec: FULL_SPEC }),
          piece('b', { deps: ['a'], inputs: [{ from: 'a', iface: 'A' }] }),
          piece('c', { deps: ['a'], inputs: [{ from: 'a', iface: 'A' }] }),
        ]),
        codes: ['no-skeleton'],
      },
      {
        name: 'shared interface through an implement skeleton',
        in: input([
          piece('a'),
          piece('b', { deps: ['a'], inputs: [{ from: 'a', iface: 'A' }] }),
          piece('c', { deps: ['a'], inputs: [{ from: 'a', iface: 'A' }] }),
        ]),
        codes: [],
      },
      {
        name: 'solo piece is judged too',
        in: input([piece('a', { check: undefined, acRefs: [] })]),
        codes: ['no-check', 'uncovered-requirement', 'untraced-piece'],
      },
      {
        name: 'D7 implement piece tracing to no requirement',
        in: input([piece('a'), piece('b', { acRefs: [] })]),
        codes: ['untraced-piece'],
      },
      {
        name: 'D7 mechanical piece tracing to no requirement',
        in: input([piece('a'), piece('b', { role: 'mechanical', spec: FULL_SPEC, acRefs: [] })]),
        codes: ['untraced-piece'],
      },
      {
        name: 'D7 skeleton without acRefs: another piece takes its interface',
        in: input([
          piece('a', { acRefs: [] }),
          piece('b', { deps: ['a'], inputs: [{ from: 'a', iface: 'A' }] }),
        ]),
        codes: [],
      },
      {
        name: 'D7 review and integrate pieces carry no requirement',
        in: input([
          piece('a'),
          piece('r', { role: 'review', deps: ['a'], acRefs: [] }),
          piece('i', { role: 'integrate', deps: ['r'], acRefs: [] }),
        ]),
        codes: [],
      },
      {
        name: 'D7 no open requirements: nothing to trace',
        in: input([piece('a', { acRefs: [] })], { plan: plan([]) }),
        codes: [],
      },
    ];
    for (const row of rows)
      expect({ row: row.name, codes: codes(row.in) }).toEqual({
        row: row.name,
        codes: row.codes,
      });
  });

  it('D6 a plan with three gaps is ONE refusal naming all three; the fixed plan is accepted', () => {
    const gaps = input([
      piece('a', { check: undefined }),
      piece('b', { role: 'plan', deps: ['a'] }),
      piece('c', { inputs: [{ from: 'b', iface: 'B' }] }),
    ]);
    const refused = decideSplit(gaps);
    expect(refused.verdict).toBe('refused');
    expect(codes(gaps)).toEqual(['bad-role', 'input-not-dep', 'no-check']);
    expect(refused.reasons).toHaveLength(3);
    expect(refused.reasons.join(' | ')).toMatch(/no-check: a .*bad-role: b .*input-not-dep: c/);
    const fixed = decideSplit(
      input([
        piece('a'),
        piece('b', { deps: ['a'] }),
        piece('c', { deps: ['b'], inputs: [{ from: 'b', iface: 'B' }] }),
      ]),
    );
    expect(fixed).toMatchObject({
      verdict: 'accepted',
      roles: { a: 'implement', b: 'implement', c: 'implement' },
      demoted: [],
    });
  });

  it('D6 mechanical without a complete spec runs as implement, the reason names what is missing', () => {
    const d = decideSplit(
      input([
        piece('a', { role: 'mechanical', spec: { files: ['a/x.ts'] } }),
        piece('b', { role: 'mechanical', spec: FULL_SPEC }),
        piece('c', { role: undefined }),
      ]),
    );
    expect(d).toMatchObject({
      verdict: 'accepted',
      roles: { a: 'implement', b: 'mechanical', c: 'implement' },
      demoted: [{ unit: 'a', missing: ['interface', 'check'] }],
    });
    expect(d.reasons).toContain(
      'a: mechanical without a complete spec (interface, check) → implement',
    );
  });

  it('stage 18 P227: a mechanical piece of one kind class needs no interface; a code piece without one is still demoted', () => {
    const i18n = ['packages/web/src/i18n/en.ts', 'packages/web/src/i18n/ru.ts'];
    const d = decideSplit(
      input([
        piece('t', {
          role: 'mechanical',
          ownedPaths: ['packages/web/src/i18n/**'],
          spec: { files: i18n, check: 'test' },
        }),
        piece('d', {
          role: 'mechanical',
          ownedPaths: ['docs/**', 'README.md'],
          spec: { files: ['docs/architecture.md', 'README.md'], check: 'lint' },
        }),
        // Один файл кода среди документов — кусок не целиком одного класса.
        piece('m', {
          role: 'mechanical',
          ownedPaths: ['guides/a.md', 'packages/web/src/app.ts'],
          spec: { files: ['guides/a.md', 'packages/web/src/app.ts'], check: 'test' },
        }),
        // Класс вида не заменяет проверку: без неё кусок по-прежнему понижается.
        piece('n', {
          role: 'mechanical',
          ownedPaths: ['locales/**'],
          spec: { files: ['locales/ru/app.json'] },
        }),
      ]),
    );
    expect(d).toMatchObject({
      verdict: 'accepted',
      roles: { t: 'mechanical', d: 'mechanical', m: 'implement', n: 'implement' },
      demoted: [
        { unit: 'm', missing: ['interface'] },
        { unit: 'n', missing: ['check'] },
      ],
    });
    expect(d.reasons).toEqual(
      expect.arrayContaining([
        't: mechanical without an interface: the translation class check accepts it',
        'd: mechanical without an interface: the docs class check accepts it',
      ]),
    );
  });

  it('F-154 a spec file that climbs out with .. or is absolute is not a document: the piece is demoted to implement', () => {
    for (const file of [
      'docs/../src/evil.ts',
      '/etc/evil.md',
      'C:/x/evil.md',
      'docs\\..\\src\\evil.ts',
      '\\etc\\evil.md',
      '\\\\server\\share\\evil.md',
      '//server/share/evil.md',
      'c:\\x\\evil.md',
    ]) {
      const d = decideSplit(
        input([
          piece('x', {
            role: 'mechanical',
            ownedPaths: ['docs/**'],
            spec: { files: [file], check: 'lint' },
          }),
        ]),
      );
      expect(d).toMatchObject({
        verdict: 'accepted',
        roles: { x: 'implement' },
        demoted: [{ unit: 'x', missing: ['interface'] }],
      });
    }
  });

  it('F-154 an owned path that climbs out or is absolute is not a document piece either, whatever the slashes', () => {
    for (const owned of [
      '../src/**',
      '..\\src\\**',
      'docs\\..\\src\\**',
      '/etc/**',
      '\\\\server\\share\\**',
    ]) {
      const d = decideSplit(
        input([
          piece('x', {
            role: 'mechanical',
            ownedPaths: [owned],
            spec: { files: ['docs/ok.md'], check: 'lint' },
          }),
        ]),
      );
      expect(d, owned).toMatchObject({ roles: { x: 'implement' } });
    }
    // Тот же кусок со своими путями внутри корня остаётся документом.
    const ok = decideSplit(
      input([
        piece('x', {
          role: 'mechanical',
          ownedPaths: ['docs/**'],
          spec: { files: ['docs/ok.md'], check: 'lint' },
        }),
      ]),
    );
    expect(ok).toMatchObject({ roles: { x: 'mechanical' } });
  });

  it('an integrate piece runs as implement: the integrate unit role belongs to the core merge unit alone', () => {
    // ts-s-01f: дочерняя задача интеграции разложила работу на цепочку кусков `integrate`; роль
    // дошла до единиц, и копия первой не создалась («no open unit»), задача упала, не начав.
    const d = decideSplit(
      input([
        piece('typecheck', { role: 'integrate', acRefs: [] }),
        piece('lint', { role: 'integrate', deps: ['typecheck'], acRefs: [] }),
        piece('review', { role: 'review', deps: ['lint'], acRefs: [] }),
        piece('a'),
      ]),
    );
    expect(d).toMatchObject({
      verdict: 'accepted',
      roles: { typecheck: 'implement', lint: 'implement', review: 'review', a: 'implement' },
      demoted: [],
    });
    expect(d.reasons).toEqual(
      expect.arrayContaining([
        "typecheck: integrate is the core's own merge unit (no MR of its own) → the piece runs as implement",
        "lint: integrate is the core's own merge unit (no MR of its own) → the piece runs as implement",
      ]),
    );
    expect(d.reasons.filter((r) => r.includes('integrate is'))).toHaveLength(2);
  });

  it('D6 without the plan contract the lead rules are not judged (P39 only)', () => {
    const d = decideSplit(
      input([piece('a', { check: undefined, role: 'recon' }), piece('b')], {
        plan: undefined,
      }),
    );
    expect(d.verdict).toBe('accepted');
    expect(d).not.toHaveProperty('roles');
  });
});

describe('F-163: a path outside the copy root gives no kind class, in the plan contract and at the step', () => {
  const paths = [
    'docs/../src/x.ts',
    '/docs/a.md',
    '\\docs\\a.md',
    'C:/docs/a.md',
    'docs\\..\\src\\x.ts',
  ];
  for (const p of paths)
    it(`kindCheckFor([${JSON.stringify(p)}]) is null, the same set that keeps a docs file`, () => {
      expect(kindCheckFor([p])).toBeNull();
      expect(kindCheckFor(['docs/a.md', p])).toBeNull();
    });

  it('a plain docs path keeps its class; the guard does not eat dots in a name', () => {
    expect(kindCheckFor(['docs/a.md'])?.id).toBe('docs');
    expect(kindCheckFor(['docs/a..b.md'])?.id).toBe('docs');
  });
});
