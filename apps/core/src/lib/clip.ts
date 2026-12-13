/**
 * Обрезка текста до `max` знаков с многоточием: итог НЕ длиннее `max` (знак `…` входит в счёт), короткий
 * текст возвращается как есть. Единая обрезка ядра для текстов с пределом в ЗНАКАХ: причины отказа,
 * ведущие строки, названия, подписи, детали сигналов, первая строка ошибки. У каждого модуля была своя
 * с разной длиной итога, и «лимит 160» значил то 160, то 161 знак. Не она там, где форма другая:
 * предел в байтах (`clipBytes`), метка ` […]` брифа, обрезка с учётом маски секрета, голова + хвост.
 */
export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

const ELLIPSIS_BYTES = 3;

/**
 * Обрезка до `maxBytes` байт UTF-8 с многоточием (его 3 байта входят в счёт), по кодовым точкам — не
 * посреди суррогатной пары. Для строк, чей предел задан в байтах (строки брифа): кириллица занимает
 * два байта на знак, и предел в знаках то недобирал, то перебирал.
 */
export function clipBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const room = maxBytes - ELLIPSIS_BYTES;
  let out = '';
  let used = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (used + size > room) break;
    out += ch;
    used += size;
  }
  return room < 0 ? '' : `${out}…`;
}
