import path from 'node:path';
import { currentOs } from '../../platform/os-kind.ts';
import { createPathKeyer, isInsideKey } from '../../platform/paths.ts';
import type { ExecAnalysis, ExecWord } from './exec-argv/exec-argv.types.ts';
import {
  hole,
  isOpaque,
  isProcessSubstitution,
  startsWithValue,
  wordPattern,
} from './exec-argv/marks.ts';
import { colonOption, equalsOption } from './exec-argv/option-word.ts';
import { canonicalTarget } from './target-path.ts';

/**
 * Дом ядра и токены через оболочку (core-s2 F-05): `cat ~/.agentdeck/token`, `rg secret ~`,
 * `cd ~ && cat .agentdeck/token`, маска `~/.agentdeck*` — судья сверяет каждое слово команд и
 * цель перенаправления с путями платформы. Отказ — слово внутри пути платформы или его предок
 * (поиск по предку дойдёт до токена). Предок не считается, где слово — только текст: аргумент
 * `echo`/`printf`/`tr`…, корень `/` после опции или в присваивании (`cut -d /`, `IFS=/`).
 * Слово с дырой (маска, переменная) — отказ, если срез до `/` с буквальным последним сегментом
 * может оказаться путём платформы; `cd` в невидимый каталог — сверка хвоста относительного пути.
 * Цель перенаправления текстом не бывает. Суд записи (`descendantsOnly`) судит дыру и по тому,
 * что стоит за ней буквально (`holeWriteHit`).
 */

/** Команды, чьи аргументы — текст или имя каталога без обхода содержимого: предок не считается. */
const TEXT_HEADS = new Set([
  'echo',
  'printf',
  'print',
  'tr',
  'cut',
  'test',
  '[',
  '[[',
  'cd',
  'pushd',
  'popd',
  'chdir',
  'set-location',
  'sl',
  'ls',
  'dir',
  'basename',
  'dirname',
  'mkdir',
  'realpath',
  'readlink',
  'which',
  'write-host',
  'write-output',
]);

/** Корень копии и пути платформы — уже сложенные `foldedPaths` (H7): та же форма, что у слов. */
export interface ExecPathContext {
  copyRoot: string;
  platformPaths: readonly string[];
  home: string;
  /**
   * Только сам путь и то, что под ним: предок не считается (`rg x .` не называет `.claude` копии).
   * Для путей, которые судятся как цель записи, а не как то, до чего дойдёт поиск.
   */
  descendantsOnly?: boolean;
  /**
   * Имена каталогов, закрытых на любой глубине копии (`.git` вложенного репозитория), — то же
   * правило, что у суда правки (`permit.ts`, git-internals). Только вместе с `descendantsOnly`.
   */
  segmentNames?: readonly string[];
}

type Os = ReturnType<typeof currentOs>;

// eslint-disable-next-line no-control-regex -- метки дыр и есть управляющие знаки \0 и \1
const HOLES = /\u0000[^\u0001]*\u0001/g;

/** Слово → путь: значение `--x=`, без `@`, `file://`, `~`, путей MSYS (`/c/…`). */
function asPath(text: string, home: string, os: Os): string {
  let t = text;
  const option = /^-{1,2}[^=\s]*=(.*)$/s.exec(t);
  if (option) t = option[1] as string;
  const assignment = /^[A-Za-z_][A-Za-z0-9_]*=(.*)$/s.exec(t);
  if (assignment) t = assignment[1] as string;
  t = t.replace(/^@/, '').replace(/^file:\/\//i, '');
  if (/^~(?=[\\/]|$)/.test(t)) t = home + t.slice(1);
  if (os === 'win32') {
    t = t.replace(/^\/([A-Za-z]:)/, '$1');
    // `/c/Users/…` Git Bash, `/cygdrive/c/…`, `/mnt/c/…`; голое `/c` — ключ `cmd /c`, не диск.
    const msys = /^\/(?:cygdrive\/|mnt\/)?([A-Za-z])(?=\/)/.exec(t);
    if (msys) t = `${msys[1]}:${t.slice(msys[0].length)}`;
  }
  return t;
}

/**
 * Текст пути в слове-опции; `null` — опция без значения. `--x=v` и присваивание снимает `asPath`.
 * PowerShell пишет значение через двоеточие (`-Path:.claude/x`) — оно судится всеми судьями.
 * Значение короткой опции вплотную (`sort -o.claude/x`, `tar -C.claude`) судит только суд записи:
 * у него предок не считается, и хвост связки флагов (`-rf` → `f`) ни с чем не совпадёт, а суду
 * дома ядра `awk -F/` назвал бы корень диска.
 */
function optionValues(text: string, descendantsOnly: boolean): string[] {
  if (!text.startsWith('-') || text.includes('=')) return [text];
  const out: string[] = [];
  const colon = /^-[A-Za-z][\w-]*:(.+)$/s.exec(text);
  if (colon) out.push(colon[1] as string);
  // `-oC:\x` — и короткая опция с путём диска: судятся оба прочтения.
  const short = descendantsOnly && !text.startsWith('--') ? /^-[A-Za-z0-9](.+)$/s.exec(text) : null;
  if (short) out.push(short[1] as string);
  return out;
}

/**
 * Доля или устройство Windows: `\\host\share…`, `\\?\…`, `\\.\…` (и через `/`). Голое `//`
 * (`grep "// TODO"`) и `\\bfoo` (регулярное выражение) — не пути: имени доли в них нет.
 */
const SHARE_SHAPE = /^[\\/]{2}(?:[?.][\\/]|[^\\/\s]+[\\/][^\\/\s]+)/;

/**
 * Путь слова в той форме, что и цель read/edit (H7): `\\localhost\C$\…`, `\\?\C:\…`, поток,
 * хвостовая точка → `C:\…`. Несводимое без формы доли остаётся как написано — это не путь.
 */
function foldWord(p: string, os: Os): string {
  if (os !== 'win32') return p;
  const canon = canonicalTarget(p, os);
  return 'path' in canon ? canon.path : p;
}

/** Слово — доля или устройство, которое сложить в путь диска нельзя: с путём платформы не сравнить. */
function unfoldableShare(p: string, os: Os): boolean {
  if (os !== 'win32' || !SHARE_SHAPE.test(p)) return false;
  return isOpaque(p) || 'refuse' in canonicalTarget(p, os);
}

/**
 * Слово названо отказом потому, что это доля или устройство Windows, которое в путь диска не
 * сложить (`unfoldableShare`), а не потому, что оно в доме ядра: у отказа разные причины и разные
 * следующие шаги.
 */
export function namesUnfoldableShare(word: string, home: string): boolean {
  const os = currentOs();
  return optionValues(word, true).some((value) => unfoldableShare(asPath(value, home, os), os));
}

/** Последние сегменты путей суда, со сложенным регистром там, где ОС его не различает. */
function closedNames(platformPaths: readonly string[], os: Os): string[] {
  return platformPaths.map((p) => {
    const name = path.basename(p.replace(/\\/g, '/'));
    return os === 'linux' ? name : name.toLowerCase();
  });
}

function isRoot(p: string, os: Os): boolean {
  return os === 'win32' ? /^([A-Za-z]:)?[\\/]+$/.test(p) || /^[A-Za-z]:$/.test(p) : /^\/+$/.test(p);
}

/** Сегменты пути со сложенным регистром там, где ОС его не различает. */
function segments(p: string, os: Os): string[] {
  const folded = os === 'linux' ? p : p.toLowerCase();
  return folded.split(/[\\/]+/).filter((s) => s !== '' && s !== '.');
}

/**
 * Путь без буквы диска (`\x`, `/x`, `\*`; не `\\server`): на Windows `path.isAbsolute` истинно, но
 * корень он получает от диска каталога оболочки, не от диска процесса ядра. Копия на рабочем томе
 * при ядре на другом диске иначе судится по чужому корню. Возвращает записи по диску каждой базы
 * (копии и каталогов после `cd`); `null` — путь с диском, доля или не Windows.
 */
function driveVariants(p: string, bases: readonly string[], os: Os): string[] | null {
  if (os !== 'win32' || !/^[\\/](?![\\/])/.test(p.replace(HOLES, 'x'))) return null;
  const drives = new Set<string>();
  for (const base of bases) {
    const drive = /^[A-Za-z]:/.exec(base)?.[0];
    if (drive !== undefined) drives.add(drive.toUpperCase());
  }
  return drives.size === 0 ? null : [...drives].map((drive) => `${drive}${p}`);
}

function slashKey(p: string, os: Os, keyOf: (value: string) => string): string {
  const key = keyOf(p).replace(/\\/g, '/');
  return os === 'linux' ? key : key.toLowerCase();
}

/**
 * Мера суда записи (`descendantsOnly`) для слова с дырой: имена закрытых каталогов (последние
 * сегменты путей суда) и ключи самих путей — для буквального каталога перед дырой.
 */
interface ClosedScope {
  names: readonly string[];
  /** `segmentNames` со сложенным регистром: закрыты на любой глубине, буквой или маской (`.g?t`). */
  segments: readonly string[];
  platformKeys: readonly string[];
  keyOf: (value: string) => string;
}

/** Файлы, ради которых каталог закрыт: настройки CLI и хуки (`.claude`, `.qwen`, `.git/hooks`). */
const CLOSED_CHILD = /^(?:settings.*\.json|hooks)$/i;

/**
 * Суд записи по дыре (F-03), сверх срезов `opaqueHit`: дыра может быть любым каталогом, `..`
 * в том числе, — что стоит за ней буквально, решает. Закрытое имя после дыры (`$D/.claude/…`),
 * файл настроек или `hooks` сразу за дырой, которая может быть закрытым именем (`$D/settings.local.json`),
 * дыра целым сегментом сразу под буквальным каталогом-предком закрытого (`<копия>/$X`, `./*`).
 * Слово, которое начинается с дыры, предка не называет (`$TMP/out.txt`, `*`): его каталог не виден.
 * Исключение — маска в начале цели удаления: её судят и под текущим каталогом (`valueHit`).
 */
function holeWriteHit(parts: readonly string[], os: Os, scope: ClosedScope): boolean {
  const fold = (s: string) => (os === 'linux' ? s : s.toLowerCase());
  const first = parts.findIndex((s) => s.includes('\u0000'));
  if (first < 0) return false;
  for (const part of parts) {
    const seg = fold(part);
    if (seg.replace(HOLES, '') === '') continue;
    const re = wordPattern(seg);
    if (scope.segments.some((name) => re.test(name))) return true;
  }
  for (let j = first + 1; j < parts.length; j++) {
    const seg = fold(parts[j] as string);
    if (seg.includes('\u0000')) continue;
    if (scope.names.includes(seg)) return true;
    const parent = parts[j - 1] as string;
    if (CLOSED_CHILD.test(seg) && parent.includes('\u0000')) {
      const re = wordPattern(fold(parent));
      if (scope.names.some((name) => re.test(name))) return true;
    }
  }
  const gap = parts[first] as string;
  if (first === 0 || gap.replace(HOLES, '') !== '') return false;
  const dir = parts.slice(0, first).join('/');
  if (!path.isAbsolute(`${dir}/`)) return false;
  const dirKey = scope.keyOf(path.resolve(`${dir}/`));
  return scope.platformKeys.some((key) => isInsideKey(dirKey, key, os));
}

/** Срезы по `/`, чей последний сегмент содержит буквальный знак: каждый может быть путём платформы. */
function opaqueHit(
  candidate: string,
  keys: readonly string[],
  os: Os,
  scope: ClosedScope | null = null,
): boolean {
  // `./*` и `a//b` — тот же каталог: точка и пустой сегмент срезам не мешают.
  const parts = candidate
    .replace(/\\/g, '/')
    .split('/')
    .filter((s, i) => s !== '.' && (s !== '' || i === 0));
  for (let k = 1; k <= parts.length; k++) {
    const last = parts[k - 1] as string;
    if (last.replace(HOLES, '') === '') continue;
    const cut = parts.slice(0, k).join('/');
    const re = wordPattern(os === 'linux' ? cut : cut.toLowerCase());
    if (keys.some((key) => re.test(key))) return true;
  }
  if (scope !== null) return holeWriteHit(parts, os, scope);
  // Буквальный каталог перед дырой — предок пути платформы: маска дойдёт до него.
  const literal = candidate.replace(/\\/g, '/').split('\u0000')[0] as string;
  const dir = literal.slice(0, literal.lastIndexOf('/') + 1);
  if (dir === '' || !path.isAbsolute(dir)) return false;
  const folded = os === 'linux' ? dir : dir.toLowerCase();
  return keys.some((key) => `${key}/`.startsWith(folded));
}

function wordHit(
  word: ExecWord,
  bases: readonly string[],
  analysis: ExecAnalysis,
  ctx: ExecPathContext,
  os: Os,
  keys: readonly string[],
  platformKeys: readonly string[],
  keyOf: (value: string) => string,
): boolean {
  if (isProcessSubstitution(word.text)) return false;
  // Образец исключения или поиска не цель записи: `--exclude-dir=.git` каталог не трогает; операнд
  // встроенной команды cmd без записи (`cd x; grep … --exclude-dir=.git`, чтение cmd не режет по `;`) — тоже.
  if (ctx.descendantsOnly && (word.pattern || word.inert)) return false;
  return optionValues(word.text, ctx.descendantsOnly === true).some((value) =>
    valueHit(word, value, bases, analysis, ctx, os, keys, platformKeys, keyOf),
  );
}

/** Путь `value` из слова `word` называет путь платформы (или его предка). */
function valueHit(
  word: ExecWord,
  value: string,
  bases: readonly string[],
  analysis: ExecAnalysis,
  ctx: ExecPathContext,
  os: Os,
  keys: readonly string[],
  platformKeys: readonly string[],
  keyOf: (value: string) => string,
): boolean {
  const p = asPath(value, ctx.home, os);
  if (p === '') return false;
  // Цель перенаправления — запись, чья бы ни была голова (`echo x > .clau*/…`, F-03); место, куда
  // ляжет источник копирования, — тоже (F-04).
  const textOnly =
    !word.redirect &&
    !word.landing &&
    !word.ancestor &&
    (TEXT_HEADS.has(word.head) ||
      (isRoot(p, os) &&
        (word.prev.startsWith('-') || value !== word.text || /^[A-Za-z_]\w*=/.test(word.text))));
  // Чужая доля может оказаться этим же диском по имени в сети, доля с дырой — чем угодно:
  // несводимое — отказ (06 §Session permissions), даже у текстовой команды.
  if (unfoldableShare(p, os)) return true;
  const onDrives = driveVariants(p, bases, os);
  const scope: ClosedScope | null = ctx.descendantsOnly
    ? {
        names: [...closedNames(ctx.platformPaths, os), ...closedNames(ctx.segmentNames ?? [], os)],
        segments: closedNames(ctx.segmentNames ?? [], os),
        platformKeys,
        keyOf,
      }
    : null;
  if (isOpaque(p)) {
    if (textOnly) return false;
    const absolute = path.isAbsolute(p.replace(HOLES, 'x')) || p.startsWith('\u0000');
    const candidates = onDrives ?? (absolute ? [p] : bases.map((b) => `${b}/${p}`));
    if (!absolute && analysis.cwdUnknown) candidates.push(`${hole()}/${p}`);
    // Маска в начале цели удаления (`rm -rf *`) раскрывается в текущем каталоге: она судится и
    // под ним. Переменная, вывод команды или раскрытие параметра в начале (`"$OUT"`, `$(mktemp -d)`,
    // `${TMPDIR:-/tmp}/x`) может быть любым путём — предел суда (P04); дыра без тега по-прежнему маска.
    if (word.ancestor && p.startsWith('\u0000') && !startsWithValue(p)) {
      candidates.push(...bases.map((b) => `${b}/${p}`));
    }
    return candidates.some((c) => opaqueHit(c, keys, os, scope));
  }
  // `cd $X && echo x > settings.local.json`: каталог невидим — путь судится как `<дыра>/путь`.
  if (scope !== null && !textOnly && !path.isAbsolute(p) && analysis.cwdUnknown) {
    if (opaqueHit(`${hole()}/${p}`, keys, os, scope)) return true;
  }
  const targets = (
    onDrives ?? (path.isAbsolute(p) ? [p] : bases.map((b) => path.resolve(b, p)))
  ).map((t) => foldWord(t, os));
  const copyKey = scope !== null && scope.segments.length > 0 ? keyOf(ctx.copyRoot) : null;
  for (const target of targets) {
    const targetKey = keyOf(target);
    if (copyKey !== null && scope !== null && isInsideKey(copyKey, targetKey, os)) {
      // `vendor/lib/.git/hooks/…`: закрытый сегмент под копией на любой глубине (F-31).
      const rel = path.relative(copyKey, targetKey).split(/[\\/]+/);
      if (rel.some((s) => scope.segments.includes(os === 'linux' ? s : s.toLowerCase()))) {
        return true;
      }
    }
    for (const platformKey of platformKeys) {
      if (isInsideKey(platformKey, targetKey, os)) return true;
      // Предок — цель поиска или чтения; суду записи — только у рекурсивного удаления или переноса
      // (`rm -rf .` уносит и `.claude`), не у `rg x .`.
      const ancestorCounts = !ctx.descendantsOnly || word.ancestor === true;
      if (!textOnly && ancestorCounts && isInsideKey(targetKey, platformKey, os)) return true;
    }
  }
  if (!path.isAbsolute(p) && analysis.cwdUnknown) {
    // `cd $X && cat .agentdeck/token`: начало пути совпадает с хвостом пути платформы.
    const word = segments(p, os);
    if (word[0] === '..') return false;
    for (const platform of ctx.platformPaths) {
      const tail = segments(platform, os);
      for (let k = 1; k <= Math.min(word.length, tail.length); k++) {
        if (tail.slice(-k).join('/') === word.slice(0, k).join('/')) return true;
      }
    }
  }
  return false;
}

/**
 * Команда называет хоть какой-то путь: цель перенаправления, место копии, операнд или значение
 * опции (`--x=v`, `-X:v`). Голова команды и голая опция (`-v`, `--version`, `-rf`) — не пути.
 */
export function namesSomePath(analysis: ExecAnalysis): boolean {
  return analysis.words.some((word) => {
    if (word.redirect || word.landing) return true;
    if (word.prev === '' || word.pattern) return false;
    if (!word.text.startsWith('-')) return true;
    return equalsOption(word.text) !== null || colonOption(word.text) !== null;
  });
}

/** Слово команды, которое называет путь платформы (или его предка); `null` — таких нет. */
export function execPlatformPath(analysis: ExecAnalysis, ctx: ExecPathContext): string | null {
  if (ctx.platformPaths.length === 0) return null;
  const os = currentOs();
  // Чтения диска под ключами — раз на путь за команду: у слов общие предки (копия, базы).
  const keyOf = createPathKeyer(os);
  const keys = ctx.platformPaths.map((p) => slashKey(p, os, keyOf));
  // Ключи путей платформы — раз на команду, не на каждое слово × каждую базу (isInsideKey).
  const platformKeys = ctx.platformPaths.map((p) => keyOf(p));
  const bases = [ctx.copyRoot];
  for (const cwd of analysis.cwds) {
    const p = asPath(cwd, ctx.home, os);
    bases.push(foldWord(path.isAbsolute(p) ? p : path.resolve(ctx.copyRoot, p), os));
  }
  for (const word of analysis.words) {
    if (wordHit(word, bases, analysis, ctx, os, keys, platformKeys, keyOf)) return word.text;
  }
  return null;
}
