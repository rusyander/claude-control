import type { RiskDecision } from '@agentdeck/contracts/core/risk';

/** Факты развёрнутого репозитория библиотеки: файлы и проверки реестра (класс и каталог). */
export interface RepoFacts {
  files: string[];
  checks: { class: string; cwd: string }[];
}

/** Строка замера риска: кусок задачи и решение `decideRisk` над ним. */
export interface RiskRow {
  task: string;
  class: string;
  source: 'library' | 'run';
  unit: string;
  ownedPaths: string[];
  decision: RiskDecision;
}
