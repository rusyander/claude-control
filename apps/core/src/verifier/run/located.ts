import { join } from 'node:path';
import { currentOs } from '../../platform/os-kind.ts';
import { pathFlavour } from '../../platform/paths.ts';

/**
 * Файлы, которые называют строки ошибок красного вывода (go-m-01, этап 13): `failing` держит только
 * тесты, а красная проверка без разбора тестов (`go vet`, `tsc`, `mypy`, `cargo build`, `javac`) не
 * называла ни одного файла — ядро не могло сказать, чей файл сломан, и единица, которой правка
 * менялась в чужом файле соседа по делению, гоняла круги правки. Здесь один общий разбор для всех
 * языков: путь в строке вида `путь:строка[:столбец]`, `путь(строка,столбец)`, `File "путь", line N`
 * и `путь:[строка,столбец]`. Чистая: существование файла и корень приходят снаружи.
 *
 * Принимается только файл, который есть в копии: `handler_test.go:42` у `go test` — путь от пакета,
 * не от cwd проверки, и такого файла у cwd нет. Абсолютный путь вне копии (GOROOT, site-packages)
 * отбрасывается. Решение о владельце здесь не принимается — только «где красное».
 */

const MAX_FILES = 50;
/** Пути строк лога приведены к прямым разделителям: считаются по правилам posix на любой ОС. */
const posix = pathFlavour('linux');
const ESC = String.fromCharCode(27);
const ANSI = new RegExp(`${ESC}\\[[0-9;?]*[A-Za-z]`, 'g');

// Путь: необязательный диск, звенья без пробелов и знаков разметки, расширение из 1–8 букв и цифр.
const PATH = String.raw`((?:[A-Za-z]:)?[^\s:()\[\]'"<>|*?]+\.[A-Za-z0-9]{1,8})`;
const LEAD = String.raw`(?:^|[\s(\['"])`;
const FORMS: RegExp[] = [
  // go vet/build, tsc --pretty, mypy, ruff, pyright, rustc `--> `, gcc, eslint-unix
  new RegExp(`${LEAD}${PATH}:\\d+(?::\\d+)?(?![\\w/\\\\])`, 'g'),
  // tsc, msbuild/dotnet
  new RegExp(`${LEAD}${PATH}\\(\\d+,\\d+\\)`, 'g'),
  // трассировка Python
  new RegExp(`File "${PATH}", line \\d+`, 'g'),
  // javac через Maven
  new RegExp(`${LEAD}${PATH}:\\[\\d+,\\d+\\]`, 'g'),
];

export interface LocatedAt {
  /** Абсолютный корень копии (репозитория единицы), с родными разделителями ОС. */
  root: string;
  /** Рабочий каталог проверки от корня (`entry.cwd`), `''` — корень. */
  cwd: string;
}

const slashes = (p: string): string => p.replace(/\\/g, '/');
const isAbsolute = (p: string): boolean => /^[A-Za-z]:\//.test(p) || p.startsWith('/');

/** Путь строки лога → путь от корня репо (`undefined` — вне корня). */
function fromRoot(raw: string, at: LocatedAt): string | undefined {
  const path = slashes(raw);
  if (isAbsolute(path)) {
    const root = slashes(at.root).replace(/\/+$/, '');
    const fold = currentOs() === 'win32';
    const [p, r] = fold ? [path.toLowerCase(), root.toLowerCase()] : [path, root];
    if (!p.startsWith(`${r}/`)) return undefined;
    const rel = posix.normalize(path.slice(root.length + 1));
    return rel.startsWith('../') || rel === '..' ? undefined : rel;
  }
  const rel = posix.normalize(posix.join(slashes(at.cwd), path));
  return rel === '..' || rel.startsWith('../') || rel === '.' ? undefined : rel;
}

/**
 * Путь с пробелом в каталоге (`C:\Program Files\Go\src\fmt\print.go:12`): разбор по пробелам видит
 * хвост `Files\Go\…` как относительный путь копии. Хвост, перед которым стоит слово-начало
 * абсолютного пути (диск или `/`), — продолжение того пути, не свой файл.
 */
function continuesSpacedPath(before: string): boolean {
  if (!/\s$/.test(before)) return false;
  const word = before.trimEnd().split(/\s+/).pop() ?? '';
  return /^(?:[A-Za-z]:[\\/]|\/)[^:]*$/.test(word);
}

export function locatedIn(log: string, at: LocatedAt, exists: (abs: string) => boolean): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const line of log.replace(ANSI, '').split('\n')) {
    for (const form of FORMS) {
      form.lastIndex = 0;
      for (const m of line.matchAll(form)) {
        const raw = m[1] as string;
        if (continuesSpacedPath(line.slice(0, m.index + m[0].indexOf(raw)))) continue;
        const rel = fromRoot(raw, at);
        if (rel === undefined || seen.has(rel)) continue;
        if (!exists(join(at.root, rel))) continue;
        seen.add(rel);
        out.push(rel);
        if (out.length >= MAX_FILES) return out;
      }
    }
  }
  return out;
}
