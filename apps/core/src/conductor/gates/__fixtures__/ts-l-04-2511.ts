import type { LiveTask } from '../../../journal/resume.ts';
import { seedPlanSplit, type PlanSplit } from './plan-split.ts';

/**
 * Деление настоящего прогона этапа 13 ts-l-04 от 25.11 (журнал 08-03-49): три куска-реализации
 * (core, api, cli) и кусок `gate` роли `integrate` с рабочей единицей роли `implement` и путями по
 * всем пакетам, плюс настоящая единица интеграции. Куски core/api/cli держали общие с `gate`
 * требования, но «берёт идущий позже» отдало все общие строки одной `gate` — исполнители судили
 * 0 требований, а `gate` шла за договором плана против R1/R13 (запрос называл `{ from?, to? }` и
 * четыре поля выписки, план — позиционные `from, to` и шесть полей).
 */

export const R1_TEXT =
  'core-lib exports statementOf(ledger, accountId, { from?, to? }) returning exactly { accountId, opening, lines, closing }.';
export const R13_TEXT =
  'CLI: `statement --account <id> --json` prints the same structure as statementOf: { accountId, opening, lines, closing }.';

const TEXTS: readonly string[] = [
  R1_TEXT,
  'core-lib: statementOf for an unknown accountId throws LedgerError with code unknown-account.',
  'core-lib: lines are ordered by date, then by entry id.',
  'core-lib: opening is the balance before from, closing is the balance after the last line.',
  'core-lib: omitted from and to mean the whole history.',
  'core-lib: from later than to throws LedgerError with code invalid-range.',
  'core-lib: the result carries no other keys.',
  'core-lib: the input ledger is not mutated.',
  'core-lib: statementOf is exported from the package index.',
  'API: GET /accounts/:id/statement?from=&to= answers 200 with the statement body.',
  'API: an unknown account answers 404.',
  'CLI: command `statement --account <id> [--from d] [--to d]` prints the statement.',
  R13_TEXT,
  'CLI: an unknown account exits with code 1.',
  'core-lib: a ledger with no lines for the account gives lines [] and opening equal to closing.',
];

export const STATEMENT = 'packages/core-lib/src/statement.ts';
export const CORE_PATHS = [
  STATEMENT,
  'packages/core-lib/src/index.ts',
  'packages/core-lib/test/statement.test.ts',
];
export const API_PATHS = [
  'packages/api/src/handlers/statement.ts',
  'packages/api/test/statement.test.ts',
];
export const CLI_PATHS = [
  'packages/cli/src/commands/statement.ts',
  'packages/cli/test/statement.test.ts',
];

export type UnitKey = 'core' | 'api' | 'cli' | 'gate' | 'integration';
export interface TsL04Run extends PlanSplit {
  units: Record<UnitKey, string>;
}

const range = (from: number, to: number): number[] =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

export function seedTsL04Run(task: LiveTask): TsL04Run {
  const split = seedPlanSplit(task, {
    requests: TEXTS,
    pieces: [
      {
        key: 'core',
        name: 'core-statement',
        ownedPaths: CORE_PATHS,
        acRefs: [...range(1, 9), 15],
        after: [],
      },
      {
        key: 'api',
        name: 'api-statement',
        ownedPaths: API_PATHS,
        acRefs: [10, 11],
        after: ['core'],
      },
      {
        key: 'cli',
        name: 'cli-statement',
        ownedPaths: CLI_PATHS,
        acRefs: range(12, 14),
        after: ['core'],
      },
      {
        key: 'gate',
        name: 'gate',
        ownedPaths: ['packages/**', 'README.md'],
        pieceRole: 'integrate',
        unitRole: 'implement',
        acRefs: range(1, 15),
        after: ['core', 'api', 'cli'],
      },
    ],
    integration: { name: 'integration' },
  });
  return split as TsL04Run;
}
