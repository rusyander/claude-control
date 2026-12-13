import { copyFileSync, existsSync, mkdirSync, mkdtempSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Fact } from '@agentdeck/contracts/core/facts';
import { absent, readFact } from '../../lib/facts/read-fact.ts';
import { READ_CLASSES } from '../../lib/facts/read-classes.ts';
import { removeVerified } from '../safe-io/remove.ts';
import { DEFAULT_RETRY, READ_TRANSIENT_CODES, retryTransient } from '../safe-io/retry.ts';
import type { GitOptions, TreeRev, TreeRow } from './git.types.ts';
import { git } from './run.ts';

/**
 * Строки дерева git для ключа проверки (04:10, D§3.3): `(путь, режим, blob)`. Одна форма для
 * дерева коммита и для рабочей копии — рабочая копия снимается во временный индекс, так что
 * коммит, amend, rebase без правок и другая копия с тем же содержимым дают те же строки.
 */

const TIMEOUT_MS = READ_CLASSES['git.tree'].timeoutMs;
const MODES: ReadonlySet<string> = new Set(['100644', '100755', '120000', '160000']);
const OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/**
 * Вывод `ls-tree -r -z --full-tree`: `<режим> <тип> <oid>\t<путь>\0`. Незнакомый режим или
 * oid — мусор, исключение (читатель факта даст `unknown`, ключ не посчитается — прогон).
 */
export function parseLsTree(out: string): TreeRow[] {
  const rows: TreeRow[] = [];
  for (const rec of out.split('\0')) {
    if (rec === '') continue;
    const tab = rec.indexOf('\t');
    if (tab < 0) throw new Error(`ls-tree garbage: ${rec.slice(0, 80)}`);
    const [mode, type, oid] = rec.slice(0, tab).split(' ');
    const path = rec.slice(tab + 1);
    if (!mode || !MODES.has(mode) || !oid || !OID.test(oid) || path === '')
      throw new Error(`ls-tree garbage: ${rec.slice(0, 80)}`);
    // Подмодуль (gitlink) — указатель на коммит: его смена меняет то, что проверка соберёт.
    if (type !== 'blob' && type !== 'commit')
      throw new Error(`ls-tree garbage type: ${String(type)}`);
    rows.push({ path, mode: mode as TreeRow['mode'], blob: oid });
  }
  // Свой порядок по коду, а не порядок git: формы дерева сравниваются строками, а не по месту.
  rows.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return rows;
}

async function lsTree(
  repo: string,
  tree: string,
  options: GitOptions,
  extraEnv?: Record<string, string>,
): Promise<TreeRow[]> {
  const out = await git(repo, ['ls-tree', '-r', '-z', '--full-tree', tree], {
    ...options,
    timeoutMs: TIMEOUT_MS,
    ...(extraEnv ? { extraEnv } : {}),
  });
  return parseLsTree(out.stdout);
}

/** Дерево ревизии; `null` — ревизии нет (прочитано: git ответил «нет такой»). */
async function revTreeId(repo: string, rev: string, options: GitOptions): Promise<string | null> {
  const out = await git(repo, ['rev-parse', '--verify', '--quiet', `${rev}^{tree}`], {
    ...options,
    timeoutMs: TIMEOUT_MS,
    acceptNonZero: true,
  });
  const id = out.stdout.trim();
  if (out.code === 1 && id === '') return null;
  if (out.code !== 0 || !OID.test(id)) throw new Error(`rev-parse ${rev}: exit ${out.code}`);
  return id;
}

/**
 * Дерево рабочей копии через временный индекс (настоящий индекс не трогается). Затравка —
 * копия настоящего индекса: его кэш stat — `add -A` перечитывает только изменённое, а режим
 * файла (exec-бит при `core.fileMode=false` на Windows) берётся оттуда же, как при коммите.
 * Копия не годится (разделённый индекс, битый файл) — затравка `read-tree HEAD`.
 *
 * Объекты (blob файлов, деревья) пишутся не в хранилище репозитория, а во временный каталог
 * рядом с индексом; настоящее хранилище подключено как дополнительное — только на чтение. Иначе
 * содержимое файлов, спрятанных от git локально (`.env` в глобальном excludesFile), оседало бы
 * висячим blob в `.git/objects` и уезжало с каталогом в резервные копии. `read` исполняется, пока
 * каталог жив: id дерева без объектов ничего не прочтёт.
 */
async function inScratchTree<T>(
  repo: string,
  options: GitOptions,
  local: boolean,
  read: (id: string, objectEnv: Record<string, string>) => Promise<T>,
): Promise<T> {
  const where = await git(
    repo,
    ['rev-parse', '--path-format=absolute', '--git-path', 'index', '--git-path', 'objects'],
    { ...options, timeoutMs: TIMEOUT_MS },
  );
  const [realIndex, realObjects] = where.stdout.split('\n').map((l) => l.replace(/\r$/, ''));
  if (!realIndex || !realObjects) throw new Error('rev-parse --git-path: no index or objects path');
  const dir = mkdtempSync(join(tmpdir(), 'agentdeck-index-'));
  try {
    const objects = join(dir, 'objects');
    mkdirSync(objects);
    const objectEnv = {
      GIT_OBJECT_DIRECTORY: objects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: realObjects,
    };
    let id: string;
    try {
      id = await buildTree(repo, join(dir, 'copy'), realIndex, options, local, objectEnv);
    } catch (error) {
      // Потолок локально исключённых файлов — ответ, а не сбой копии индекса: повтор с нуля
      // удвоил бы цену (весь `add -A` + `ls-files`) и бросил бы то же самое.
      if (error instanceof LocalExcludedCapError) throw error;
      id = await buildTree(repo, join(dir, 'fresh'), null, options, local, objectEnv);
    }
    return await read(id, objectEnv);
  } finally {
    // Временный индекс — ресурс чтения: уходит в любом исходе (P40).
    removeVerified(dir);
  }
}

const FLAG_CHUNK = 100;

/**
 * Флаги затравки, что прячут правку от `add -A` (B1-F04): `assume-unchanged` (тег `ls-files -v`
 * строчной буквой) снимается всегда, `skip-worktree` (`S`/`s`) — только у файла, что есть на
 * диске: отсутствующий в разреженной копии — не удаление, его строка остаётся как в индексе.
 * Снимаются во ВРЕМЕННОМ индексе; настоящий не трогается. Сбой — исключение: затравка тогда
 * `read-tree HEAD` (у неё флагов нет).
 */
async function clearHidingFlags(
  repo: string,
  call: GitOptions & { timeoutMs: number; extraEnv: Record<string, string> },
): Promise<void> {
  const out = await git(repo, ['ls-files', '-v', '-z'], call);
  const assumed: string[] = [];
  const skipped: string[] = [];
  for (const rec of out.stdout.split('\0')) {
    if (rec.length < 3 || rec[1] !== ' ') continue;
    const tag = rec[0] as string;
    const path = rec.slice(2);
    if (tag !== tag.toUpperCase()) assumed.push(path);
    if (tag.toUpperCase() === 'S' && existsSync(join(repo, path))) skipped.push(path);
  }
  for (const [flag, paths] of [
    ['--no-assume-unchanged', assumed],
    ['--no-skip-worktree', skipped],
  ] as const)
    for (let i = 0; i < paths.length; i += FLAG_CHUNK)
      await git(repo, ['update-index', flag, '--', ...paths.slice(i, i + FLAG_CHUNK)], call);
}

/**
 * Сколько локально исключённых файлов дерево ещё снимает; больше — дерево `unknown` (прогон).
 * Те же числа у прокладки захвата (`LOCAL_EXCLUDED_CAP` в `capture-preload.cjs`): её личность
 * дерева и дерево ключа обязаны совпасть, тест сверяет оба.
 */
export const LOCAL_EXCLUDED_CAP = { files: 2000, bytes: 256 * 1024 * 1024 };

/** Каталог зависимостей: его состав задаёт отпечаток инструмента и lock-файл, а не дерево ключа. */
export const LOCAL_EXCLUDED_SKIP_DIR = 'node_modules';

/** Потолок локально исключённых файлов пробит — ответ дерева «ключа нет», а не сбой чтения. */
class LocalExcludedCapError extends Error {}

/**
 * Неотслеживаемые файлы, которые от `add -A` прячут только ЛОКАЛЬНЫЕ исключения —
 * `.git/info/exclude` и `core.excludesFile` (ts-l-03 D7): их нет в содержимом репозитория, но
 * проверка над деревом (`eslint .`) их читает. Модель дописала `.agent/` в info/exclude — красный
 * ключа не видел файла, и его удаление ключ не сдвигало. `.gitignore` остаётся в силе: это
 * содержимое репозитория, его правка и так в ключе. Вложенный репозиторий (`dir/`) не берётся.
 * `node_modules` не берётся: когда его прячет только глобальный excludesFile, тысячи файлов
 * зависимостей пробивали потолок, и ключа не было у каждой проверки репозитория (до D7 он был).
 * Файлов или байт больше потолка — исключение: дерево `unknown`, ключа нет, проверка идёт.
 */
async function addLocallyExcluded(
  repo: string,
  call: GitOptions & { timeoutMs: number; extraEnv: Record<string, string> },
): Promise<void> {
  const out = await git(
    repo,
    [
      '-c',
      'core.untrackedCache=false',
      'ls-files',
      '-z',
      '--others',
      '--exclude-per-directory=.gitignore',
      '--',
      '.',
    ],
    call,
  );
  const paths = out.stdout
    .split('\0')
    .filter((p) => p !== '' && !p.endsWith('/') && !p.split('/').includes(LOCAL_EXCLUDED_SKIP_DIR));
  if (paths.length === 0) return;
  if (paths.length > LOCAL_EXCLUDED_CAP.files)
    throw new LocalExcludedCapError(
      `locally excluded files: ${paths.length} > ${LOCAL_EXCLUDED_CAP.files}`,
    );
  let bytes = 0;
  for (const path of paths)
    bytes += statSync(join(repo, path), { throwIfNoEntry: false })?.size ?? 0;
  if (bytes > LOCAL_EXCLUDED_CAP.bytes)
    throw new LocalExcludedCapError(
      `locally excluded bytes: ${bytes} > ${LOCAL_EXCLUDED_CAP.bytes}`,
    );
  for (let i = 0; i < paths.length; i += FLAG_CHUNK)
    await git(
      repo,
      ['--literal-pathspecs', 'add', '-f', '--', ...paths.slice(i, i + FLAG_CHUNK)],
      call,
    );
}

async function buildTree(
  repo: string,
  indexFile: string,
  seedFrom: string | null,
  options: GitOptions,
  local: boolean,
  objectEnv: Record<string, string>,
): Promise<string> {
  const call = {
    ...options,
    timeoutMs: TIMEOUT_MS,
    extraEnv: { ...objectEnv, GIT_INDEX_FILE: indexFile },
  };
  const seed = seedFrom === null ? undefined : statSync(seedFrom, { throwIfNoEntry: false });
  if (seedFrom !== null && seed !== undefined) {
    retryTransient(() => copyFileSync(seedFrom, indexFile), DEFAULT_RETRY, READ_TRANSIENT_CODES);
    // Копия держит mtime настоящего индекса: по нему git узнаёт «гоночные» строки (файл
    // переписан в ту же секунду, что записан индекс, размер тот же) и перечитывает их тело.
    // Свежий mtime копии делал такую строку «чистой» — в дереве оставался старый blob, ключ
    // зависел от того, в какую секунду его сняли (Linux, git без наносекунд). Округление вниз —
    // в безопасную сторону: строк, что перечитываются, только больше.
    const mtime = Math.floor(seed.mtimeMs) / 1000;
    utimesSync(indexFile, mtime, mtime);
    await clearHidingFlags(repo, call);
  } else if ((await revTreeId(repo, 'HEAD', options)) !== null) {
    await git(repo, ['read-tree', 'HEAD'], call);
  }
  // Монитор ФС и кэш неотслеживаемого выключены: их токены относятся к настоящему индексу.
  await git(
    repo,
    ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', 'add', '-A', '--', '.'],
    call,
  );
  if (local) await addLocallyExcluded(repo, call);
  const out = await git(repo, ['write-tree'], call);
  const id = out.stdout.trim();
  if (!OID.test(id)) throw new Error(`write-tree garbage: ${id.slice(0, 80)}`);
  return id;
}

/**
 * Id дерева рабочей копии как факт класса `git.tree`. `checkReads` — то же дерево, что считает
 * ключ проверки (`treeRows(…, true)`): с файлами под локальными исключениями. Личность прогона,
 * по которой очередь принимает запись (`spool-sink.ts`), берётся именно им: иначе правка такого
 * файла между прогоном и забором не сдвигала бы личность, а ключ сдвигала.
 */
export function scratchIndexTree(
  repo: string,
  options: GitOptions = {},
  checkReads = false,
): Promise<Fact<string>> {
  return readFact('git.tree', () =>
    inScratchTree(repo, options, checkReads, (id) => Promise.resolve(id)),
  );
}

/**
 * Строки дерева ревизии или рабочей копии. «Нет» — только когда git прочитал и ревизии нет;
 * любой сбой — `unknown` (ключ не считается, проверка идёт, 04:55).
 *
 * `checkReads` — дерево того, что читает ПРОВЕРКА (только ключ проверки, ts-l-03 D7): рабочая
 * копия плюс файлы, спрятанные локальными исключениями (`addLocallyExcluded`). Дифф единицы,
 * дерево сборки коммитов и публикации берут дерево без них: коммит этих файлов не несёт, и
 * сверка «собранное дерево = проверенное» иначе не сошлась бы никогда.
 */
export function treeRows(
  repo: string,
  rev: TreeRev,
  options: GitOptions = {},
  checkReads = false,
): Promise<Fact<TreeRow[]>> {
  return readFact('git.tree', async () => {
    if (rev === 'worktree')
      return inScratchTree(repo, options, checkReads, (id, objectEnv) =>
        lsTree(repo, id, options, objectEnv),
      );
    const tree = await revTreeId(repo, rev, options);
    if (tree === null) return absent();
    return lsTree(repo, tree, options);
  });
}
