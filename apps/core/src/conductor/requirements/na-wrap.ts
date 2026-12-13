const OPEN = 'n/a (';
const TAIL = ') confirmed by review ';

/** Причина n/a в обёртке, в которую её кладёт суд требований: `n/a (<причина>) confirmed by review <шаг>`. */
export function wrapNa(reason: string, stepId: string): string {
  return `${OPEN}${reason}${TAIL}${stepId}`;
}

/**
 * Причина n/a без обёртки `wrapNa`; `null` — текст не обёрнут. Разбор по краям строки, не
 * регулярным выражением: модули решений текст регулярками не разбирают (P32). Идентификатор шага
 * — слово без пробельных знаков, поэтому последнее вхождение хвоста и есть настоящий.
 */
export function unwrapNa(text: string): string | null {
  if (!text.startsWith(OPEN)) return null;
  const at = text.lastIndexOf(TAIL);
  // Начало `n/a (` не содержит `)`, поэтому найденный хвост всегда правее него.
  if (at < 0) return null;
  const step = text.slice(at + TAIL.length);
  if (step === '' || [...step].some((c) => c.trim() === '')) return null;
  return text.slice(OPEN.length, at);
}
