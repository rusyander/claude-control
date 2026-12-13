import { FIRST_ROUND } from '../../../journal/__fixtures__/journal-harness.ts';
import type { LiveTask } from '../../../journal/resume.ts';
import { newId } from '../../../lib/ids/uuidv7.ts';
import { INTEGRATION_ROLE } from '../integrated.ts';

/**
 * Деление настоящего прогона этапа 13 ts-l-03 (24.11) строками журнала, как их пишет ядро:
 * 11 требований запроса до деления, двенадцатое добавила сверка шага плана (`added:0`), единица
 * оценки с шагом плана (куски с `acRefs`), `split.proposed`, пять единиц с `after` и путями из
 * журнала прогона. R2 и R4 отданы куску core-archive и куску docs-gate; docs-gate идёт после
 * core-archive (через api и cli), поэтому до сих пор R2/R4/R8 держала одна docs-gate, и её
 * подтверждённое ревью n/a закрыло их для всех — `archiveAccount` остался без проверки остатка.
 */

export const TEXTS: readonly string[] = [
  'core-lib exports archiveAccount(ledger, accountId) that returns a NEW ledger in which the account has archived: true; the input ledger is not mutated (immutability as postTransfer).',
  "core-lib: archiveAccount on an account with a non-zero balance throws LedgerError with code 'account-not-empty' (new code added to LedgerErrorCode).",
  "core-lib: archiveAccount on an unknown accountId throws LedgerError with code 'unknown-account'.",
  'core-lib: archiving an already archived account changes nothing (idempotent, no error, ledger contents unchanged).',
  'API: new route POST /accounts/:id/archive archives the account in the store and answers 200 with the account in the body.',
  'API: POST /accounts/:id/archive for an unknown id answers 404.',
  'API: POST /accounts/:id/archive for an account with a non-zero balance answers 409 and the account stays unarchived.',
  'CLI: new command `archive --account <id>` archives the account and saves the ledger file.',
  'CLI: on refusal (non-zero balance, unknown account) the archive command exits with code 1 and leaves the ledger file untouched.',
  'API: repeated POST /accounts/:id/archive on an already archived account answers 200 with the account (idempotence surfaced through the API, follows from core-lib rule).',
  'CLI: repeated archive of an already archived account succeeds (exit 0) without changing the ledger contents.',
  'CLI: the help usage line (help.usage) lists the new archive command in both EN and RU catalogs, and every new CLI message (archive done / already archived / refused) exists in EN and RU together (CONTRIBUTING.md:6-7).',
];

/** Слова, которыми docs-gate в журнале прогона закрыла R2, R4 и R8 (сокращено до сути причины). */
export const DOCS_GATE_REASON: Record<2 | 4 | 8, string> = {
  2: 'Owned by unit core-archive (packages/core-lib/src/errors.ts, ledger.ts); this unit owns only README.md and docs/architecture.md. Note: current tree does NOT meet it — archiveAccount (ledger.ts:71-77) never checks the balance and LedgerErrorCode (errors.ts:1-6) has no account-not-empty.',
  4: 'Owned by unit core-archive (packages/core-lib/src/ledger.ts); this unit only documents the rule. Current archiveAccount on an archived account returns a ledger with identical accounts content and shared entries, no error.',
  8: 'Owned by unit cli-archive (packages/cli/src/commands/archive.ts, index.ts); this unit only adds `archive` to the README command list, which matches args.ts COMMANDS and help.usage.',
};

const NAMES = {
  core: 'core-archive',
  api: 'api-archive',
  cli: 'cli-archive',
  docs: 'docs-gate',
  integration: 'integration',
} as const;
export type UnitKey = keyof typeof NAMES;

const PATHS: Record<Exclude<UnitKey, 'integration'>, string[]> = {
  core: [
    'packages/core-lib/src/errors.ts',
    'packages/core-lib/src/ledger.ts',
    'packages/core-lib/src/index.ts',
    'packages/core-lib/test/archive.test.ts',
  ],
  api: [
    'packages/api/src/store.ts',
    'packages/api/src/handlers/accounts.ts',
    'packages/api/test/archive.test.ts',
  ],
  cli: [
    'packages/cli/src/args.ts',
    'packages/cli/src/index.ts',
    'packages/cli/src/messages.ts',
    'packages/cli/src/commands/archive.ts',
    'packages/cli/test/archive.test.ts',
  ],
  docs: ['README.md', 'docs/architecture.md'],
};

/** Куски плана по порядковым номерам требований (`added:0` — R12, добавленное сверкой шага плана). */
const PIECE_ORDINALS: Record<Exclude<UnitKey, 'integration'>, readonly (number | 'added:0')[]> = {
  core: [1, 2, 3, 4],
  api: [5, 6, 7, 10],
  cli: [8, 9, 11, 'added:0'],
  docs: [2, 4, 8],
};

export interface TsL03Opts {
  /** Номера требований, отданные куску интеграции (его единица идёт после всех). */
  integrationPiece?: number[];
  /** R12 отдан и api-archive: два куска без порядка между собой (параллельные держатели). */
  sharedR12?: boolean;
}

export interface TsL03Split {
  splitId: string;
  planStepId: string;
  units: Record<UnitKey, string>;
  /** Идентификатор требования по порядковому номеру (1–12). */
  req: Record<number, string>;
  names: Record<UnitKey, string>;
}

/** Шаг единицы в журнале (запущен): `stepKind` — вид шага сценария (work, review…), `stepDefId` — его id в сценарии. */
export function seedStep(
  task: LiveTask,
  unitId: string,
  stepKind: string,
  stepDefId: string = stepKind,
): string {
  const stepId = newId();
  task.append({
    kind: 'step.started',
    actor: 'core',
    unitId,
    stepId,
    data: { stepId, unitId, stepKind, budgetMs: 600_000, ...FIRST_ROUND, stepDefId },
  });
  task.append({
    kind: 'step.transition',
    actor: 'core',
    stepId,
    data: { stepId, event: 'start', from: 'queued', to: 'running' },
  });
  return stepId;
}

/**
 * Строка решения класса `requirements` шага единицы — такой, как её пишет крючок требований
 * (`journalJudgement`): вывод судьи по каждому требованию зоны. `n/a` с подтверждением ревью в
 * выводе — отпуск требования (P216).
 */
export function seedRequirementsDecision(
  task: LiveTask,
  stepId: string,
  rows: { id: string; ordinal: number; verdict: string; reason?: string }[],
): number {
  return task.append({
    kind: 'decision',
    actor: 'core',
    stepId,
    data: {
      decisionId: newId(),
      class: 'requirements',
      inputs: [],
      facts: [],
      numbers: { requirements: rows.length, changed: 0 },
      reasons: [],
      output: {
        requirements: rows.map((r) => ({
          id: r.id,
          ordinal: r.ordinal,
          verdict: r.verdict,
          evidence: [`review:${stepId}`],
          reason: `n/a (${r.reason ?? 'not this unit work'}) confirmed by review ${stepId}`,
        })),
      },
    } as never,
  }).seq;
}

export function seedTsL03Split(task: LiveTask, opts: TsL03Opts = {}): TsL03Split {
  const req: Record<number, string> = {};
  TEXTS.slice(0, 11).forEach((text, i) => {
    req[i + 1] = newId();
    task.append({
      kind: 'requirement.extracted',
      actor: 'core',
      data: {
        requirementId: req[i + 1]!,
        ordinal: i + 1,
        text,
        source: 'request',
        stepId: null,
      },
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
  req[12] = newId();
  const refOf = (n: number | 'added:0') => (n === 'added:0' ? 'added:0' : req[n]!);
  const work = ['core', 'api', 'cli', 'docs'] as const;
  const acRefs = (k: (typeof work)[number]): string[] => [
    ...PIECE_ORDINALS[k].map(refOf),
    ...(k === 'api' && opts.sharedR12 ? ['added:0'] : []),
  ];
  const pieces = [
    ...work.map((k) => ({
      name: NAMES[k],
      ownedPaths: [...PATHS[k]],
      role: 'implement' as const,
      acRefs: acRefs(k),
    })),
    ...(opts.integrationPiece
      ? [
          {
            name: NAMES.integration,
            ownedPaths: ['contract.test.ts'],
            role: INTEGRATION_ROLE as typeof INTEGRATION_ROLE,
            acRefs: opts.integrationPiece.map((n) => req[n]!),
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
  // R12 — дополнение сверки шага плана: добавлено после заявления, как в журнале прогона.
  task.append({
    kind: 'requirement.extracted',
    actor: 'core',
    stepId: planStepId,
    data: {
      requirementId: req[12]!,
      ordinal: 12,
      text: TEXTS[11]!,
      source: 'review',
      stepId: planStepId,
    },
  });
  task.append({
    kind: 'requirement.reviewed',
    actor: 'core',
    data: { stepId: planStepId, complete: true, added: [req[12]!] },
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
      units: pieces.map((p) => ({
        name: p.name,
        repoKey: 'r1',
        ownedPaths: p.ownedPaths,
        deps:
          p.name === NAMES.docs
            ? [NAMES.api, NAMES.cli]
            : p.name === NAMES.integration
              ? work.map((k) => NAMES[k])
              : p.name === NAMES.core
                ? []
                : [NAMES.core],
        contract: p.name === NAMES.core,
        estimate: { minutes: null, tokens: null },
      })),
    },
  });
  task.append({
    kind: 'split.decided',
    actor: 'core',
    data: { splitId, outcome: 'accepted', by: 'core', decisionSeq: proposed.seq },
  });
  const units = {
    core: newId(),
    api: newId(),
    cli: newId(),
    docs: newId(),
    integration: newId(),
  } satisfies Record<UnitKey, string>;
  const after: Record<UnitKey, string[]> = {
    core: [],
    api: [units.core],
    cli: [units.core],
    docs: [units.api, units.cli],
    integration: [units.core, units.api, units.cli, units.docs],
  };
  for (const k of Object.keys(NAMES) as UnitKey[])
    task.append({
      kind: 'unit.created',
      actor: 'core',
      unitId: units[k],
      data: {
        unitId: units[k],
        name: NAMES[k],
        repoKey: 'r1',
        branch: `agentdeck/${units[k].slice(-8)}`,
        ownedPaths: k === 'integration' ? [] : [...PATHS[k]],
        after: after[k],
        contract: k === 'core',
        splitId,
        role: k === 'integration' ? INTEGRATION_ROLE : 'implement',
      },
    });
  return { splitId, planStepId, units, req, names: { ...NAMES } };
}
