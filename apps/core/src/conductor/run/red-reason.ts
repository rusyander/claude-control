import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { END_REASON } from '../next/next.types.ts';

/**
 * Причина красной проверки шага (настоящие прогоны этапа 13, be-m-01 / ts-s-01): переход
 * `checked-red` причины не несёт, и вердикт крючка терялся — шаг «Проверка интеграции» краснел
 * дважды и исчерпывал круги, а журнал не говорил почему. Сигнал `step-red` пишется перед
 * переходом; его читают панель, разбор прогона и бриф следующего круга того же шага.
 */
export const STEP_RED_SIGNAL = 'step-red';
/** Сколько символов причины уходит в сигнал и в бриф круга. */
export const RED_DETAIL_CHARS = 2000;

/** Код красного шага растяжки (этап 18, P226; пишет `bootstrap/conductor-wiring/split.ts`). */
const TRIPWIRE_SUBJECT = END_REASON.tripwire;
const TRIPWIRE_PREFIX = `${END_REASON.tripwire}: `;

/**
 * Причина растяжки последнего красного сигнала этого шага (`tripwire: det:kind file; …`); шаг
 * краснел не растяжкой — `null`.
 */
export function tripwireRedOf(lines: readonly JournalLine[], stepId: string): string | null {
  let last: JournalLine<'signal'>['data'] | null = null;
  for (const l of lines) {
    if (l.kind !== 'signal' || l.stepId !== stepId) continue;
    const d = l.data as JournalLine<'signal'>['data'];
    if (d.signal === STEP_RED_SIGNAL) last = d;
  }
  if (last?.subject !== TRIPWIRE_SUBJECT || !last.detail?.startsWith(TRIPWIRE_PREFIX)) return null;
  return last.detail;
}

/**
 * Последняя красная причина прежних кругов этого шага этой единицы (`код: причина`); кругов не
 * было или красных нет — `null`.
 */
export function previousRedOf(
  lines: readonly JournalLine[],
  state: TaskFoldState,
  at: { unitId: string; stepDefId: string; round: number },
): string | null {
  let found: string | null = null;
  for (const l of lines) {
    if (l.kind !== 'signal' || !l.stepId) continue;
    const d = l.data as JournalLine<'signal'>['data'];
    if (d.signal !== STEP_RED_SIGNAL) continue;
    const rec = state.steps[l.stepId];
    if (!rec || rec.unitId !== at.unitId || rec.stepDefId !== at.stepDefId) continue;
    if (rec.round >= at.round) continue;
    found = `${d.subject}: ${d.detail}`;
  }
  return found;
}
