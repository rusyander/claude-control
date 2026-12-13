import { createHash, randomBytes } from 'node:crypto';
import {
  access,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { isFsyncUnsupported } from '../../../lib/safe-io/safe-io.ts';

/**
 * Память разбора: что обход вынул из каждого транскрипта, на диске. Холодный
 * обход читает и парсит десятки гигабайт (~10 мс на мегабайт), а менялся с
 * прошлого раза только хвост нескольких живых сессий — остальное берётся из
 * памяти, как есть.
 *
 * Хранятся ТОКЕНЫ, не деньги: цену считает обход при сборке отчёта (по тарифам и
 * по моменту записи), поэтому смена прайса или своих тарифов не требует нового
 * разбора. Хранится не период, а весь файл: любой период — то же содержимое,
 * отфильтрованное по метке времени ответа.
 *
 * Ключ — путь + размер + время изменения. Память другой версии формата, битая
 * или недописанная читается как отсутствие: файл разбирается заново и память
 * переписывается целиком (временный файл и переименование, читатель не видит
 * полузаписанного).
 */

/**
 * Версия формата памяти. Любая правка того, что в ней лежит, или того, как это
 * читается из транскрипта, поднимает её — каталог старой версии игнорируется и
 * при первом же обходе удаляется.
 */
export const MEMO_VERSION = 1;

/** Один учтённый ответ модели вместе с границами метки времени его строк. */
export interface Answer {
  /** Метка времени строки, которая победила среди повторов ответа, как в файле. */
  stamp: string;
  model: string;
  /** Проект сессии: cwd первой записи файла (или `unknown`). */
  cwd: string;
  /** `undefined` — у записи нет номера сессии: ключом служит имя файла. */
  sessionId: string | undefined;
  branch: string | null | undefined;
  input: number;
  output: number;
  cacheRead: number;
  /** Общий объём записи кэша — как его считает `cacheCreationTokens`. */
  cacheCreation: number;
  /** Часовая доля записи кэша. */
  cache1h: number;
  /**
   * На сколько миллисекунд ПЕРЕД меткой победителя начинается самая ранняя строка
   * этого ответа и на сколько после неё кончается самая поздняя. Ответ — несколько
   * строк (блок на строку), и граница периода, упавшая между ними, меняет и то,
   * какая строка победит, и порядок учёта: такой ответ разбирается заново.
   */
  before: number;
  after: number;
}

/** Вызов инструмента: число считается по метке времени строки. */
export interface ToolCall {
  time: number;
  sessionId: string | undefined;
  name: string;
}

/** Всё, что отчёту нужно от одного файла. */
export interface FileFacts {
  /** Заголовки разговоров: ключ сессии → заголовок (побеждает последний). */
  titles: Array<[string, string]>;
  /** По порядку строк файла: порядок вставки влияет на ничьи в «Топе инструментов». */
  tools: ToolCall[];
  /** В порядке учёта: ответы без номеров по строкам, затем ответы по первой строке. */
  answers: Answer[];
}

/** Файл транскрипта, как его видит обход. */
export interface TranscriptFile {
  path: string;
  mtimeMs: number;
  size: number;
}

/** Нет значения / значение `null` в таблице строк. */
const NONE = -1;
const NULL = -2;

/** Строка ответа: числа и индексы в таблице строк, без ключей — так файл втрое короче. */
type AnswerRow = [
  stamp: string,
  model: number,
  cwd: number,
  sessionId: number,
  branch: number,
  input: number,
  output: number,
  cacheRead: number,
  cacheCreation: number,
  cache1h: number,
  before: number,
  after: number,
];

type ToolRow = [time: number, sessionId: number, name: number];

/** Файл памяти одного транскрипта. */
interface FileMemo {
  v: number;
  path: string;
  size: number;
  mtimeMs: number;
  strings: string[];
  titles: Array<[string, string]>;
  answers: AnswerRow[];
  tools: ToolRow[];
}

function encode(file: TranscriptFile, facts: FileFacts): FileMemo {
  const strings: string[] = [];
  const indexOf = new Map<string, number>();
  const intern = (value: string | null | undefined): number => {
    if (value === undefined) return NONE;
    if (value === null) return NULL;
    let index = indexOf.get(value);
    if (index === undefined) {
      index = strings.length;
      strings.push(value);
      indexOf.set(value, index);
    }
    return index;
  };
  return {
    v: MEMO_VERSION,
    path: file.path,
    size: file.size,
    mtimeMs: file.mtimeMs,
    strings,
    titles: facts.titles,
    answers: facts.answers.map((a) => [
      a.stamp,
      intern(a.model),
      intern(a.cwd),
      intern(a.sessionId),
      intern(a.branch),
      a.input,
      a.output,
      a.cacheRead,
      a.cacheCreation,
      a.cache1h,
      a.before,
      a.after,
    ]),
    tools: facts.tools.map((t) => [t.time, intern(t.sessionId), intern(t.name)]),
  };
}

const isInt = (value: unknown): value is number => Number.isInteger(value);
const isNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

/**
 * Память, прочитанная с диска, — чужой для кода файл: правка руками, обрыв записи
 * на старой версии, другая программа. Проверяется форма каждой строки и каждый
 * индекс в таблице строк; любое расхождение — память не годится, а не падение
 * отчёта на `undefined.replace`.
 */
function decode(raw: unknown, file: TranscriptFile): FileFacts | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const memo = raw as Partial<FileMemo>;
  if (memo.v !== MEMO_VERSION) return undefined;
  if (memo.path !== file.path || memo.size !== file.size || memo.mtimeMs !== file.mtimeMs)
    return undefined;
  const { strings, titles, answers, tools } = memo;
  if (!Array.isArray(strings) || !Array.isArray(titles)) return undefined;
  if (!Array.isArray(answers) || !Array.isArray(tools)) return undefined;
  if (!strings.every((s) => typeof s === 'string')) return undefined;

  const at = (index: unknown, allowNull: boolean): string | null | undefined | 'bad' => {
    if (!isInt(index)) return 'bad';
    if (index === NONE) return undefined;
    if (index === NULL) return allowNull ? null : 'bad';
    return index >= 0 && index < strings.length ? strings[index] : 'bad';
  };

  const factTitles: Array<[string, string]> = [];
  for (const row of titles) {
    if (!Array.isArray(row) || typeof row[0] !== 'string' || typeof row[1] !== 'string')
      return undefined;
    factTitles.push([row[0], row[1]]);
  }

  const factTools: ToolCall[] = [];
  for (const row of tools) {
    if (!Array.isArray(row) || row.length !== 3 || !isNumber(row[0])) return undefined;
    const sessionId = at(row[1], false);
    const name = at(row[2], false);
    if (sessionId === 'bad' || sessionId === null) return undefined;
    if (typeof name !== 'string') return undefined;
    factTools.push({ time: row[0], sessionId, name });
  }

  const factAnswers: Answer[] = [];
  for (const row of answers) {
    if (!Array.isArray(row) || row.length !== 12 || typeof row[0] !== 'string') return undefined;
    const model = at(row[1], false);
    const cwd = at(row[2], false);
    const sessionId = at(row[3], false);
    const branch = at(row[4], true);
    if (typeof model !== 'string' || typeof cwd !== 'string') return undefined;
    if (sessionId === 'bad' || sessionId === null || branch === 'bad') return undefined;
    for (let i = 5; i < 12; i += 1) if (!isNumber(row[i])) return undefined;
    factAnswers.push({
      stamp: row[0],
      model,
      cwd,
      sessionId,
      branch,
      input: row[5] as number,
      output: row[6] as number,
      cacheRead: row[7] as number,
      cacheCreation: row[8] as number,
      cache1h: row[9] as number,
      before: row[10] as number,
      after: row[11] as number,
    });
  }
  return { titles: factTitles, tools: factTools, answers: factAnswers };
}

export interface MemoStore {
  /** Память файла или `undefined`: нет, чужая версия, файл изменился, повреждена. */
  load(file: TranscriptFile): Promise<FileFacts | undefined>;
  /**
   * Записать память файла; неудача записи — не ошибка обхода, это только кэш.
   * Запись идёт в фоне (несколько файлов сразу: на Windows каждая запись — это
   * миллисекунды антивируса, а их тысячи); дожидается записей `flush`.
   */
  save(file: TranscriptFile, facts: FileFacts): Promise<void>;
  /** Дождаться всех начатых записей. */
  flush(): Promise<void>;
  /** Есть ли память под текущий ключ файла (без чтения и проверки содержимого). */
  has(file: TranscriptFile): Promise<boolean>;
  /**
   * Убрать память файлов, которых больше нет, прежних состояний живых файлов, каталоги
   * прежних версий и каталоги других источников и путей, которыми месяц не пользовались.
   */
  prune(live: Iterable<TranscriptFile>): Promise<void>;
}

const hash = (value: string): string => createHash('sha1').update(value).digest('hex');

/** Каталог памяти одного источника (Claude `projects/` или дома чужого CLI). */
export function memoNamespace(kind: string, roots: string[]): string {
  return `${kind}-${hash(roots.join('\n')).slice(0, 12)}`;
}

/** Не ждём вечно временный файл брошенной записи: старше часа — мусор. */
const STALE_TMP_MS = 60 * 60 * 1000;

/** Сколько записей памяти идёт одновременно. */
const SAVE_CONCURRENCY = 8;

/** Метка «каталогом пользовались»: каждый обход обновляет её у своего каталога. */
const USED_MARK = '.used';

/**
 * Каталог другого источника или прежнего пути проектов, которым месяц не пользовались,
 * больше не нужен. Срок общий для каталогов источников и версий: чужой каталог, которым
 * пользуются (второй источник, панель другой версии), остаётся.
 */
const UNUSED_MS = 30 * 24 * 60 * 60 * 1000;

async function lastUsedMs(path: string): Promise<number> {
  const mark = await stat(join(path, USED_MARK)).catch(() => undefined);
  const info = mark ?? (await stat(path).catch(() => undefined));
  return info ? info.mtimeMs : Infinity;
}

/**
 * Уборка каталога памяти целиком: версии формата старше нашей уходят сразу, версии
 * новее нашей (панель новее) и каталоги других источников — когда ими месяц не пользовались.
 * Свой каталог не трогается.
 */
async function removeUnused(memoDir: string, own: string): Promise<void> {
  const expired = async (path: string): Promise<boolean> =>
    Date.now() - (await lastUsedMs(path)) > UNUSED_MS;
  for (const name of await readdir(memoDir).catch(() => [])) {
    const version = /^v(\d+)$/.exec(name);
    if (!version) continue;
    const root = join(memoDir, name);
    if (Number(version[1]) < MEMO_VERSION) {
      await rm(root, { recursive: true, force: true });
      continue;
    }
    const namespaces = await readdir(root).catch(() => []);
    if (Number(version[1]) > MEMO_VERSION) {
      let used = false;
      for (const namespace of namespaces) used ||= !(await expired(join(root, namespace)));
      if (!used) await rm(root, { recursive: true, force: true });
      continue;
    }
    for (const namespace of namespaces) {
      const path = join(root, namespace);
      if (path !== own && (await expired(path))) await rm(path, { recursive: true, force: true });
    }
  }
}

export function openMemoStore(memoDir: string, namespace: string): MemoStore {
  const versionDir = join(memoDir, `v${MEMO_VERSION}`);
  const dir = join(versionDir, namespace);
  // Ключ входит в имя: память прежнего состояния файла не мешает новой, а «есть ли
  // память» — один вызов `access`, без чтения.
  const nameOf = (file: TranscriptFile): string =>
    `${hash(`${file.path}|${file.size}|${file.mtimeMs}`).slice(0, 24)}.json`;
  let dirReady: Promise<unknown> | undefined;
  const writing = new Set<Promise<void>>();

  const write = async (file: TranscriptFile, facts: FileFacts): Promise<void> => {
    const target = join(dir, nameOf(file));
    const temp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      dirReady ??= mkdir(dir, { recursive: true });
      await dirReady;
      // Память — кэш, битый файл пересчитывается (`load`), но данные сбрасываются до переименования
      // так же, как у остальных писателей панели: полный пересчёт гигабайтов транскриптов дорог.
      const handle = await open(temp, 'w');
      try {
        await handle.writeFile(JSON.stringify(encode(file, facts)));
        await handle.sync().catch((error: unknown) => {
          if (!isFsyncUnsupported(error)) throw error;
        });
      } finally {
        await handle.close();
      }
      await rename(temp, target);
    } catch {
      dirReady = undefined;
      await rm(temp, { force: true }).catch(() => undefined);
    }
  };

  return {
    async load(file) {
      let text: string;
      try {
        text = await readFile(join(dir, nameOf(file)), 'utf8');
      } catch {
        return undefined;
      }
      try {
        return decode(JSON.parse(text), file);
      } catch {
        return undefined;
      }
    },

    async save(file, facts) {
      // Место в очереди — единственное, чего ждёт обход: сама запись идёт рядом.
      while (writing.size >= SAVE_CONCURRENCY) await Promise.race(writing);
      const started = write(file, facts).finally(() => writing.delete(started));
      writing.add(started);
    },

    async flush() {
      while (writing.size > 0) await Promise.all([...writing]);
    },

    async has(file) {
      return access(join(dir, nameOf(file))).then(
        () => true,
        () => false,
      );
    },

    async prune(live) {
      try {
        const keep = new Set<string>();
        for (const file of live) keep.add(nameOf(file));
        for (const name of await readdir(dir).catch(() => [])) {
          const dead = name.endsWith('.json') && !keep.has(name);
          let stale = false;
          if (name.endsWith('.tmp')) {
            const info = await stat(join(dir, name)).catch(() => undefined);
            stale = info !== undefined && Date.now() - info.mtimeMs > STALE_TMP_MS;
          }
          if (dead || stale) await rm(join(dir, name), { force: true });
        }
        await writeFile(join(dir, USED_MARK), '').catch(() => undefined);
        await removeUnused(memoDir, dir);
      } catch {
        // уборка — забота о диске, а не о точности отчёта
      }
    },
  };
}
