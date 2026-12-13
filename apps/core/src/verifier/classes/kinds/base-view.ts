import { git } from '../../../platform/git/run.ts';
import { readTrackedFiles } from '../../../platform/git/history.ts';
import { dirOf, extOf, fileCoveredBy, join } from './common.ts';
import { CONFIG_GLOBS } from './config.ts';
import { DOCS_JUDGE_MAX_BYTES } from './docs.ts';
import type { KindCheckInput } from './kinds.types.ts';
import { CATALOG_EXTS } from './catalog.ts';
import { TRANSLATION_GLOBS } from './translation.ts';

/**
 * Основа правки для класса вида работы (F-70, F-71, F-120): вид дерева на коммите, от которого
 * единица правила копию. Класс судит правку по тому, что она внесла, — находка, что была уже в
 * основе, шаг не краснит. Класс синхронный, поэтому чтение основы выполняется здесь заранее, и
 * ВСЕ классы читают основу только отсюда: список отслеживаемых файлов ревизии (существование, в том
 * числе каталога), тексты всех файлов Markdown ревизии одним вызовом `git grep` (`allMarkdownAt`),
 * каталоги переводов — соседи тронутых по набору — и тронутые файлы настройки. Выборка Markdown по
 * числу файлов оставляла бы за бортом якоря большого репозитория: ссылка из правки в файл вне
 * выборки краснела бы как новая находка, хотя шаг её не трогал. `git grep -I` молча пропускает
 * файлы, которые git считает двоичными (байт NUL, UTF-16, атрибут `binary`), а пустые не печатает
 * вовсе: такие файлы Markdown дочитываются по блобу, настоящий пустой даёт `''`, двоичный — свой
 * текст. Вызов не прошёл (вывод больше предела, таймаут) — запасной путь: изменённые и остальные,
 * сколько влезает в `BASE_MARKDOWN_MAX`, по файлу на вызов; файл вне выборки читается как «нет
 * текста», а не как пустой. Основа не прочиталась — `undefined`: правка судится целиком.
 */

export const BASE_MARKDOWN_MAX = 300;
/** Не больше судимого: документ, который класс судит, читается и в основе (иначе давняя находка — новая). */
const FILE_MAX_CHARS = DOCS_JUDGE_MAX_BYTES;
/** Файлов перевода и настройки сверх Markdown: соседи тронутых по набору и тронутые. */
const BASE_KIND_MAX = 400;
const GIT_MS = 15_000;
/** Все тексты Markdown одной ревизии: дольше одного файла, но один процесс на весь репозиторий. */
const GREP_MS = 60_000;
/** Предел вывода `git grep`; больше — запасная выборка, а не обрезанные тексты. */
const GREP_MAX_BYTES = 256 * 1024 * 1024;
const PARALLEL = 16;
const MARKDOWN = /\.(?:md|mdx|markdown)$/i;
const MARKDOWN_SPECS = [':(icase)*.md', ':(icase)*.mdx', ':(icase)*.markdown'];

const clean = (path: string): string =>
  path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');

/**
 * Тексты файлов Markdown ревизии, которые напечатал `git grep -z -n -e ''`: каждая строка каждого
 * файла как `<rev>:<путь>\0<номер>\0<строка>`. Разбор по строкам, а не по размерам в байтах:
 * вывод приходит раскодированным, и счёт байтов на нём ломался бы на любом не-ASCII тексте. `\r`
 * строки остаётся в ней, перевод строки дописан после каждой. Код 1 — совпадений нет (Markdown
 * нет). Не напечатаны пустые, двоичные для git файлы и файлы с переводом строки в имени — их
 * дочитывает `baseViewOf`. Сбой — `undefined`.
 */
async function allMarkdownAt(dir: string, rev: string): Promise<Map<string, string> | undefined> {
  try {
    const out = await git(
      dir,
      [
        'grep',
        '-z',
        '-n',
        '-I',
        '--full-name',
        '--no-color',
        '-e',
        '',
        rev,
        '--',
        ...MARKDOWN_SPECS,
      ],
      { timeoutMs: GREP_MS, acceptNonZero: true, maxBuffer: GREP_MAX_BYTES },
    );
    if (out.code !== 0 && out.code !== 1) return undefined;
    const prefix = `${rev}:`;
    const lines = new Map<string, string[]>();
    for (const record of out.stdout.split('\n')) {
      const name = record.indexOf('\0');
      const line = name < 0 ? -1 : record.indexOf('\0', name + 1);
      if (line < 0 || !record.startsWith(prefix)) continue;
      const path = record.slice(prefix.length, name);
      const list = lines.get(path);
      if (list) list.push(record.slice(line + 1));
      else lines.set(path, [record.slice(line + 1)]);
    }
    const texts = new Map<string, string>();
    for (const [path, list] of lines) {
      const text = `${list.join('\n')}\n`;
      if (text.length <= FILE_MAX_CHARS) texts.set(path, text);
    }
    return texts;
  } catch {
    return undefined;
  }
}

/** Каталоги переводов: тронутые и их соседи по набору (тот же каталог; одноимённые в каталогах-локалях). */
function catalogNeighbours(files: ReadonlySet<string>, changed: readonly string[]): string[] {
  const isCatalog = (p: string): boolean =>
    CATALOG_EXTS.has(extOf(p)) && fileCoveredBy(p, TRANSLATION_GLOBS);
  const touched = changed.filter((p) => files.has(p) && isCatalog(p));
  if (touched.length === 0) return [];
  const dirs = new Set(touched.map(dirOf));
  const siblings = new Set(touched.map((p) => join(dirOf(dirOf(p)), p.slice(dirOf(p).length + 1))));
  const parents = new Set(touched.map((p) => dirOf(dirOf(p))));
  return [...files].filter((p) => {
    if (!isCatalog(p)) return false;
    if (dirs.has(dirOf(p))) return true;
    return (
      parents.has(dirOf(dirOf(p))) &&
      siblings.has(join(dirOf(dirOf(p)), p.slice(dirOf(p).length + 1)))
    );
  });
}

/**
 * `snapshot` — основа шага передачи (F-232): содержимое файлов, изменённых родителем к старту
 * дочернего шага, `null` — файла на тот момент нет. Путь из снимка читается из него, а не из
 * ревизии `rev`: правка родителя до передачи — часть основы куска, а не его собственная правка.
 * Без снимка основа — ревизия, как раньше.
 */
export async function baseViewOf(
  dir: string,
  rev: string,
  changed: readonly string[],
  snapshot?: ReadonlyMap<string, Buffer | null>,
): Promise<KindCheckInput['base'] | undefined> {
  const listed = await readTrackedFiles(dir, rev);
  if (!('value' in listed)) return undefined;
  const files = new Set(listed.value);
  // Текст файла снимка; `null` — файла нет. Слишком большой файл — «нет текста», как большой блоб.
  const overlay = new Map<string, string | null>();
  for (const [path, content] of snapshot ?? []) {
    const name = clean(path);
    if (content === null) {
      files.delete(name);
      overlay.set(name, null);
    } else {
      files.add(name);
      const text = content.toString('utf8');
      overlay.set(name, text.length <= FILE_MAX_CHARS ? text : null);
    }
  }
  const dirs = new Set<string>();
  for (const file of files) {
    for (let at = file.lastIndexOf('/'); at > 0; at = file.lastIndexOf('/', at - 1))
      dirs.add(file.slice(0, at));
  }
  const all = await allMarkdownAt(dir, rev);
  const texts = all ?? new Map<string, string>();
  const markdown = [...files].filter((p) => MARKDOWN.test(p) && !overlay.has(p));
  const touched = new Set(changed);
  const wantedMarkdown = (
    all
      ? markdown.filter((p) => !all.has(p))
      : [...markdown.filter((p) => touched.has(p)), ...markdown.filter((p) => !touched.has(p))]
  ).slice(0, BASE_MARKDOWN_MAX);
  const wantedKinds = [
    ...new Set([
      ...catalogNeighbours(files, changed),
      ...changed.filter((p) => files.has(p) && fileCoveredBy(p, CONFIG_GLOBS)),
    ]),
  ]
    .filter((p) => !MARKDOWN.test(p) && !overlay.has(p))
    .slice(0, BASE_KIND_MAX);
  const take = async (path: string): Promise<void> => {
    try {
      const out = await git(dir, ['cat-file', 'blob', `${rev}:${path}`], {
        timeoutMs: GIT_MS,
        acceptNonZero: true,
      });
      if (out.code === 0 && out.stdout.length <= FILE_MAX_CHARS) texts.set(path, out.stdout);
    } catch {
      // Не прочитался — как не попавший в выборку: «нет текста», не пустой текст.
    }
  };
  const wanted = [...wantedMarkdown, ...wantedKinds];
  for (let i = 0; i < wanted.length; i += PARALLEL)
    await Promise.all(wanted.slice(i, i + PARALLEL).map(take));
  for (const [path, text] of overlay) {
    if (text === null) texts.delete(path);
    else texts.set(path, text);
  }
  return {
    read: (path) => texts.get(clean(path)) ?? null,
    exists: (path) => {
      const p = clean(path);
      return files.has(p) || dirs.has(p);
    },
  };
}
