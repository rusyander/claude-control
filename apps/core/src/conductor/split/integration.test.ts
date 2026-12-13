import { describe, expect, it } from 'vitest';
import type { LiveTask } from '../../journal/resume.ts';
import type { UnitCreated } from '../units/index.ts';
import { hasParallelPair, integrationUnitsOf, partsNeedIntegration } from './integration.ts';
import type { ProposedUnit } from './split.types.ts';

/**
 * Когда частям деления нужна интеграция (s13, ts-l-01): XL с параллельными частями в одном
 * репозитории не раздаётся детям. Решение `partsNeedIntegration` по части — то же, что решение
 * `integrationUnitsOf` по созданным единицам: одно правило, два входа.
 */

const part = (name: string, repoKey: string, deps: string[] = []): ProposedUnit => ({
  name,
  repoKey,
  ownedPaths: [`${name}/**`],
  deps,
  contract: false,
  estimate: { minutes: null, tokens: null },
});

/** Те же части, как их создаёт запуск: имя части — её id. */
const created = (units: readonly ProposedUnit[]): UnitCreated[] =>
  units.map((u) => ({
    unitId: u.name,
    name: u.name,
    repoKey: u.repoKey,
    branch: `agentdeck/${u.name}`,
    ownedPaths: u.ownedPaths,
    after: u.deps,
    contract: false,
    splitId: 's',
  }));

const lead = (cls: 'L' | 'XL') =>
  ({
    state: { created: { lead: { profile: 'p' } }, lead: { taskClass: { class: cls } } },
  }) as unknown as LiveTask;

const SHAPES: { title: string; units: ProposedUnit[]; need: boolean }[] = [
  {
    title: 'two parallel parts in one repo',
    units: [part('a', 'r'), part('b', 'r')],
    need: true,
  },
  {
    title: 'fan-out a -> (b, c) in one repo',
    units: [part('a', 'r'), part('b', 'r', ['a']), part('c', 'r', ['a'])],
    need: true,
  },
  {
    title:
      'a(X) -> b(Y) -> c(X): the order runs through another repo, so a and c are parallel in X',
    units: [part('a', 'X'), part('b', 'Y', ['a']), part('c', 'X', ['b'])],
    need: true,
  },
  {
    title: 'a chain in one repo',
    units: [part('a', 'r'), part('b', 'r', ['a']), part('c', 'r', ['b'])],
    need: false,
  },
  { title: 'one part per repo in two repos', units: [part('a', 'X'), part('b', 'Y')], need: false },
  { title: 'a single part', units: [part('a', 'r')], need: false },
  {
    title: 'two parallel parts in one repo beside a part of another repo',
    units: [part('a', 'X'), part('b', 'X'), part('c', 'Y', ['a'])],
    need: true,
  },
];

describe('partsNeedIntegration', () => {
  for (const shape of SHAPES)
    it(`${shape.title} → ${shape.need}`, () => {
      expect(partsNeedIntegration(shape.units)).toBe(shape.need);
    });

  it('a transitive dependency (c after b after a) is a chain, not a parallel pair', () => {
    expect(
      partsNeedIntegration([part('a', 'r'), part('b', 'r', ['a']), part('c', 'r', ['b'])]),
    ).toBe(false);
  });

  it('a dependency into another repo does not order the parts of this repo', () => {
    // b ждёт a в другом репозитории, но в репозитории X они не связаны — параллель есть.
    expect(partsNeedIntegration([part('a', 'Y'), part('b', 'X', ['a']), part('c', 'X')])).toBe(
      true,
    );
  });

  for (const cls of ['L', 'XL'] as const)
    for (const shape of SHAPES)
      it(`${cls}: ${shape.title} → the same answer as the integration units made at launch`, () => {
        const made = integrationUnitsOf(lead(cls), created(shape.units), 's', () => 'integ');
        expect(partsNeedIntegration(shape.units)).toBe(made.length > 0);
      });
});

describe('hasParallelPair', () => {
  it('reads only unitId and after; an id outside the set is ignored', () => {
    expect(hasParallelPair([{ unitId: 'b', after: ['gone'] }])).toBe(false);
    expect(
      hasParallelPair([
        { unitId: 'a', after: [] },
        { unitId: 'b', after: ['a'] },
        { unitId: 'c', after: ['b'] },
      ]),
    ).toBe(false);
    expect(
      hasParallelPair([
        { unitId: 'a', after: [] },
        { unitId: 'b', after: ['a'] },
        { unitId: 'c', after: ['a'] },
      ]),
    ).toBe(true);
  });
});
