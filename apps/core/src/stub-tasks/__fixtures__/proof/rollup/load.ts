import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { readJournalLines } from '../../../../journal/read-lines.ts';
import type {
  LegName,
  LoadedRun,
  LocalLeg,
  ReadLines,
  RollupInput,
  RunJson,
} from './rollup.types.ts';

/**
 * Каталоги прогонов для сводки: замороженный эталон (`MANIFEST.json`, план §6), каталог плеча
 * (`.agent/proof-runs/<arm>/<task>-<stamp>/`) или один прогон. В плече на задачу берётся ОДИН
 * прогон — самый поздний читаемый (R3, `loadRuns`); прежние считаются вытесненными и в числа не
 * идут. Прогон, чей `run.json` не читается или без задачи библиотеки, называется ошибкой и
 * пропускается — сводку он не роняет.
 */

/** Читатель ядра: цепочка хешей и схема проверены, порванный хвост пропущен. */
export const readCoreJournal: ReadLines = (dir, taskId) => readJournalLines(dir, taskId).lines;

/**
 * Локальный путь в тексте ошибки узнаётся по форме, а не по списку корней. Windows: диск (и с
 * приставкой длинного пути `\\?\`, и `file:///`), UNC. Unix: абсолютный токен `/a/b…`, не
 * приклеенный к слову, числу или адресу (`grant/lease`, `1/2`, `https://…/a` не трогаются) и не
 * после метода HTTP (`GET /v1/…` — адрес API). Путём он считается, если в нём от трёх имён, или
 * последнее имя с расширением, или это диск MSYS (`/c/…`), или известный корень (`/home/u`,
 * `/tmp/x` — два имени без расширения); `/v1/messages` и `(см. /s/)` остаются текстом. Пробел или
 * апостроф внутри имени путь не обрывает, если дальше в том же слове ещё есть разделитель или
 * слово — имя файла с расширением, которым путь кончается. Предел: папка с пробелом в КОНЦЕ пути
 * без расширения оставляет слово после пробела (`C:\work\my folder` → `<путь> folder`) — диск,
 * пользователь и папки уходят всегда. Сводка уходит в общий пакет эталона — путь машины в неё не
 * попадает.
 */
const ROOTS = new Set(
  'home|tmp|Users|var|private|root|work|mnt|opt|srv|etc|usr|data|Volumes|media|run'.split('|'),
);
const STOP = String.raw`\s"':`;
const TAIL = String.raw`(?:[^${STOP}]|[ '](?=[^${STOP}]*[\\/])|[ '](?=[^${STOP}\\/]*\.[A-Za-z0-9]{1,8}(?![^${STOP}])))*`;
const WIN = String.raw`(?:file:\/\/\/?)?(?:(?:\\\\\?\\)?(?<![A-Za-z])[A-Za-z]:[\\/]|\\\\[^\\\s]+\\)`;
const HTTP = 'GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS';
const UNIX = String.raw`(?:file:\/\/|(?<![\w.~\/\\-])(?<!\b(?:${HTTP}) ))\/(?=[^${STOP}\/\\])`;
const ABS = new RegExp(`(${WIN}${TAIL})|(${UNIX}${TAIL})`, 'g');

/** Абсолютный токен Unix — путь машины, а не адрес API или дробь (правило — выше). */
function unixPath(token: string): boolean {
  if (token.startsWith('file:')) return true;
  const segs = token.slice(1).split('/');
  const named = segs.filter(Boolean);
  if (named.length >= 3) return true;
  const msys = /^[A-Za-z]$/.test(segs[0]!) && named.length >= 2;
  if (segs.length >= 2 && (ROOTS.has(segs[0]!) || msys)) return true;
  return /\.[A-Za-z0-9]{1,8}$/.test(named.at(-1) ?? '');
}

/** Текст без локальных путей: ошибки чтения и строки, пришедшие из `run.json` ног. */
export const scrub = (text: string): string =>
  text.replace(ABS, (m: string, win?: string, unix?: string) =>
    win || (unix && unixPath(unix)) ? '<путь>' : m,
  );
export const why = (e: unknown): string => scrub(e instanceof Error ? e.message : String(e));

const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, 'utf8')) as T;

/** `run.json` прогона или текст ошибки (без путей). */
function readRun(dir: string): RunJson | string {
  try {
    const run = readJson<RunJson>(join(dir, 'run.json'));
    if (typeof run?.libraryTask !== 'string' || !run.libraryTask)
      return `${basename(dir)}: в run.json нет задачи библиотеки (libraryTask) — прогон пропущен`;
    return run;
  } catch (e) {
    return `${basename(dir)}: run.json не читается — ${why(e)}; прогон пропущен`;
  }
}

export function loadRunDir(
  dir: string,
  run: RunJson,
  read: ReadLines = readCoreJournal,
): LoadedRun {
  const errors: string[] = [];
  const name = basename(dir);
  let parent: readonly JournalLine[] | null = null;
  try {
    const lines = existsSync(join(dir, 'task')) ? read(join(dir, 'task'), run.coreTaskId) : [];
    // Читатель ядра на отсутствующий файл отдаёт пустой список — это тоже «нет журнала».
    parent = lines.length > 0 ? lines : null;
    if (!parent) errors.push(`${name}: нет журнала задачи — прогон вне чисел`);
  } catch (e) {
    errors.push(`${name}: журнал задачи не читается — ${why(e)}; прогон вне чисел`);
  }
  const children: (readonly JournalLine[])[] = [];
  const kidsDir = join(dir, 'children');
  for (const id of existsSync(kidsDir) ? readdirSync(kidsDir).sort() : []) {
    try {
      // Как у родителя: пустой список — журнала нет, и неполная задача в числа не идёт.
      const lines = read(join(kidsDir, id), id);
      if (lines.length > 0) children.push(lines);
      else errors.push(`${name}: нет журнала ребёнка ${id} — прогон вне чисел`);
    } catch (e) {
      errors.push(`${name}: журнал ребёнка ${id} не читается — ${why(e)}; прогон вне чисел`);
    }
  }
  return { name, run, parent, children, errors };
}

interface Manifest {
  arm?: string;
  runs?: { runDir: string }[];
}

type Found = { dir: string; run: RunJson };

export interface Discovered {
  input: Omit<
    RollupInput,
    'runs' | 'treeShas' | 'legTreeShas' | 'uncounted' | 'legUncounted' | 'legReplaced'
  >;
  runs: Found[];
  /** Плечо: прежние прогоны задачи, от позднего к раннему — запас, если журнал позднего не читается. */
  earlier: Map<string, Found[]>;
  errors: string[];
}

export function discoverRunDirs(dir: string): Discovered {
  const errors: string[] = [];
  const earlier = new Map<string, Found[]>();
  const keep = (sub: string): Found[] => {
    const run = readRun(sub);
    if (typeof run === 'string') {
      errors.push(run);
      return [];
    }
    return [{ dir: sub, run }];
  };
  if (existsSync(join(dir, 'MANIFEST.json'))) {
    const m = readJson<Manifest>(join(dir, 'MANIFEST.json'));
    return {
      input: { kind: 'frozen', arm: m.arm ?? null, superseded: 0, replaced: 0 },
      runs: (m.runs ?? []).flatMap((r) => keep(join(dir, r.runDir))),
      earlier,
      errors,
    };
  }
  if (existsSync(join(dir, 'run.json')))
    return {
      input: { kind: 'run', arm: null, superseded: 0, replaced: 0 },
      runs: keep(dir),
      earlier,
      errors,
    };
  const byTask = new Map<string, (Found & { at: number; name: string })[]>();
  let total = 0;
  for (const name of readdirSync(dir).sort()) {
    const sub = join(dir, name);
    if (!statSync(sub).isDirectory() || !existsSync(join(sub, 'run.json'))) continue;
    total += 1;
    for (const found of keep(sub)) {
      const list = byTask.get(found.run.libraryTask) ?? [];
      list.push({ ...found, at: found.run.startedAt ?? 0, name });
      byTask.set(found.run.libraryTask, list);
    }
  }
  const runs: Found[] = [];
  for (const [task, list] of byTask) {
    // От позднего к раннему; при равном startedAt поздним считается большее имя каталога.
    list.sort((a, b) => b.at - a.at || b.name.localeCompare(a.name));
    const [head, ...rest] = list.map(({ dir: d, run }) => ({ dir: d, run }));
    runs.push(head!);
    earlier.set(task, rest);
  }
  return {
    input: {
      kind: 'arm',
      arm: basename(dir),
      superseded: total - runs.length - errors.length,
      replaced: 0,
    },
    runs,
    earlier,
    errors,
  };
}

/**
 * Прогоны каталога. В плече на задачу — самый поздний ЧИТАЕМЫЙ прогон: КАЖДЫЙ более поздний с
 * непрочитанным журналом (родителя или ребёнка) называется ошибкой и считается в `replaced`,
 * вместо них берётся прежний, как и при битом `run.json`, — упавший перезапуск не выталкивает
 * честный прогон. Читаемого нет — поздний остаётся в таблице вне чисел, прежние — вытесненные.
 */
export function loadRuns(dir: string, read: ReadLines = readCoreJournal) {
  const found = discoverRunDirs(dir);
  const errors = [...found.errors];
  let replaced = 0;
  const runs = found.runs
    .map((r) => {
      const latest = loadRunDir(r.dir, r.run, read);
      if (latest.errors.length === 0) return latest;
      const skipped = [latest];
      for (const e of found.earlier.get(r.run.libraryTask) ?? []) {
        const older = loadRunDir(e.dir, e.run, read);
        if (older.errors.length > 0) {
          skipped.push(older);
          continue;
        }
        replaced += skipped.length;
        for (const s of skipped)
          errors.push(...s.errors, `${s.name}: вместо него взят прежний прогон ${older.name}`);
        return older;
      }
      return latest;
    })
    .sort(
      (a, b) => a.run.libraryTask.localeCompare(b.run.libraryTask) || a.name.localeCompare(b.name),
    );
  return {
    input: { ...found.input, superseded: found.input.superseded - replaced, replaced },
    runs,
    errors,
  };
}

/**
 * Нога P7 (solo/fallback/noise): прогоны по тому же правилу, что и плечо; ошибки — с именем ноги,
 * число замен (`replaced`) — для своей строки в md, а не только в списке ошибок.
 */
export function loadLeg(name: LegName, dir: string, read: ReadLines = readCoreJournal) {
  const loaded = loadRuns(dir, read);
  return {
    runs: loaded.runs,
    replaced: loaded.input.replaced,
    errors: loaded.errors.map((e) => `нога ${name}: ${e}`),
  };
}

/**
 * Нога P11 (`proof-run.mjs --local`): блок `local` в `run.json` каждого прогона плеча
 * `local`/`local-dry` — опросы `/slots` (`slots`) и свежесть ленты этапа (`feed`).
 */
export function localLegOf(dir: string): LocalLeg {
  const found = discoverRunDirs(dir);
  return {
    runs: found.runs
      .map(({ dir: d, run }) => {
        const local = (run as RunJson & { local?: Record<string, unknown> }).local ?? null;
        return {
          name: basename(d),
          mode: typeof local?.mode === 'string' ? local.mode : null,
          slots: (local?.slots ?? null) as LocalLeg['runs'][number]['slots'],
          feed: (local?.feed ?? null) as LocalLeg['runs'][number]['feed'],
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name)),
    errors: found.errors,
  };
}
