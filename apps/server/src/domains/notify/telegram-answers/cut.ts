/**
 * Голова строки не длиннее `units` единиц UTF-16, не рвущая суррогатную пару: `slice` по единицам на
 * эмодзи (или иероглифе вне BMP) на границе оставлял бы одинокий старший суррогат, и Telegram
 * показывал бы замену `�` перед многоточием. Пара не влезает целиком — уходит целиком.
 */
export function cutHead(text: string, units: number): string {
  if (units <= 0) return '';
  if (text.length <= units) return text;
  const last = text.charCodeAt(units - 1);
  const splitsPair = last >= 0xd800 && last <= 0xdbff;
  return text.slice(0, splitsPair ? units - 1 : units);
}
