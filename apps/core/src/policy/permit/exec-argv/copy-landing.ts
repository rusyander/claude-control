import { hole } from './marks.ts';
import { cmdSwitch, colonOption, equalsOption, lastSegment, trimSlashes } from './option-word.ts';

/**
 * Куда ляжет источник копирования (F-04): `cp -r x/.claude .` называет словами только `x/.claude`
 * и `.`, а пишет в `./.claude` — предок закрытого каталога суд записи не считает, имя источника
 * он не видит. Для голов, которые кладут источник в каталог-цель, каждая пара «цель, источник»
 * даёт слово `<цель>/<имя источника>`; источник, который отдаёт содержимое (`x/`, `x/.`, маска,
 * переменная, `robocopy`/`xcopy`), — `<цель>/<дыра>`: под предком закрытого каталога это отказ.
 *
 * Какое слово цель, разбор не решает (`-t DIR`, `-Destination`, последний операнд): берутся все
 * пары операндов, лишняя пара называет каталог рядом с источником. Опции со значением — тоже
 * операнды; образец исключения (`rsync --exclude .qwen`) — нет. Распаковку (`tar -x`, `unzip`)
 * разбор не знает: её цель по словам не видна.
 */

/** Головы, которые кладут источник внутрь каталога-цели (coreutils, PowerShell и псевдонимы, cmd). */
const COPY_HEADS = new Set([
  'cp',
  'mv',
  'install',
  'ln',
  'rsync',
  'copy-item',
  'cpi',
  'copy',
  'move-item',
  'mi',
  'move',
  'xcopy',
  'robocopy',
]);

/** Копируют содержимое источника, а не его самого. */
const CONTENTS_HEADS = new Set(['xcopy', 'robocopy']);

/**
 * Операнды: слова после головы без опций; значение `--x=v` и `-X:v` — операнд. Ключ cmd (`/E`,
 * `/XD`) у голов cmd — опция, а не путь корня.
 */
function operands(head: string, words: readonly string[], skip: ReadonlySet<number>, at: number) {
  const out: string[] = [];
  for (let k = at + 1; k < words.length; k++) {
    const w = words[k] as string;
    if (skip.has(k) || w === '') continue;
    if (CONTENTS_HEADS.has(head) && cmdSwitch(w)) continue;
    if (!w.startsWith('-')) {
      out.push(w);
      continue;
    }
    const inline = equalsOption(w) ?? colonOption(w);
    if (inline && inline.value !== '') out.push(inline.value);
  }
  return out;
}

/** Имя, под которым источник ляжет в каталог; `null` — имени нет (`.`, `..`, корень). */
function landingName(source: string): string | null {
  const name = lastSegment(trimSlashes(source));
  return name === '' || name === '.' || name === '..' ? null : name;
}

function isSeparator(ch: string | undefined): boolean {
  return ch === '/' || ch === '\\';
}

/** `//`, `//host`, `\\host`: два разделителя и имя хоста, имени доли нет. */
function bareHost(dir: string): boolean {
  if (!isSeparator(dir[0]) || !isSeparator(dir[1])) return false;
  return ![...dir.slice(2)].some((ch) => isSeparator(ch));
}

function endsWithSlash(text: string): boolean {
  return text.endsWith('/') || text.endsWith('\\');
}

/**
 * Слова мест, куда лягут источники копирования; пусто — голова не копирует. `at` — индекс головы,
 * `skip` — индексы образцов (`patternOperands`).
 */
export function landingWords(
  head: string,
  words: readonly string[],
  at: number,
  skip: ReadonlySet<number>,
): string[] {
  if (!COPY_HEADS.has(head)) return [];
  const ops = operands(head, words, skip, at);
  if (ops.length < 2) return [];
  const out = new Set<string>();
  for (const dest of ops) {
    const dir = trimSlashes(dest);
    // Цель — один лишь «хост» без доли (`//`, `//'`, `\\host`): копировать туда нельзя, а склейка с
    // именем источника дала бы `//'/index.ts` — форму доли Windows, которой в словах команды нет
    // (cmd не знает кавычек: в `cp a b; sed 's/x, //' c` слово `//'` — обрывок текста sed).
    // Сама цель судится как слово; настоящая доля (`//host/share`) отказывается и сама, без склейки.
    if (bareHost(dir)) continue;
    for (const source of ops) {
      if (source === dest) continue;
      const name = landingName(source);
      if (name !== null) out.add(`${dir}/${name}`);
      if (name === null || CONTENTS_HEADS.has(head) || endsWithSlash(source)) {
        out.add(`${dir}/${hole()}`);
      }
    }
  }
  return [...out];
}
