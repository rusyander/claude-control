import { toSlashes } from '../../lib/glob/glob.ts';
import { pathFlavour } from '../../platform/paths.ts';

// Маска плана всегда пишется через `/` — правила путей POSIX на любой ОС.
const posix = pathFlavour('linux');

/**
 * Маска плана без `.`/`..`-звеньев в буквальной части (до первой подстановки): `packages/api/../cli/x.ts`
 * называет файл `cli`, а не `api`. Путь, выходящий за корень (`../x`), не называет ни одну единицу —
 * `undefined`. Подстановочный хвост не трогается, и звено, в котором стоит подстановка, — тоже:
 * `packages/api/.*` — точечные файлы `api`, а не `packages/api` (`posix.normalize('packages/api/.')`
 * съел бы `.`), и `.*` в корне остаётся `.*`. Нормализуется только то, что кончается на `/`.
 *
 * Единственная копия на весь суд владения: единицы реестра (`partUnitsOf`) и файлы (`ownedBySibling`,
 * `decideOwnership`) читают маски одинаково, иначе единица засчитана соседу, а её файл остаётся своим.
 */
export function cleanGlob(glob: string): string | undefined {
  const g = toSlashes(glob.trim()).replace(/^\/+/, '');
  const cut = g.search(/[*?[{]/);
  // Целые звенья — до последнего `/` перед подстановкой; неполное звено уходит в хвост как есть.
  const slash = cut === -1 ? g.length : g.lastIndexOf('/', cut) + 1;
  const lit = g.slice(0, slash);
  const rest = g.slice(slash);
  let norm = lit === '' ? '' : posix.normalize(lit);
  if (norm === '.' || norm === './') norm = '';
  norm = norm.replace(/^(\.\/)+/, '');
  if (norm === '..' || norm.startsWith('../')) return undefined;
  // `..` после подстановки (`src/*/../../lib/x.ts`) в путь репозитория не попадает: глоб сопоставляет
  // готовые пути, а в них такого звена нет. Маска не называет ни файла, ни единицы — как выход за корень;
  // иначе префикс до подстановки (`src`) читался бы покрытым ею (F-240).
  if (rest.split('/').includes('..')) return undefined;
  return `${norm}${rest}`;
}

/** Маски без тех, что выходят за корень репозитория (они не называют ни файла, ни единицы). */
export function cleanGlobs(globs: readonly string[]): string[] {
  return globs.flatMap((g) => cleanGlob(g) ?? []);
}
