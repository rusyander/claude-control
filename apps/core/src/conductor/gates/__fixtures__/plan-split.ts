import { FIRST_ROUND } from '../../../journal/__fixtures__/journal-harness.ts';
import type { LiveTask } from '../../../journal/resume.ts';
import { newId } from '../../../lib/ids/uuidv7.ts';
import { INTEGRATION_ROLE } from '../integrated.ts';

/**
 * Деление плана строками журнала, как их пишет ядро (общий сборщик двух настоящих прогонов
 * 25.11: ts-l-03 и ts-l-04): требования запроса до деления, добавленные сверкой шага плана
 * (`added:<n>`), единица оценки с шагом плана (куски с `acRefs` и ролью куска), `split.proposed`,
 * единицы деления с `after` и путями. Куски и единицы называет вызывающий.
 */

export interface PieceSpec {
  /** Ключ в результате (`units[key]`). */
  key: string;
  name: string;
  ownedPaths: string[];
  /** Роль КУСКА в плане (`units[].role`); роль единицы — `unitRole`. */
  pieceRole?: string;
  unitRole?: string;
  /** Номера требований (1…) и `added:<n>` — как в `acRefs` плана. */
  acRefs: (number | `added:${number}`)[];
  /** Ключи кусков, после которых идёт единица. */
  after: string[];
}

export interface PlanSplitSpec {
  /** Тексты требований запроса: номера 1…n. */
  requests: readonly string[];
  /** Тексты, добавленные сверкой шага плана: `added:0` — номер n+1. */
  added?: readonly string[];
  pieces: readonly PieceSpec[];
  /** Единица интеграции после всех кусков (без куска плана) — как у настоящего прогона. */
  integration?: { name: string };
}

export interface PlanSplit {
  splitId: string;
  planStepId: string;
  units: Record<string, string>;
  /** Идентификатор требования по порядковому номеру. */
  req: Record<number, string>;
}

export function seedPlanSplit(task: LiveTask, spec: PlanSplitSpec): PlanSplit {
  const req: Record<number, string> = {};
  spec.requests.forEach((text, i) => {
    req[i + 1] = newId();
    task.append({
      kind: 'requirement.extracted',
      actor: 'core',
      data: { requirementId: req[i + 1]!, ordinal: i + 1, text, source: 'request', stepId: null },
    });
  });
  const zero = newId();
  task.append({
    kind: 'unit.created',
    actor: 'core',
    unitId: zero,
    data: {
      unitId: zero,
      name: 'estimate',
      repoKey: 'r1',
      branch: 'agentdeck/estimate',
      ownedPaths: ['**'],
      after: [],
      contract: false,
      splitId: null,
    },
  });
  const planStepId = newId();
  task.append({
    kind: 'step.started',
    actor: 'core',
    unitId: zero,
    stepId: planStepId,
    data: { stepId: planStepId, unitId: zero, stepKind: 'plan', budgetMs: 600_000, ...FIRST_ROUND },
  });
  task.append({
    kind: 'step.transition',
    actor: 'core',
    stepId: planStepId,
    data: { stepId: planStepId, event: 'start', from: 'queued', to: 'running' },
  });
  const addedIds = (spec.added ?? []).map(() => newId());
  addedIds.forEach((id, i) => {
    req[spec.requests.length + 1 + i] = id;
  });
  const refOf = (n: number | `added:${number}`): string => (typeof n === 'number' ? req[n]! : n);
  const pieces = [
    ...spec.pieces.map((p) => ({
      name: p.name,
      ownedPaths: p.ownedPaths,
      role: (p.pieceRole ?? 'implement') as never,
      acRefs: p.acRefs.map(refOf),
    })),
    ...(spec.integration
      ? [
          {
            name: spec.integration.name,
            ownedPaths: ['contract.test.ts'],
            role: INTEGRATION_ROLE as never,
            acRefs: [] as string[],
          },
        ]
      : []),
  ];
  task.append({
    kind: 'step.claimed',
    actor: 'core',
    stepId: planStepId,
    data: {
      stepId: planStepId,
      sessionId: newId(),
      claim: {
        stepId: planStepId,
        outcome: 'done',
        requirements: [],
        summary: 'plan',
        units: pieces,
      },
    },
  });
  (spec.added ?? []).forEach((text, i) =>
    task.append({
      kind: 'requirement.extracted',
      actor: 'core',
      stepId: planStepId,
      data: {
        requirementId: addedIds[i]!,
        ordinal: spec.requests.length + 1 + i,
        text,
        source: 'review',
        stepId: planStepId,
      },
    }),
  );
  task.append({
    kind: 'requirement.reviewed',
    actor: 'core',
    data: { stepId: planStepId, complete: true, added: addedIds },
  });
  task.append({
    kind: 'unit.transition',
    actor: 'core',
    unitId: zero,
    data: { unitId: zero, event: 'close', from: 'planned', to: 'closed' },
  });
  const splitId = newId();
  const proposed = task.append({
    kind: 'split.proposed',
    actor: 'core',
    data: {
      splitId,
      stepId: planStepId,
      by: 'plan',
      units: [
        ...spec.pieces.map((p) => ({
          name: p.name,
          repoKey: 'r1',
          ownedPaths: p.ownedPaths,
          deps: p.after.map((k) => spec.pieces.find((q) => q.key === k)!.name),
          contract: false,
          estimate: { minutes: null, tokens: null },
        })),
        ...(spec.integration
          ? [
              {
                name: spec.integration.name,
                repoKey: 'r1',
                ownedPaths: ['contract.test.ts'],
                deps: spec.pieces.map((p) => p.name),
                contract: false,
                estimate: { minutes: null, tokens: null },
              },
            ]
          : []),
      ],
    },
  });
  task.append({
    kind: 'split.decided',
    actor: 'core',
    data: { splitId, outcome: 'accepted', by: 'core', decisionSeq: proposed.seq },
  });
  const units: Record<string, string> = {};
  for (const p of spec.pieces) units[p.key] = newId();
  if (spec.integration) units.integration = newId();
  const create = (
    key: string,
    name: string,
    ownedPaths: string[],
    after: string[],
    role: string,
  ): void => {
    task.append({
      kind: 'unit.created',
      actor: 'core',
      unitId: units[key]!,
      data: {
        unitId: units[key]!,
        name,
        repoKey: 'r1',
        branch: `agentdeck/${units[key]!.slice(-8)}`,
        ownedPaths,
        after,
        contract: false,
        splitId,
        role,
      } as never,
    });
  };
  for (const p of spec.pieces)
    create(
      p.key,
      p.name,
      p.ownedPaths,
      p.after.map((k) => units[k]!),
      p.unitRole ?? 'implement',
    );
  if (spec.integration)
    create(
      'integration',
      spec.integration.name,
      [],
      spec.pieces.map((p) => units[p.key]!),
      INTEGRATION_ROLE,
    );
  return { splitId, planStepId, units, req };
}
