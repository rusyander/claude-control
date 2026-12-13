import type { EstimateFields } from '@agentdeck/contracts/core/estimate';
import type { LeadSection } from '@agentdeck/contracts/core/lead';
import { resolveLeadSettings } from '@agentdeck/contracts/core/lead-resolve';
import { recogniseReviewMode, type ReviewModePin } from '@agentdeck/contracts/review-mode';

/**
 * Режим моделей ревью задачи (D3): закрепляется при создании и пишется в `task.created` — дальше
 * он главнее слов в сообщениях. Старшинство: форма → слова человека → правка проекта → умолчания
 * машины → профиль.
 */

/** Источники, чей текст пишет не владелец: тикет, пункт группы (R2 — автор тикета не выбирает расход). */
const FOREIGN_KINDS = new Set(['tracker', 'group-item']);

/**
 * Текст человека в запросе: запрос без текста чужих источников. Панель без своего текста шлёт
 * запросом тело тикета (`requestFallback`) — тогда здесь пусто, и слово режима взять неоткуда.
 */
export function humanTextOf(fields: EstimateFields): string {
  const sources = fields.sources ?? (fields.source ? [fields.source] : []);
  let text = fields.request;
  for (const s of sources) {
    if (!FOREIGN_KINDS.has(s.kind)) continue;
    const foreign = s.body || s.title || s.key || '';
    if (foreign) text = text.split(foreign).join(' ');
  }
  return text;
}

/**
 * Слово режима, которое назвал запуск, ядро находит само в тексте человека; не находит или находит
 * другое — отказ до создания задачи (подделанное слово не выбирает расход). Форма не сверяется:
 * это прямой выбор человека.
 */
export function reviewModeClaimProblem(fields: EstimateFields): string | null {
  const claim = fields.reviewMode;
  if (!claim || claim.source !== 'words') return null;
  const found = recogniseReviewMode(humanTextOf(fields));
  if (!found)
    return `reviewMode: the words claim "${claim.word}" (${claim.mode}) is not in the human's own request text near «review»`;
  if (found.mode !== claim.mode || found.word !== claim.word)
    return `reviewMode: the words claim says ${claim.mode} ("${claim.word}"), the request reads ${found.mode} ("${found.word}")`;
  return null;
}

/** Закреплённый режим задачи; раздел `lead` — как его прочёл порт среды (нет — одни умолчания). */
export function pinReviewMode(
  fields: EstimateFields,
  section: LeadSection | undefined,
  repoKey: string | null,
): ReviewModePin {
  const claim = fields.reviewMode;
  if (claim)
    return { mode: claim.mode, source: claim.source, ...(claim.word ? { word: claim.word } : {}) };
  const lead = resolveLeadSettings({ section, repoKey, machine: {} });
  return { mode: lead.settings.reviewMode, source: lead.sources.reviewMode };
}
