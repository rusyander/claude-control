import type { StepDoneCall } from '@agentdeck/contracts/core/model-tools';
import type { LiveTask } from '../../journal/resume.ts';
import { canonicalJson, sha256Hex } from '../../platform/core-config/files.ts';
import type { SplitEnv } from '../estimate/estimate.types.ts';
import type { SplitCapacity, SplitCheckInput } from '../split-check/index.ts';
import type { ProposedUnit, SplitFlowInput } from './split.types.ts';

/**
 * Вход суда деления (P219): один и тот же для `proposeSplit` и сухой проверки в `step_done` —
 * куски плана по имени, договор плана, что сдаёт задача, ёмкость, регистр путей, известные файлы и
 * репозитории задачи. Судит только `decideSplit` (P01: один судья на класс), здесь лишь сборка
 * входа, поэтому вердикты двух путей не расходятся.
 */
export function splitInputOf(
  task: LiveTask,
  units: readonly ProposedUnit[],
  input: SplitFlowInput,
  env: SplitEnv,
  capacity: SplitCapacity = env.capacity(task),
): SplitCheckInput {
  const created = task.state.created;
  return {
    // Куски плана ведущего (этап 11): то, чего строка `split.proposed` не несёт, — по имени.
    units: units.map((u) => ({ ...u, ...input.plan?.pieces[u.name] })),
    ...(input.plan ? { plan: input.plan.contract } : {}),
    deliverable: input.deliverable,
    capacity,
    foldCase: env.foldCase,
    ...(input.knownFiles ? { knownFiles: input.knownFiles } : {}),
    ...(created ? { repoKeys: created.repos.map((r) => r.repoKey) } : {}),
  };
}

/**
 * Отпечаток предложения деления (P220): канонический JSON (ключи по порядку, порядок массивов
 * сохранён) того, что из вызова читает суд деления, — единицы, извлечение и сверка извлечения
 * (ссылки `added:<n>` и открытые требования зависят от них). Тот же отпечаток после отказа —
 * то же предложение: суд его не повторяет.
 */
export function proposalHash(
  call: Pick<StepDoneCall, 'units' | 'extracted' | 'requirementsReview' | 'reviewTargets'>,
): string {
  const judged = {
    units: call.units ?? [],
    extracted: call.extracted ?? [],
    requirementsReview: call.requirementsReview ?? null,
    // Цели ревью — часть заявления, которую читает суд (F-287); состояние суда (реестр, файлы,
    // открытые требования) отпечатка не меняет: «то же предложение» — то же заявление.
    reviewTargets: call.reviewTargets ?? [],
  };
  return `sha256:${sha256Hex(canonicalJson(judged))}`;
}
