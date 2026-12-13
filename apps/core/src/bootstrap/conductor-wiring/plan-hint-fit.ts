/**
 * Части брифа плана у задачи на нескольких репозиториях укладываются в свои корзины (`ownership`
 * 2000 байт, `check-scope` 1000): числом репозиториев задачи предела нет, а части корзину не уступают
 * (их не режет сборка брифа, она отказывает `brief-over-budget`, и задача не выходит из оценки, FP-6).
 * Всё, что не влезло, названо числом, не пропадает молча (03:136).
 */

import { clipBytes } from '../../lib/clip.ts';

const bytesOf = (s: string): number => Buffer.byteLength(s, 'utf8');

/** Перечень репозиториев задачи: `ключ = путь`, что не влезло — одним ключом, остаток — числом. */
export function reposLine(
  repos: readonly { repoKey: string; path: string }[],
  max: number,
): string {
  const head = "Repos of this task (name a unit's repo by key): ";
  const keysHead = '; key only: ';
  const tail = (n: number) => `; +${n} repos not shown: brief budget`;
  const entry = (r: { repoKey: string; path: string }) => `${r.repoKey} = ${r.path}`;
  // Хвост и метка «только ключи» резервируются наперёд: итог не длиннее `max` при любом разбиении.
  let used = bytesOf(head) + bytesOf('.') + bytesOf(tail(repos.length)) + bytesOf(keysHead);
  const full = new Set<number>();
  for (const [i, r] of repos.entries()) {
    const add = bytesOf(entry(r)) + (full.size > 0 ? 2 : 0);
    // Запись, которая не влезла, уходит в «только ключи»; следующие, покороче, ещё могут встать (F-225).
    if (used + add > max) continue;
    full.add(i);
    used += add;
  }
  const keys: string[] = [];
  for (const [i, r] of repos.entries()) {
    if (full.has(i)) continue;
    const add = bytesOf(r.repoKey) + (keys.length > 0 ? 2 : 0);
    if (used + add > max) break;
    keys.push(r.repoKey);
    used += add;
  }
  const hidden = repos.length - full.size - keys.length;
  const fullText = repos
    .filter((_, i) => full.has(i))
    .map(entry)
    .join('; ');
  // Метка «только ключи» без перечня полных записей — без ведущего `; ` (F-224).
  const keysText =
    keys.length > 0 ? `${full.size > 0 ? keysHead : keysHead.slice(2)}${keys.join(', ')}` : '';
  const hiddenText = hidden > 0 ? tail(hidden).slice(full.size + keys.length > 0 ? 0 : 2) : '';
  const text = `${head}${fullText}${keysText}${hiddenText}.`;
  // Ниже `head + '.' + хвост` резерв не спасает: предел держится обрезкой, не молчаливой длиной (F-223).
  return clipBytes(text, max);
}

/** Одна строка репозитория: области по убыванию, лишние — числом; `null` — и самая короткая не влезла. */
export function areasLine(repoKey: string, areas: readonly string[], room: number): string | null {
  if (areas.length === 0) {
    const none = `${repoKey} busiest areas: none.`;
    return bytesOf(none) <= room ? none : null;
  }
  for (let k = areas.length; k >= 1; k -= 1) {
    const rest = areas.length - k;
    const line = `${repoKey} busiest areas: ${areas.slice(0, k).join(', ')}${rest > 0 ? `, +${rest} more` : ''}.`;
    if (bytesOf(line) <= room) return line;
  }
  return null;
}

/**
 * Подсказка плана: шапка (репозитории, места) и по строке на репозиторий в долях остатка корзины.
 * `pick(room)` даёт строку репозитория не длиннее `room` байт или `null`; не влезла — репозиторий
 * назван в хвосте числом.
 */
export function fitHint(
  head: readonly string[],
  lines: readonly { repoKey: string; pick: (room: number) => string | null }[],
  room: number,
): string {
  const tail = (n: number) => `(+${n} repos: area hints not shown: brief budget)`;
  const used = bytesOf(head.join('\n'));
  // Строка стоит свой текст и перевод строки; хвост резервируется, пока не ясно, что он не понадобится.
  const share = Math.floor(
    (room - used - 1 - bytesOf(tail(lines.length)) - 1) / Math.max(1, lines.length),
  );
  const out = [...head];
  let hidden = 0;
  for (const l of lines) {
    const line = l.pick(share - 1);
    if (line === null) hidden += 1;
    else out.push(line);
  }
  if (hidden > 0) out.push(tail(hidden));
  return out.join('\n');
}

/**
 * Сколько репозиториев получают свой реестр проверок: доля каждого не меньше `minShare` байт (шапка,
 * хвост и несколько строк), остальные — одной строкой с числом (`tail`).
 */
export function checksShown(
  total: number,
  room: number,
  minShare: number,
  tailBytes: number,
): number {
  for (let shown = total; shown > 1; shown -= 1) {
    const avail = room - (shown < total ? 2 + tailBytes : 0);
    if (Math.floor(avail / shown) - 2 >= minShare) return shown;
  }
  return 1;
}
