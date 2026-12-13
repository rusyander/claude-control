import type { LeadSection } from '@agentdeck/contracts/core/lead';
import { resolveLeadSettings } from '@agentdeck/contracts/core/lead-resolve';
import {
  REVIEW_MODE_DEFAULT,
  reviewModeLine,
  type ReviewMode,
} from '@agentdeck/contracts/review-mode';
import { defaultRoleOf } from '../../economy/tier-ladder.ts';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';

/**
 * Режим моделей ревью в брифе сессии (D4). Сеанс ревью — оркестратор deep-review: он сам решает,
 * какой моделью звать дорожки, близнеца и проверяющих, — строка брифа называет ему модели режима
 * задачи. Ступень и пол ревьюера сеанса (P35) режим не трогает.
 */

/** Шаг ревью — по своему виду, а не по роли куска: ревью интеграции — тоже deep-review. */
export const isReviewStep = (stepKind: string | undefined): boolean =>
  defaultRoleOf(stepKind) === 'review';

/**
 * Шагу ревью строка идёт всегда; прочим шагам и чату — только когда режим не смешанный (сеанс
 * вне ревью может позвать ревью сам, и тогда ему нужен режим владельца, а не умолчание скилла).
 */
export function briefWithReviewMode(
  brief: string,
  mode: ReviewMode,
  stepKind: string | undefined,
): string {
  if (!isReviewStep(stepKind) && mode === REVIEW_MODE_DEFAULT) return brief;
  const line = reviewModeLine(mode);
  return brief ? `${brief}\n\n${line}` : line;
}

/**
 * Режим сессии: закреплённый в `task.created` (D3). Чат — долгий разговор: выбор человека (форма,
 * слова) держится, а режим из настройки читается живым — смена настройки доходит до чата. Задача
 * без закрепления (создана до режима) — тоже по настройке.
 */
export function reviewModeFor(
  state: Pick<TaskFoldState, 'created'> | null,
  stepKind: string | undefined,
  section: LeadSection | undefined,
): ReviewMode {
  const pin = state?.created?.reviewMode;
  const chosen = pin?.source === 'form' || pin?.source === 'words';
  if (pin && (chosen || stepKind !== 'chat')) return pin.mode;
  const repoKey = state?.created?.repos[0]?.repoKey ?? null;
  return resolveLeadSettings({ section, repoKey, machine: {} }).settings.reviewMode;
}
