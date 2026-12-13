import { matchesAny, toSlashes } from '../../lib/glob/glob.ts';
import { cleanGlob, cleanGlobs } from './clean-glob.ts';

/**
 * Маски владения части деления → имена единиц реестра (s13, ts-l-01). Своя единица — каждый её
 * каталог целиком под своими масками, либо часть буквально назвала файл в ней (D9); соседская —
 * у соседей (целиком или буквальным файлом) и нигде не пересекает свои. Счёт нарочно осторожный:
 * маска по расширению (`**\/*.ts`) или по части каталога не покрывает каталог и файла не называет,
 * такая единица — ни своя, ни соседская, и шлюз судит её как раньше.
 */

const PROBE = '__agentdeck_probe__';

/** Каталог покрыт, только если маски берут и файл в нём, и файл во вложенном каталоге. */
function covered(dir: string, globs: readonly string[], foldCase: boolean): boolean {
  if (globs.length === 0) return false;
  const at = dir === '' ? '' : `${dir}/`;
  return (
    matchesAny(`${at}${PROBE}`, globs, foldCase, 'rooted') &&
    matchesAny(`${at}${PROBE}/${PROBE}`, globs, foldCase, 'rooted')
  );
}

function literalPrefix(glob: string): { prefix: string; wild: boolean } {
  const g = toSlashes(glob.trim());
  const cut = g.search(/[*?[{]/);
  const lit = cut === -1 ? g : g.slice(0, cut);
  return { prefix: lit.replace(/\/+$/, '').replace(/^\/+/, ''), wild: cut !== -1 };
}

function under(path: string, dir: string, foldCase: boolean): boolean {
  const p = foldCase ? path.toLowerCase() : path;
  const d = foldCase ? dir.toLowerCase() : dir;
  return d === '' || p === d || p.startsWith(`${d}/`);
}

/** Пересечение с запасом: лишнее «пересекает» лишь оставляет единицу судить как раньше. */
function intersects(dir: string, globs: readonly string[], foldCase: boolean): boolean {
  if (covered(dir, globs, foldCase)) return true;
  return globs.some((g) => {
    const { prefix, wild } = literalPrefix(g);
    // Маска внутри каталога (или сам каталог), либо маска с подстановкой над ним.
    return under(prefix, dir, foldCase) || (wild && under(dir, prefix, foldCase));
  });
}

/** Каталог единицы реестра; путь, выходящий за корень, каталога не называет (`undefined`). */
function dirOf(path: string): string | undefined {
  const clean = cleanGlob(path);
  return clean === undefined ? undefined : clean.replace(/\/+$/, '');
}

/**
 * План назвал файл каталога буквально (D9): живой планировщик пишет пути файлов, а не `dir/**`, и
 * буквальный файл каталог не покрывает. Маска с подстановкой каталог так не называет — суд о ней
 * остаётся осторожным; корень (`''`) буквальный файл не называет — иначе им владел бы любой план.
 */
function namesInside(dir: string, globs: readonly string[], foldCase: boolean): boolean {
  if (dir === '') return false;
  return globs.some((g) => {
    const { prefix, wild } = literalPrefix(g);
    return !wild && prefix !== '' && under(prefix, dir, foldCase);
  });
}

/**
 * Своя единица: каталоги целиком под своими масками, либо часть буквально назвала её файл, а
 * соседи её целиком не держат. Целиком соседская единица с одним своим файлом (README) своей не
 * становится: её пакетная проверка красна от работы соседа, которую тот ещё сделает (ts-l-01).
 */
function ownsUnit(
  dirs: readonly string[],
  own: readonly string[],
  sib: readonly string[],
  foldCase: boolean,
): boolean {
  if (dirs.every((d) => covered(d, own, foldCase))) return true;
  return (
    dirs.some((d) => namesInside(d, own, foldCase)) && !dirs.some((d) => covered(d, sib, foldCase))
  );
}

/** Соседская: каждый каталог соседи держат (целиком или буквальным файлом) и свои маски его не задевают. */
function siblingUnit(
  dirs: readonly string[],
  own: readonly string[],
  sib: readonly string[],
  foldCase: boolean,
): boolean {
  return dirs.every(
    (d) =>
      (covered(d, sib, foldCase) || namesInside(d, sib, foldCase)) && !intersects(d, own, foldCase),
  );
}

export function partUnitsOf(
  units: Readonly<Record<string, { paths: readonly string[] }>>,
  own: readonly string[],
  siblings: readonly (readonly string[])[],
  foldCase: boolean,
): { own: string[]; siblings: string[] } {
  const ownGlobs = cleanGlobs(own);
  const sib = cleanGlobs(siblings.flat());
  const mine: string[] = [];
  const theirs: string[] = [];
  for (const [name, u] of Object.entries(units)) {
    const dirs = u.paths.map(dirOf);
    // Путь единицы вне корня репозитория: чья она, не доказать — шлюз судит её как раньше.
    if (dirs.length === 0 || dirs.some((d) => d === undefined)) continue;
    const real = dirs as string[];
    if (ownsUnit(real, ownGlobs, sib, foldCase)) mine.push(name);
    else if (siblingUnit(real, ownGlobs, sib, foldCase)) theirs.push(name);
  }
  return { own: mine.sort(), siblings: theirs.sort() };
}
