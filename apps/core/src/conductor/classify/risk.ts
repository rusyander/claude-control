import type { LeadRole } from '@agentdeck/contracts/core/lead';
import {
  RISK_TIERS,
  type RiskDecision,
  type RiskTier,
  type WorkKind,
} from '@agentdeck/contracts/core/risk';
import { matchesAny, toSlashes } from '../../lib/glob/glob.ts';
import { TEXT_RISK_RULES } from '../../lib/task-text/risk-words.ts';
import { RISK_PATHS, riskPathsOf } from './risk-paths.ts';

/**
 * Риск куска перед выбором модели (план эталона §3.0 Q3, N4) — чистая функция записанных фактов:
 * свои пути куска и его файлы спецификации, признаки риска класса задачи (`classSignals.risk`),
 * покрытие проверкой, классы проверок над куском, флаг контракта, слова текста задачи (готовые
 * имена правил — прозу судья не читает, P32) и роль куска.
 * Результат читает `decideTier` как `input.risk` (ступень риска и пол модели).
 *
 * Своих путей нет — R2 за незнание (`unknown`). Подсказка модели только поднимает ступень; ниже
 * расчёта — отказ (`refusedLower`), понижает только расчёт. Признаки задачи (пути риска в карте
 * разведки, слова текста) поднимают каждый её кусок: кусок идёт в ту же ветку и тот же MR.
 */

export interface RiskInput {
  /** Свои пути куска (`unit.created.ownedPaths`); `null` или пусто — неизвестны. */
  ownedPaths: readonly string[] | null;
  /** Файлы спецификации куска (план называет их до правки); нет — пусто. */
  files: readonly string[];
  /** Роль куска по плану; нет — `null` (код без уточнения). */
  role: LeadRole | null;
  /** Кусок — контракт между кусками (`unit.created.contract`). */
  contract: boolean;
  /** Признаки риска класса задачи (`classSignals.risk`: `path:<rule>`, `check:<class>:<id>`). */
  signalRisk: readonly string[];
  /** Покрытие тронутого проверкой (`classSignals.checkCovered`); `null` — не прочитано. */
  checkCovered: boolean | null;
  /** Классы проверок реестра над своими путями куска (`migration`, `contract`, …). */
  checkClasses: readonly string[];
  /**
   * Имена правил слов текста задачи (`textRiskOf` в `lib/task-text`, P32: прозу судья не читает);
   * `null` — текст не прочитан.
   */
  textRisk: readonly string[] | null;
  /** Ступень, предложенная моделью плана; нет — `null`. */
  hint: RiskTier | null;
}

const rank = (t: RiskTier): number => RISK_TIERS.indexOf(t);

/** Виды текста по путям (маски `.gitignore`); каталог проверяется пробным потомком. */
const KIND_GLOBS: readonly { kind: WorkKind; globs: readonly string[] }[] = [
  { kind: 'fixtures', globs: ['**/__fixtures__/**', '**/fixtures/**', '**/testdata/**'] },
  {
    kind: 'translation',
    globs: ['**/i18n/**', '**/locales/**', '**/locale/**', '**/lang/**', '**/*.po', '**/*.pot'],
  },
  { kind: 'docs', globs: ['**/*.md', '**/*.mdx', '**/*.rst', '**/*.txt', 'docs/**'] },
  {
    kind: 'tests',
    globs: [
      '**/*.test.*',
      '**/*.spec.*',
      '**/__tests__/**',
      '**/*_test.go',
      '**/test_*.py',
      '**/*_test.py',
      '**/test/**',
      '**/tests/**',
    ],
  },
  {
    kind: 'config',
    globs: ['**/*.json', '**/*.yaml', '**/*.yml', '**/*.toml', '**/*.ini', '.github/**'],
  },
];
const TEXT_KINDS: ReadonlySet<WorkKind> = new Set(['docs', 'translation', 'fixtures']);
/** Своё — весь репозиторий: пути риска внутри не исключить. */
const WHOLE_REPO: ReadonlySet<string> = new Set(['.', '*', '**', '**/*']);

/** Путь и пробный потомок: свой путь-каталог (`db/migrations`) покрывает всё под собой. */
const probesOf = (path: string): string[] => {
  let p = toSlashes(path);
  while (p.endsWith('/')) p = p.slice(0, -1);
  return [p, `${p}/_`];
};

function pathKindOf(path: string): WorkKind | 'code' {
  const probes = probesOf(path);
  for (const k of KIND_GLOBS) if (probes.some((p) => matchesAny(p, k.globs))) return k.kind;
  return 'code';
}

function workKindOf(role: LeadRole | null, paths: readonly string[]): WorkKind {
  if (role === 'plan' || role === 'review') return role;
  const code: WorkKind = role === 'mechanical' ? 'code-mechanical' : 'code-logic';
  if (paths.length === 0 || paths.some((p) => WHOLE_REPO.has(toSlashes(p)))) return code;
  const kinds = new Set(paths.map(pathKindOf));
  if (kinds.has('code')) return code;
  if ([...kinds].every((k) => TEXT_KINDS.has(k as WorkKind)))
    return (['docs', 'translation', 'fixtures'] as const).find((k) => kinds.has(k)) ?? 'docs';
  if (kinds.size === 1) return [...kinds][0] as WorkKind;
  // Тесты вместе с настройкой или текстом: проверку ведут как код.
  return code;
}

function baseOf(input: RiskInput, unknown: boolean, kind: WorkKind, reasons: string[]): RiskTier {
  if (unknown) {
    reasons.push('unknown: the unit names no owned paths — R2 (ceiling)');
    return 'R2';
  }
  if (TEXT_KINDS.has(kind)) {
    reasons.push(`text only (${kind}): R0`);
    return 'R0';
  }
  if (input.checkCovered === true) {
    reasons.push(`${kind} inside its owned paths under a check: R1`);
    return 'R1';
  }
  const why = input.checkCovered === null ? 'coverage unread' : 'not covered';
  reasons.push(`${kind} with no check proven (${why}): R2`);
  return 'R2';
}

/** Ступень признака класса: путь — по описи путей риска, проверка миграции — R3, иная — R2. */
function signalTierOf(signal: string): RiskTier {
  if (signal.startsWith('path:')) {
    const rule = RISK_PATHS.find((r) => r.name === signal.slice('path:'.length));
    return rule?.tier ?? 'R2';
  }
  if (signal.startsWith('check:migration:')) return 'R3';
  return 'R2';
}

export function decideRisk(input: RiskInput): RiskDecision {
  // Пустая строка пути не разбирается ни во что: такой кусок — без своих путей (неизвестен).
  const owned = (input.ownedPaths ?? []).map(toSlashes).filter((p) => p.trim() !== '');
  const unknown = owned.length === 0;
  const paths = [...owned, ...input.files.map(toSlashes)];
  const workKind = workKindOf(input.role, paths);
  const reasons: string[] = [];
  let tier = baseOf(input, unknown, workKind, reasons);
  const raise = (to: RiskTier, why: string) => {
    if (rank(to) <= rank(tier)) return;
    reasons.push(`${why}: ${tier} → ${to}`);
    tier = to;
  };
  if (owned.some((p) => WHOLE_REPO.has(p)))
    raise('R2', 'the unit owns the whole repository, risk paths cannot be excluded');
  for (const path of paths)
    for (const rule of new Set(probesOf(path).flatMap(riskPathsOf)))
      raise(rule.tier, `path ${path} is ${rule.name} (${rule.why})`);
  for (const cls of new Set(input.checkClasses))
    if (cls === 'migration') raise('R3', 'a migration check runs over the unit');
    else if (cls === 'contract') raise('R2', 'a contract check runs over the unit');
  if (input.contract) raise('R2', 'the unit is a contract between units');
  for (const s of input.signalRisk) raise(signalTierOf(s), `task signal ${s}`);
  for (const name of new Set(input.textRisk ?? [])) {
    // Имя вне таблицы (журнал новее судьи) — R2 за незнание, как у признака класса.
    const rule = TEXT_RISK_RULES.find((r) => r.name === name);
    raise(rule?.tier ?? 'R2', rule ? `${rule.name} (${rule.why})` : `task text signal ${name}`);
  }
  const fromSignals = tier;
  let refusedLower: RiskDecision['refusedLower'] = null;
  if (input.hint !== null && rank(input.hint) > rank(tier)) raise(input.hint, 'the model raised');
  else if (input.hint !== null && rank(input.hint) < rank(tier)) {
    refusedLower = { proposed: input.hint };
    reasons.push(`the model proposed ${input.hint}, lower than ${tier}: refused`);
  }
  return {
    tier,
    fromSignals,
    workKind,
    unknown,
    refusedLower,
    reasons: reasons.slice(0, 40).map((r) => r.slice(0, 300)),
  };
}
