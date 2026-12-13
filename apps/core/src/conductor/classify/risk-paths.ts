import { matchesAny, toSlashes } from '../../lib/glob/glob.ts';
import { RISK_PATH_RULES } from './signals.ts';

/**
 * Пути риска для выбора модели (план эталона §3.0 Q3): правила класса (`RISK_PATH_RULES` —
 * миграция, CI, выкладка, доступ) плюс секреты, публичные контракты и зависимости. Одна опись на
 * детекторы утечек доказательства (правка пути риска вне своих путей единицы) и на `decideRisk`:
 * две копии разошлись бы, и детектор пропустил бы то, что риск считает R3.
 */

/** Ступень риска пути: R3 — ошибка ломает данные, доступ или выкладку; R2 — чужие потребители. */
export type RiskPathTier = 'R2' | 'R3';

export interface RiskPathEntry {
  name: string;
  tier: RiskPathTier;
  globs: readonly string[];
  why: string;
}

/** Новые маски сверх правил класса; маски в стиле `.gitignore` (`lib/glob`). */
export const EXTRA_RISK_PATH_RULES: readonly RiskPathEntry[] = [
  {
    name: 'secrets',
    tier: 'R3',
    globs: ['**/.env*', '**/secrets/**', '**/*.pem', '**/*.key'],
    why: 'secrets or environment: a leaked value cannot be taken back',
  },
  {
    name: 'public-contract',
    tier: 'R2',
    globs: ['packages/contracts/**', '**/openapi*', '**/*.proto', '**/*schema*.json'],
    why: 'public contract: other code and clients depend on its shape',
  },
  {
    name: 'deps',
    tier: 'R2',
    globs: [
      '**/package.json',
      '**/pnpm-lock.yaml',
      '**/package-lock.json',
      '**/yarn.lock',
      '**/go.mod',
      '**/go.sum',
      '**/requirements*.txt',
      '**/pyproject.toml',
      '**/poetry.lock',
    ],
    why: 'dependencies: a new or moved package changes what every build runs',
  },
];

/** Вся опись: правила класса — R3 (их и так ведёт сильнейшая модель с человеком), затем новые. */
export const RISK_PATHS: readonly RiskPathEntry[] = [
  ...RISK_PATH_RULES.map((r) => ({ ...r, tier: 'R3' as const })),
  ...EXTRA_RISK_PATH_RULES,
];

/** Правила риска, которым отвечает путь (от корня репозитория); пусто — путь не рискованный. */
export function riskPathsOf(path: string): RiskPathEntry[] {
  const p = toSlashes(path);
  return RISK_PATHS.filter((r) => matchesAny(p, r.globs));
}
