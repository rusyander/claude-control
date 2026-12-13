/**
 * Раскладка копий на рабочем томе (настройка ядра `workVolume`): копия репозитория `C:\work\app`
 * ложится в `<корень тома>\c\work\app-worktrees\<каталог>` — путь основной копии зеркалится под
 * корнем, хвост `<имя>-worktrees\<каталог>` остаётся тем же, что у соседней раскладки, и его
 * по-прежнему узнают распознаватели панели, ядра и глобального слоя. Обратное отображение
 * (`logicalCopyPath`) — чистая строка: путь на томе → путь, который копия представляет рядом с
 * основной копией.
 *
 * Рабочий том есть только в Windows (решение 17.11.2026): ветки Linux и macOS убраны, пути —
 * всегда пути Windows. Модуль без импортов и без IO, поэтому векторы
 * (`copy-location.vectors.json`) проверяются на любой машине.
 */

/** Хвост каталога копий репозитория — тот же, что у соседней раскладки. */
export const COPY_HOLDER_SUFFIX = '-worktrees';

/** `C:/a//b\` → `C:\a\b`; `\\?\C:\a` → `C:\a`; UNC сохраняет ведущие `\\`. */
function winNorm(path: string): string {
  let p = path.trim().replace(/\//g, '\\');
  if (/^\\\\\?\\[A-Za-z]:\\/.test(p)) p = p.slice(4);
  const unc = p.startsWith('\\\\');
  p = (unc ? '\\\\' : '') + p.slice(unc ? 2 : 0).replace(/\\{2,}/g, '\\');
  if (/^[A-Za-z]:$/.test(p)) return `${p}\\`;
  if (!/^[A-Za-z]:\\$/.test(p)) p = p.replace(/\\+$/, '');
  return p;
}

function joinUnder(root: string, rest: string): string {
  return root.endsWith('\\') ? `${root}${rest}` : `${root}\\${rest}`;
}

/**
 * Каталог копий репозитория `mainPath` под корнем тома `root`, или `null` — соседняя раскладка:
 * путь не абсолютный, сетевой (UNC), корень диска или уже лежит на самом томе.
 */
export function mirroredHolder(mainPath: string, root: string): string | null {
  const main = winNorm(mainPath);
  const base = winNorm(root);
  const m = /^([A-Za-z]):\\(.+)$/.exec(main);
  const r = /^([A-Za-z]):\\/.exec(base);
  if (!m || !r) return null;
  if (m[1]!.toLowerCase() === r[1]!.toLowerCase()) return null;
  return joinUnder(base, `${m[1]!.toLowerCase()}\\${m[2]}${COPY_HOLDER_SUFFIX}`);
}

/** Есть ли в сегментах `<имя>-worktrees`, за которым идёт хотя бы каталог копии. */
function hasCopyTail(segments: readonly string[]): boolean {
  return segments.some(
    (s, i) =>
      i < segments.length - 1 &&
      s.length > COPY_HOLDER_SUFFIX.length &&
      s.endsWith(COPY_HOLDER_SUFFIX) &&
      segments[i + 1] !== '',
  );
}

/**
 * Путь, который копия на томе представляет рядом с основной копией: `V:\wt\c\work\app-worktrees\x\src`
 * → `C:\work\app-worktrees\x\src`. Всё остальное (не под корнем, без хвоста копии) — как есть.
 */
export function logicalCopyPath(path: string, root: string): string {
  const p = winNorm(path);
  const base = winNorm(root);
  if (!/^[A-Za-z]:\\/.test(base)) return path;
  const prefix = base.endsWith('\\') ? base : `${base}\\`;
  if (!p.toLowerCase().startsWith(prefix.toLowerCase())) return path;
  const [drive, ...tail] = p.slice(prefix.length).split('\\');
  if (!drive || !/^[A-Za-z]$/.test(drive) || !hasCopyTail(tail)) return path;
  return `${drive.toUpperCase()}:\\${tail.join('\\')}`;
}
