import type { StepDef } from '@agentdeck/contracts/core/scenario';
import { describe, expect, it } from 'vitest';
import type { SplitEnv } from '../../conductor/estimate/index.ts';
import { PIECES, seedBeM01Split } from '../../conductor/gates/__fixtures__/be-m-01-split.ts';
import { BIN_BUDGET, buildBrief } from '../../context/brief/index.ts';
import { openFresh } from '../../journal/__fixtures__/journal-harness.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import type { ConductorWiringDeps } from './conductor-wiring.types.ts';
import { splitHooksWith } from './split.ts';

/**
 * Настоящий прогон этапа 13 be-m-01: бриф единицы деления называл только её пути, и ревью U1
 * (модели Go) подняло блокирующие находки и новые требования по контракту U2 и миграции U3, а
 * правка U1 сделала их работу. Теперь раздел владения на старте единицы и перед КАЖДЫМ её шагом
 * (работа, ревью, правка) называет остальные единицы деления — имя, роль, пути, порядок — и
 * говорит, что их работа — не находка и не требование этой единицы. Задача — настоящий журнал.
 */

async function stand() {
  const { task } = await openFresh();
  const split = seedBeM01Split(task);
  const deps = { registry: { live: () => task } } as unknown as ConductorWiringDeps;
  return { task, split, hooks: splitHooksWith(deps, {} as SplitEnv) };
}

const ctx = (unitId: string, kind: string) => ({
  taskId: 't1',
  unitId,
  repoKey: 'r1',
  copyDir: '/nowhere/copy',
  stepId: 'st1',
  def: { id: kind, kind } as unknown as StepDef,
  round: 0,
  sessionId: null,
});

const textOf = (sections: readonly unknown[]): string => JSON.stringify(sections);

const SIBLINGS_RULE =
  "Work owned by those units is not this unit's: never a blocking finding here, never a new requirement of this unit; the integration unit checks the whole.";

describe('split siblings in the ownership brief (be-m-01)', () => {
  it('unit start and every step kind of U1 name U2, U3 (paths, role, order) and the integration unit', async () => {
    const { task, split, hooks } = await stand();
    const briefs = [
      textOf((await hooks.onUnitStart!(ctx(split.units.U1, 'work'))).sections),
      ...(await Promise.all(
        ['work', 'review', 'fix'].map(async (kind) =>
          textOf((await hooks.preStep!(ctx(split.units.U1, kind))).sections),
        ),
      )),
    ];
    for (const brief of briefs) {
      expect(brief).toContain(`Owned paths of this unit: ${PIECES.U1.ownedPaths.join(', ')}.`);
      expect(brief).toContain('Other units of this split:');
      expect(brief).toContain(
        '- U2-openapi-contract (role implement, runs in parallel with this unit): owns schema/openapi.yaml.',
      );
      expect(brief).toContain(
        `- U3-migration-0004 (role implement, runs in parallel with this unit): owns ${PIECES.U3.ownedPaths.join(', ')}.`,
      );
      expect(brief).toContain(
        '- U4-integrate-contract (role integrate, runs after this unit): merges every unit and checks the whole change.',
      );
      expect(brief).toContain(SIBLINGS_RULE);
      expect(brief).not.toContain('- U1-go-model-stores');
    }
    task.close();
  });

  it('the integration unit gets no ownership brief at all', async () => {
    const { task, split, hooks } = await stand();
    expect((await hooks.onUnitStart!(ctx(split.units.U4, 'work'))).sections).toEqual([]);
    expect((await hooks.preStep!(ctx(split.units.U4, 'review'))).sections).toEqual([]);
    task.close();
  });
});

/**
 * Настоящий эталон этапа 13 ts-l-03 (12.11): разведка единицы большого деления не собрала бриф —
 * «ownership (policy/ownership) fills the platform bin to 1111 bytes > 1000», единица и задача
 * `failed` на первом ходе. Раздел владения с соседями растёт с размером деления, а делил корзину
 * платформы с настройкой копии и профилем. Здесь — деление на 8 единиц по 12 путей, настоящий
 * журнал, настоящий крючок и настоящая сборка брифа рядом с частями платформы.
 */
describe('ownership brief of a large split fits its bin (ts-l-03 baseline)', () => {
  const UNITS = 8;
  const pathsOf = (u: number): string[] =>
    Array.from({ length: 12 }, (_, i) => `packages/feature-${u}/src/module-${i}/handler.ts`);

  async function bigSplit() {
    const { task } = await openFresh();
    const splitId = newId();
    const ids = Array.from({ length: UNITS }, () => newId());
    ids.forEach((unitId, u) =>
      task.append({
        kind: 'unit.created',
        actor: 'core',
        unitId,
        data: {
          unitId,
          name: `U${u + 1}-feature-${u}`,
          repoKey: 'r1',
          branch: `agentdeck/u${u + 1}`,
          ownedPaths: pathsOf(u),
          after: [],
          contract: false,
          splitId,
          role: 'implement',
        },
      }),
    );
    const deps = { registry: { live: () => task } } as unknown as ConductorWiringDeps;
    return { task, ids, hooks: splitHooksWith(deps, {} as SplitEnv) };
  }

  it('every step kind builds its brief beside the platform parts; every sibling is named, cut paths are counted', async () => {
    const { task, ids, hooks } = await bigSplit();
    const platform = [
      { id: 'copy-setup' as const, text: 'c'.repeat(400), from: 'copy/setup' },
      { id: 'profile' as const, text: 'p'.repeat(300), from: 'profile' },
    ];
    for (const kind of ['research', 'work', 'review', 'fix']) {
      const sections = (await hooks.preStep!(ctx(ids[0]!, kind))).sections;
      const brief = buildBrief([...sections, ...platform], kind);
      const own = brief.placed.find((p) => p.id === 'ownership');
      expect({ kind, fits: (own?.bytes ?? 0) <= BIN_BUDGET.ownership }).toEqual({
        kind,
        fits: true,
      });
      expect(brief.text).toContain(`Owned paths of this unit: ${pathsOf(0).join(', ')}.`);
      for (let u = 1; u < UNITS; u++) expect(brief.text).toContain(`- U${u + 1}-feature-${u} (`);
      expect(brief.text).toMatch(/\(\+\d+ more\)|not listed for room/);
      expect(brief.text).toContain('Lists of other units are cut for room');
      expect(brief.text).toContain(SIBLINGS_RULE);
    }
    task.close();
  });
});
