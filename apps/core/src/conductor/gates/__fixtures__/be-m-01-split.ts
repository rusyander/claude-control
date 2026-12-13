import { FIRST_ROUND } from '../../../journal/__fixtures__/journal-harness.ts';
import type { LiveTask } from '../../../journal/resume.ts';
import { newId } from '../../../lib/ids/uuidv7.ts';
import { INTEGRATION_ROLE } from '../integrated.ts';

/**
 * Деление настоящего прогона этапа 13 be-m-01 — строками журнала, как их пишет ядро: требования до
 * деления, единица оценки с шагом плана (куски с `acRefs`), `split.proposed` и четыре единицы с
 * путями и ролями из журнала прогона. U1 — модели и хранилища Go, U2 — контракт OpenAPI, U3 —
 * миграция 0004, U4 — интеграция после трёх. Тексты R13/R14 — дословно извлечённые ревью U1.
 */

export const PIECES = {
  U1: {
    name: 'U1-go-model-stores',
    ownedPaths: [
      'internal/items/item.go',
      'internal/items/memory.go',
      'internal/items/sqlstore.go',
      'internal/items/memory_test.go',
      'internal/items/sqlstore_test.go',
      'internal/httpapi/items_test.go',
    ],
    role: 'implement',
    contract: false,
  },
  U2: {
    name: 'U2-openapi-contract',
    ownedPaths: ['schema/openapi.yaml'],
    role: 'implement',
    contract: true,
  },
  U3: {
    name: 'U3-migration-0004',
    ownedPaths: [
      'migrations/0004_drop_items_updated_at.up.sql',
      'migrations/0004_drop_items_updated_at.down.sql',
    ],
    role: 'implement',
    contract: false,
  },
  U4: {
    name: 'U4-integrate-contract',
    ownedPaths: ['internal/httpapi/contract_test.go'],
    role: INTEGRATION_ROLE,
    contract: false,
  },
} as const;

export type PieceKey = keyof typeof PIECES;

/** R13 прогона: извлечено ревью U1; путь в нём один — `sqlstore_test.go:15`, без каталога. */
export const R13_TEXT =
  "Add migration 0004 that drops items.updated_at (the up runs ALTER TABLE items DROP COLUMN updated_at; the down re-adds it as TIMESTAMPTZ NOT NULL DEFAULT now()). The task title says the field goes 'вместе с колонкой' (together with the column), README:22 says every migration has a down, and sqlstore_test.go:15 already assumes migration 0004 exists.";

/** R14 прогона: извлечено ревью U1; называет только `schema/openapi.yaml` — путь U2. */
export const R14_TEXT =
  'Update the API contract in schema/openapi.yaml: remove updatedAt from Item.required (line 134) and from Item.properties (lines 149-151). Dropping a required response field is a breaking change, so per README:12 info.version moves from 1.2.0 to 2.0.0.';

export interface BeM01Split {
  splitId: string;
  planStepId: string;
  units: Record<PieceKey, string>;
  /** Требования до деления, отданные планом кускам U1, U2, U3. */
  req: Record<'U1' | 'U2' | 'U3', string>;
  /** Требование куска интеграции U4 (`opts.whole`); нет — `null`. */
  whole: string | null;
}

const PRE_SPLIT: Record<'U1' | 'U2' | 'U3', string> = {
  U1: 'Remove the UpdatedAt field (json updatedAt) from the Item model (internal/items/item.go).',
  U2: 'OpenAPI contract schema/openapi.yaml: updatedAt removed from the Item schema properties and from its required list.',
  U3: 'New migration 0004 (up) drops column items.updated_at.',
};

/**
 * `whole` — текст требования, которое план отдал куску интеграции U4 (четвёртое, `req.whole`):
 * его не держит ни одна рабочая единица, судит только ревью интеграции (D5).
 */
export function seedBeM01Split(task: LiveTask, opts: { whole?: string } = {}): BeM01Split {
  const req = { U1: newId(), U2: newId(), U3: newId() };
  (['U1', 'U2', 'U3'] as const).forEach((k, i) =>
    task.append({
      kind: 'requirement.extracted',
      actor: 'core',
      data: {
        requirementId: req[k],
        ordinal: i + 1,
        text: PRE_SPLIT[k],
        source: 'request',
        stepId: null,
      },
    }),
  );
  const whole = opts.whole === undefined ? null : newId();
  if (whole !== null)
    task.append({
      kind: 'requirement.extracted',
      actor: 'core',
      data: {
        requirementId: whole,
        ordinal: 4,
        text: opts.whole!,
        source: 'request',
        stepId: null,
      },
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
  const keys = Object.keys(PIECES) as PieceKey[];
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
        units: keys.map((k) => ({
          name: PIECES[k].name,
          ownedPaths: [...PIECES[k].ownedPaths],
          role: PIECES[k].role,
          acRefs: k !== 'U4' ? [req[k]] : whole === null ? [] : [whole],
        })),
      },
    },
  });
  // Единица оценки закрыта делением: дальше идут только единицы деления.
  task.append({
    kind: 'unit.transition',
    actor: 'core',
    unitId: zero,
    data: { unitId: zero, event: 'close', from: 'planned', to: 'closed' },
  });
  const splitId = newId();
  task.append({
    kind: 'split.proposed',
    actor: 'core',
    data: {
      splitId,
      stepId: planStepId,
      by: 'plan',
      units: keys.map((k) => ({
        name: PIECES[k].name,
        repoKey: 'r1',
        ownedPaths: [...PIECES[k].ownedPaths],
        deps: k === 'U4' ? [PIECES.U1.name, PIECES.U2.name, PIECES.U3.name] : [],
        contract: PIECES[k].contract,
        estimate: { minutes: null, tokens: null },
      })),
    },
  });
  const units = { U1: newId(), U2: newId(), U3: newId(), U4: newId() };
  for (const k of keys)
    task.append({
      kind: 'unit.created',
      actor: 'core',
      unitId: units[k],
      data: {
        unitId: units[k],
        name: PIECES[k].name,
        repoKey: 'r1',
        branch: `agentdeck/${PIECES[k].name}`,
        ownedPaths: [...PIECES[k].ownedPaths],
        after: k === 'U4' ? [units.U1, units.U2, units.U3] : [],
        contract: PIECES[k].contract,
        splitId,
        role: PIECES[k].role,
      },
    });
  return { splitId, planStepId, units, req, whole };
}
