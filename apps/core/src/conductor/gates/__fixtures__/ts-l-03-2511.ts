import type { LiveTask } from '../../../journal/resume.ts';
import { seedPlanSplit, type PlanSplit } from './plan-split.ts';
import { TEXTS } from './ts-l-03-split.ts';

/**
 * Деление настоящего прогона этапа 13 ts-l-03 от 25.11 (журнал 08-03-47): четыре рабочие единицы
 * и интеграция. U1 = R1–R4 + R12 (core-lib), U2 = R5–R8 + R12 (api), U3 = R9–R11 + R12 (cli), U4 =
 * R12 (README) — U2 и U3 после U1, U4 после U2 и U3. Пути U4 перекрывают U1–U3: его работа
 * переименовала код `account-not-empty` в `non-zero-balance` «по договору плана» (seq 2338), а
 * ревью U1 уже подтвердило R1–R4 по `errors.ts` — U4 судил только R12, и задача кончилась `done`.
 */

export const U1_ERRORS = 'packages/core-lib/src/errors.ts';
export const U2_HANDLER = 'packages/api/src/handlers/accounts.ts';

export const NAMES = { u1: 'u1-core', u2: 'u2-api', u3: 'u3-cli', u4: 'u4-docs' } as const;
export type UnitKey = keyof typeof NAMES | 'integration';

export interface TsL03Run extends PlanSplit {
  units: Record<UnitKey, string>;
}

export function seedTsL03Run(task: LiveTask): TsL03Run {
  const split = seedPlanSplit(task, {
    requests: TEXTS.slice(0, 11),
    added: [TEXTS[11]!],
    pieces: [
      {
        key: 'u1',
        name: NAMES.u1,
        ownedPaths: [
          U1_ERRORS,
          'packages/core-lib/src/ledger.ts',
          'packages/core-lib/test/archive.test.ts',
        ],
        acRefs: [1, 2, 3, 4, 'added:0'],
        after: [],
      },
      {
        key: 'u2',
        name: NAMES.u2,
        ownedPaths: ['packages/api/src/store.ts', U2_HANDLER, 'packages/api/test/archive.test.ts'],
        acRefs: [5, 6, 7, 8, 'added:0'],
        after: ['u1'],
      },
      {
        key: 'u3',
        name: NAMES.u3,
        ownedPaths: ['packages/cli/src/args.ts', 'packages/cli/src/commands/archive.ts'],
        acRefs: [9, 10, 11, 'added:0'],
        after: ['u1'],
      },
      {
        key: 'u4',
        name: NAMES.u4,
        ownedPaths: [
          'packages/core-lib/src/**',
          'packages/api/src/**',
          'packages/cli/src/**',
          'README.md',
        ],
        acRefs: ['added:0'],
        after: ['u2', 'u3'],
      },
    ],
    integration: { name: 'integration' },
  });
  return split as TsL03Run;
}
