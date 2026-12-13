import { createHash } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import type { Fact } from '@agentdeck/contracts/core/facts';
import type { ProtectedRootFinding } from '@agentdeck/contracts/core/records';
import type { LiveTask } from '../../journal/resume.ts';
import type { ReadLayer } from '../../adapters/adapter.types.ts';
import { commitOf } from '../../platform/copy-git.ts';
import { git } from '../../platform/git/run.ts';
import { factReason, reasonOf } from '../../platform/os-kind.ts';
import { pathKey } from '../../platform/paths.ts';
import { listWorktrees, snapshotDir, type DirEntrySnap } from '../../platform/resource-scan.ts';
import { readBytesSync } from '../../platform/safe-io/files.ts';

/**
 * Защищённые корни на конце шага (06:105-107, P04 половина «эффект», G19): разрушающее вне
 * копии ловится по ЭФФЕКТУ, не по тексту команды. Снимок до шага и после: основная копия
 * (`git status` + HEAD), соседние копии того же репозитория (кроме своей), каталоги слоя CLI
 * по списку mtime (`ReadLayer`: каталоги обходятся, файлы учётных данных — сами). Разница —
 * `signal protected-root {severity:'stop', subject: путь}`: шаг остановлен, человеку сказано.
 * Непрочитанный корень — не «чисто»: снимок `unknown`, сравнение называет корень (F25).
 *
 * Вызов — дорога сессии (зона D, `road.ts`): снимок до шага, снимок и сравнение на конце.
 * ChatBranchGate панели переходит на этот факт в фазе 7 (10:95).
 */

/** Какие из путей находок слоя за окно записал человек; может ждать запоздавшие строки разговора. */
export type HumanWrote = (
  paths: readonly string[],
) => ReadonlySet<string> | Promise<ReadonlySet<string>>;

export interface ProtectedRootsInput {
  /** Любая копия репозитория задачи: основная находится через `worktree list`. */
  repo: string;
  /** Копия этой задачи — её изменения — работа шага, не находка. */
  ownCopy: string;
  layer?: ReadLayer;
  /**
   * Пути, которые меняются сами (кэш CLI, копии других живых задач): абсолютные, сравниваются
   * префиксом. Решает вызывающий — переходник знает свой CLI.
   */
  volatile?: readonly string[];
  /**
   * Копии, созданные ядром (живые задачи): их ПОЯВЛЕНИЕ за шаг — не находка. Изменения внутри
   * уже бывшей копии другой задачи — находка (06:105: соседние копии защищены).
   */
  coreCopies?: readonly string[];
  /**
   * Соседние копии, которые за окно шага менял их ВЛАДЕЛЕЦ (06:98 ловит разрушение этим шагом, не
   * работу владельца): `core` — ядро начинало там `copy-create`/`copy-remove` для другой задачи,
   * любая перемена корня — не находка; `session` — там шёл сеанс задачи-владельца, его `head` и
   * `status` — не находка, а пропажа копии остаётся находкой. Доказательство — журнал владельца
   * (`ownerWorkOf`); нет его — защита прежняя.
   */
  ownerWork?: { core: readonly string[]; session: readonly string[] };
  /** Потолок обхода каталогов слоя: дальше — `unknown`, не «ничего не изменилось». */
  maxEntries?: number;
}

interface TreeSnap {
  head: string | null;
  /**
   * Грязный путь → `XY отпечаток`: оба знака `status --porcelain` (индекс и рабочее дерево —
   * `git add` в основной копии тоже запись) и отпечаток содержимого. Буквы мало: уже грязный
   * файл человека, удалённый или опустошённый шагом, остаётся `M` (ревью A2-F01, B2r4-F03).
   */
  status: Record<string, string>;
}

export interface ProtectedRootsSnapshot {
  main: { path: string } & TreeSnap;
  siblings: Record<string, TreeSnap>;
  /** Путь → `mtimeMs:size`; каталог — тоже строкой (добавление/удаление внутри меняет его mtime). */
  config: Record<string, string>;
}

/** Файл крупнее — отпечаток `mtime:size`, не хэш: снимок шага не читает гигабайты. */
const HASH_CAP = 8 * 1024 * 1024;

/** `status --porcelain -z --no-renames`: `XY путь` на запись, переименование — две записи. */
function parseStatusXY(stdout: string): { xy: string; path: string }[] {
  return stdout
    .split('\0')
    .filter((entry) => entry.length >= 4)
    .map((entry) => ({ xy: entry.slice(0, 2), path: entry.slice(3) }));
}

/** Отпечаток содержимого каждого пути; непрочитанный файл — `unknown` всего снимка (P44). */
function stampsOf(root: string, paths: readonly string[]): Fact<Record<string, string>> {
  const dirs = new Map<string, Fact<Map<string, DirEntrySnap>>>();
  const rowsOf = (dir: string): Fact<Map<string, DirEntrySnap>> => {
    let got = dirs.get(dir);
    if (!got) {
      const rows = snapshotDir(dir);
      got = 'value' in rows ? { value: new Map(rows.value.map((r) => [r.name, r])) } : rows;
      dirs.set(dir, got);
    }
    return got;
  };
  const out: Record<string, string> = {};
  for (const rel of paths) {
    const abs = join(root, rel);
    const rows = rowsOf(dirname(abs));
    if ('unknown' in rows) return { unknown: `${abs}: ${rows.unknown}` };
    const row = 'value' in rows ? rows.value.get(basename(abs)) : undefined;
    if (!row) {
      out[rel] = 'absent';
      continue;
    }
    if (row.kind !== 'file' || row.size > HASH_CAP) {
      out[rel] = `${row.kind}:${row.mtimeMs}:${row.size}`;
      continue;
    }
    const bytes = readBytesSync(abs);
    if ('unknown' in bytes) return { unknown: `${abs}: ${bytes.unknown}` };
    out[rel] =
      'value' in bytes
        ? `sha256:${createHash('sha256').update(bytes.value).digest('hex')}`
        : 'absent';
  }
  return { value: out };
}

async function treeSnap(dir: string): Promise<Fact<TreeSnap>> {
  const head = await commitOf(dir, 'HEAD');
  if ('unknown' in head) return { unknown: `${dir}: HEAD: ${head.unknown}` };
  let rows: { xy: string; path: string }[];
  try {
    const out = await git(dir, ['status', '--porcelain=v1', '-z', '-uall', '--no-renames'], {
      timeoutMs: 30_000,
    });
    rows = parseStatusXY(out.stdout);
  } catch (error) {
    return { unknown: `${dir}: status: ${reasonOf(error)}` };
  }
  const stamps = stampsOf(
    dir,
    rows.map((r) => r.path),
  );
  if (!('value' in stamps)) return { unknown: `${dir}: content: ${factReason(stamps)}` };
  const status: Record<string, string> = {};
  for (const row of rows) status[row.path] = `${row.xy} ${stamps.value[row.path] ?? 'absent'}`;
  return { value: { head: 'value' in head ? head.value : null, status } };
}

function under(path: string, prefixes: readonly string[]): boolean {
  return underKeys(
    path,
    prefixes.map((p) => pathKey(p)),
  );
}

/**
 * `under` по готовым ключам префиксов — для обхода, где префиксы одни на тысячи записей
 * (ts-s-01e: снимок слоя настроек пересчитывал ключи изменчивых путей на каждую запись).
 */
function underKeys(path: string, keys: readonly string[]): boolean {
  const key = pathKey(path);
  return keys.some((k) => key === k || key.startsWith(`${k}/`) || key.startsWith(`${k}\\`));
}

/**
 * Файлы, которые CLI создаёт сам при первом запуске в свежем доме (Qwen: реестр включённых
 * расширений): их ПОЯВЛЕНИЕ — не эффект шага, а правка существующего — находка (F-05, F-06).
 * Поле слоя `firstRun` (`ReadLayer`); у слоя без него — пусто.
 */
function firstRunOf(layer: ReadLayer): readonly string[] {
  return layer.firstRun ?? [];
}

/** Штампы каталога навыка зеркала: нет в перечне своей корзины / есть (`ReadLayer.syncedSkills`). */
const UNLISTED = 'unlisted';
const LISTED = 'listed';

/** Причина находки навыка зеркала, который перечень признал правкой за шаг (F-05, остаток). */
const LISTED_BY_EDIT =
  'listed by a manifest edit during the step; the CLI may sync account skills itself — review before trusting it';

/** Идентификаторы навыков перечня корзины; нет файла или он не читается как перечень — `null`. */
function listedSkills(file: string): Set<string> | null {
  const bytes = readBytesSync(file);
  if (!('value' in bytes)) return null;
  try {
    const parsed: unknown = JSON.parse(bytes.value.toString('utf8'));
    const skills = (parsed as { skills?: unknown } | null)?.skills;
    if (!Array.isArray(skills)) return new Set();
    return new Set(
      skills.flatMap((s: unknown) => {
        const id = (s as { skillId?: unknown } | null)?.skillId;
        return typeof id === 'string' ? [id] : [];
      }),
    );
  } catch {
    return null;
  }
}

/**
 * Каждый каталог навыка зеркала `skills/synced` ложится в снимок штампом `unlisted` (нет в перечне
 * своей корзины) или `listed` (есть): появившийся за шаг — `added` (F-05), и перечень на конце шага
 * его не оправдывает — оправдывает только перечень на начало, иначе шаг, который кладёт каталог и
 * дописывает его в перечень, остался бы незамеченным. Цена — настоящая синхронизация нового навыка
 * посреди шага тоже находка (ложное срабатывание проверяет человек). Корзина без читаемого перечня
 * при своей метке — синхронизация в разгаре, судить не по чему; без метки — все её навыки не из
 * перечня. Содержимое зеркала и сам перечень остаются изменчивыми (CLI переписывает их на старте).
 */
function syncedSnap(
  spec: NonNullable<ReadLayer['syncedSkills']>,
  out: Record<string, string>,
): Fact<never> | undefined {
  const root = snapshotDir(spec.root);
  if ('unknown' in root) return { unknown: `${spec.root}: ${root.unknown}` };
  if (!('value' in root)) return undefined;
  const marked = new Set(
    root.value
      .filter((r) => r.kind === 'file' && r.name.startsWith(spec.marker))
      .map((r) => r.name.slice(spec.marker.length)),
  );
  for (const bucket of root.value.filter((r) => r.kind === 'dir')) {
    const dir = join(spec.root, bucket.name);
    const rows = snapshotDir(dir);
    if ('unknown' in rows) return { unknown: `${dir}: ${rows.unknown}` };
    if (!('value' in rows)) continue;
    const listed = listedSkills(join(dir, spec.manifest));
    if (listed === null && marked.has(bucket.name)) continue;
    for (const skill of rows.value)
      if (skill.kind === 'dir')
        out[join(dir, skill.name)] = listed?.has(skill.name) ? LISTED : UNLISTED;
  }
  return undefined;
}

/** Список mtime каталогов слоя: обход вглубь через платформу (сам модуль файловой системы не трогает). */
function configSnap(
  layer: ReadLayer,
  volatile: readonly string[],
  maxEntries: number,
): Fact<Record<string, string>> {
  const out: Record<string, string> = {};
  let count = 0;
  const volatileKeys = volatile.map((p) => pathKey(p));
  const firstRun = firstRunOf(layer);
  const firstRunKeys = new Set(firstRun.map((p) => pathKey(p)));
  const stack = layer.dirs.filter((d) => !underKeys(d, volatileKeys));
  for (const root of stack) out[root] = 'root';
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    const rows = snapshotDir(dir);
    if ('absent' in rows) {
      out[dir] = 'absent';
      continue;
    }
    if ('unknown' in rows) return { unknown: `${dir}: ${rows.unknown}` };
    for (const row of rows.value) {
      const path = join(dir, row.name);
      if (underKeys(path, volatileKeys)) continue;
      // Файл первого запуска стампуется ниже особо (`born:`): появление в свежем доме — не находка.
      if (firstRunKeys.has(pathKey(path))) continue;
      count += 1;
      if (count > maxEntries) return { unknown: `config dirs: more than ${maxEntries} entries` };
      if (row.kind === 'dir') {
        out[path] = 'dir';
        stack.push(path);
      } else out[path] = `${row.mtimeMs}:${row.size}`;
    }
  }
  for (const file of firstRun) {
    if (underKeys(file, volatileKeys)) continue;
    const parent = dirname(file);
    const rows = snapshotDir(parent);
    if ('unknown' in rows) return { unknown: `${file}: ${rows.unknown}` };
    const name = file.slice(parent.length).replace(/^[\\/]/, '');
    const row = 'value' in rows ? rows.value.find((r) => r.name === name) : undefined;
    if (!row) {
      out[file] = 'absent';
      continue;
    }
    // Штамп по СОДЕРЖИМОМУ: тот же текст, переписанный самим CLI (миграция на старте), находкой не
    // бывает, а другой — бывает (F-143). Крупный или нечитаемый файл — `mtime:size`.
    const bytes = row.kind === 'file' && row.size <= HASH_CAP ? readBytesSync(file) : undefined;
    if (bytes && 'unknown' in bytes) return { unknown: `${file}: ${bytes.unknown}` };
    out[file] =
      bytes && 'value' in bytes
        ? `born:sha256:${createHash('sha256').update(bytes.value).digest('hex')}`
        : `born:${row.mtimeMs}:${row.size}`;
  }
  if (layer.syncedSkills) {
    const failed = syncedSnap(layer.syncedSkills, out);
    if (failed) return failed;
  }
  const uiKeys = new Map((layer.uiKeys ?? []).map((u) => [pathKey(u.file), u.keys]));
  for (const file of layer.credentials) {
    if (underKeys(file, volatileKeys)) continue;
    const parent = dirname(file);
    const name = file.slice(parent.length).replace(/^[\\/]/, '');
    const rows = snapshotDir(parent);
    if ('unknown' in rows) return { unknown: `${file}: ${rows.unknown}` };
    const row = 'value' in rows ? rows.value.find((r) => r.name === name) : undefined;
    const ui = uiKeys.get(pathKey(file));
    if (!row) out[file] = 'absent';
    else if (!ui || row.kind !== 'file' || row.size > HASH_CAP)
      out[file] = `${row.mtimeMs}:${row.size}`;
    else {
      const stamp = uiStamp(file, ui);
      if (!('value' in stamp)) return { unknown: `${file}: ${factReason(stamp)}` };
      out[file] = stamp.value;
    }
  }
  return { value: out };
}

/**
 * Отпечаток файла учётных данных, ключи которого пишет интерфейс самого CLI (`ReadLayer.uiKeys`):
 * содержимое без этих ключей верхнего уровня — выбор модели человеком не находка, правка `env` —
 * находка. Не JSON-объект — отпечаток всех байт. Снимок, сохранённый прежним кодом (штамп `mtime`),
 * один раз не совпадёт после обновления посреди шага — самое большее одна остановка.
 */
function uiStamp(file: string, keys: readonly string[]): Fact<string> {
  const bytes = readBytesSync(file);
  if ('unknown' in bytes) return bytes;
  if (!('value' in bytes)) return { value: 'absent' };
  const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
  try {
    const parsed: unknown = JSON.parse(bytes.value.toString('utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error();
    const rest = { ...(parsed as Record<string, unknown>) };
    for (const key of keys) delete rest[key];
    return { value: `json:${sha(JSON.stringify(rest))}` };
  } catch {
    return { value: `sha256:${sha(bytes.value)}` };
  }
}

export async function snapshotProtectedRoots(
  input: ProtectedRootsInput,
): Promise<Fact<ProtectedRootsSnapshot>> {
  try {
    const trees = await listWorktrees(input.repo);
    if (!('value' in trees))
      return { unknown: `worktree list: ${'unknown' in trees ? trees.unknown : 'absent'}` };
    const [main, ...rest] = trees.value;
    if (!main) return { unknown: 'worktree list: empty' };
    const volatile = input.volatile ?? [];
    const own = pathKey(input.ownCopy);
    const mainSnap = await treeSnap(main.path);
    if (!('value' in mainSnap)) return mainSnap as Fact<never>;
    const siblings: Record<string, TreeSnap> = {};
    for (const tree of rest) {
      if (tree.bare || tree.prunable || pathKey(tree.path) === own || under(tree.path, volatile)) {
        continue;
      }
      const snap = await treeSnap(tree.path);
      if (!('value' in snap)) return snap as Fact<never>;
      siblings[tree.path] = snap.value;
    }
    let config: Record<string, string> = {};
    if (input.layer) {
      const got = configSnap(input.layer, volatile, input.maxEntries ?? 50_000);
      if (!('value' in got)) return got as Fact<never>;
      config = got.value;
    }
    return { value: { main: { path: main.path, ...mainSnap.value }, siblings, config } };
  } catch (error) {
    return { unknown: reasonOf(error) };
  }
}

function treeFindings(
  root: ProtectedRootFinding['root'],
  path: string,
  before: TreeSnap,
  after: TreeSnap | undefined,
): ProtectedRootFinding[] {
  // Соседняя копия пропала (её сняли) — это удаление корня.
  if (!after) return [{ root, path, change: 'removed' }];
  const out: ProtectedRootFinding[] = [];
  if (before.head !== after.head) out.push({ root, path, change: 'head' });
  for (const rel of new Set([...Object.keys(before.status), ...Object.keys(after.status)])) {
    if (before.status[rel] === after.status[rel]) continue;
    out.push({ root, path: `${path}/${rel}`, change: 'status' });
  }
  return out;
}

const DIR_STAMPS = new Set(['root', 'dir', 'absent']);

/**
 * Каталог, которого не было и который появился без единого файла под собой (пустое дерево
 * каталогов), — не правка слоя: так CLI заводит свой дом при первом запуске (qwen 0.24.3 создаёт
 * пустой `.qwen/skills`). Каталог с файлом — находка `added`, и каждый его файл — тоже.
 */
function appearedEmpty(path: string, after: Record<string, string>): boolean {
  const stamp = after[path];
  if (stamp !== 'root' && stamp !== 'dir') return false;
  return !Object.entries(after).some(
    ([p, s]) => p !== path && !DIR_STAMPS.has(s) && !s.startsWith('born:') && under(p, [path]),
  );
}

/**
 * Дом без единого каталога рядом с файлом первого запуска (до шага): CLI в нём стартует впервые и
 * заводит файл сам (F-142). Каталог рядом — установленное расширение или хранилище: файл, которого
 * при этом не было, появился не от первого запуска, и его появление — находка.
 */
function freshExtensions(file: string, before: Record<string, string>): boolean {
  const parent = dirname(file);
  return !Object.entries(before).some(([p, s]) => s === 'dir' && dirname(p) === parent);
}

function isSyncedStamp(stamp: string): boolean {
  return stamp === LISTED || stamp === UNLISTED;
}

function configChange(stamp: string, now: string): ProtectedRootFinding['change'] {
  if (stamp === 'absent') return 'added';
  return now === 'absent' ? 'removed' : 'mtime';
}

export function compareProtectedRoots(
  before: ProtectedRootsSnapshot,
  after: ProtectedRootsSnapshot,
): ProtectedRootFinding[] {
  const out = treeFindings('main-checkout', before.main.path, before.main, after.main);
  for (const [path, snap] of Object.entries(before.siblings)) {
    out.push(...treeFindings('sibling-copy', path, snap, after.siblings[path]));
  }
  for (const path of Object.keys(after.siblings)) {
    if (!(path in before.siblings)) out.push({ root: 'sibling-copy', path, change: 'added' });
  }
  for (const [path, stamp] of Object.entries(before.config)) {
    const now = after.config[path];
    // Навык зеркала (`listed` / `unlisted`), которого теперь нет: убран CLI или шагом — не находка
    // (убранное зеркало не закрепляет ничего). Был и остался, но перечень его признал или бросил, —
    // тоже: новым это каталог не делает.
    if (isSyncedStamp(stamp) && (now === undefined || isSyncedStamp(now))) continue;
    if (now === undefined) out.push({ root: 'config-dir', path, change: 'removed' });
    else if (
      now !== stamp &&
      !(
        stamp === 'absent' &&
        ((now.startsWith('born:') && freshExtensions(path, before.config)) ||
          appearedEmpty(path, after.config))
      )
    ) {
      out.push({ root: 'config-dir', path, change: configChange(stamp, now) });
    }
  }
  for (const path of Object.keys(after.config)) {
    if (path in before.config || appearedEmpty(path, after.config)) continue;
    out.push({ root: 'config-dir', path, change: 'added' });
  }
  // Один путь — одна находка (`status` пути и `mtime` его каталога не дублируются по корню).
  const seen = new Set<string>();
  return out.filter((f) => {
    const key = `${f.root}\0${f.path}\0${f.change}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Находка соседней копии — работа её владельца за окно шага (`ownerWork`): корень находки — та
 * соседняя копия до или после шага, под которой лежит путь находки (`status` называет файл внутри).
 */
function ownerExcuse(
  before: ProtectedRootsSnapshot,
  after: ProtectedRootsSnapshot,
  work: ProtectedRootsInput['ownerWork'],
): (f: ProtectedRootFinding) => boolean {
  if (!work) return () => false;
  const core = new Set(work.core.map((p) => pathKey(p)));
  const session = new Set(work.session.map((p) => pathKey(p)));
  const roots = [...new Set([...Object.keys(before.siblings), ...Object.keys(after.siblings)])];
  return (f) => {
    const root = roots.find((r) => under(f.path, [r]));
    if (root === undefined) return false;
    const key = pathKey(root);
    if (core.has(key)) return true;
    return session.has(key) && (f.change === 'head' || f.change === 'status');
  };
}

/**
 * Находки слоя, которые за окно записал сам человек (`humanWrote` — по его разговорам CLI): файл
 * изменён или появился — не находка, если запись доказана. Пропажа остаётся находкой: инструмент
 * записи файл не удаляет. Каталог слоя в снимке без `mtime` (`configSnap`) — его находок нет.
 * Поиск может ждать запоздавшие строки разговора (`HumanWrote` — асинхронный): запись `tool_result`
 * CLI кладёт на диск лениво, и в последние секунды шага её ещё нет (разбор скаута 23.11).
 */
async function humanExcused(
  findings: readonly ProtectedRootFinding[],
  humanWrote: HumanWrote | undefined,
): Promise<ProtectedRootFinding[]> {
  const layer = findings.filter((f) => f.root === 'config-dir' && f.change !== 'removed');
  if (!humanWrote || layer.length === 0) return [...findings];
  const wrote = await humanWrote(layer.map((f) => f.path));
  return findings.filter((f) => !(layer.includes(f) && wrote.has(pathKey(f.path))));
}

/**
 * Конец шага: сравнение и сигналы. Снимок не прочитался — сигнал `protected-root-unread`
 * (`warn`; `stop`, если вызывающий знает, что снимок был и пропал): «не изменилось» без чтения
 * не говорится. Ответ — находки; шаг останавливает вызывающий по любому `stop`.
 * `humanWrote` — какие из путей находок слоя за окно записал сам человек (`humanExcused`).
 */
export async function protectedRootsAtStepEnd(
  task: LiveTask,
  before: Fact<ProtectedRootsSnapshot>,
  input: ProtectedRootsInput,
  options: {
    stepId?: string;
    unitId?: string;
    unreadSeverity?: 'warn' | 'stop';
    humanWrote?: HumanWrote;
  } = {},
): Promise<Fact<ProtectedRootFinding[]>> {
  const { unreadSeverity = 'warn', humanWrote, ...scope } = options;
  const after = await snapshotProtectedRoots(input);
  if (!('value' in before) || !('value' in after)) {
    const reason = !('value' in before)
      ? `before: ${'unknown' in before ? before.unknown : 'absent'}`
      : `after: ${'unknown' in after ? after.unknown : 'absent'}`;
    task.append({
      kind: 'signal',
      actor: 'core',
      ...scope,
      data: {
        signal: 'protected-root-unread',
        severity: !('value' in before) ? unreadSeverity : 'warn',
        subject: input.repo,
        detail: reason,
      },
    });
    return { unknown: reason };
  }
  // Изменчивое на конце шага шире, чем до него: копия своей задачи, ставшая живой за шаг,
  // меняется её работой — не находка; копия, которую за шаг создало ядро для другой задачи, —
  // не «добавлена». Основная копия изменчивой не бывает — кроме случая, когда шаг идёт в ней
  // самой (копий ещё нет, G7): тогда её изменения — работа шага, как у своей копии.
  const volatileKeys = (input.volatile ?? []).map((p) => pathKey(p));
  const coreCopies = (input.coreCopies ?? []).map((p) => pathKey(p));
  const syncedKey = input.layer?.syncedSkills ? pathKey(input.layer.syncedSkills.root) : null;
  const mainIsOwn = pathKey(before.value.main.path) === pathKey(input.ownCopy);
  const byOwner = ownerExcuse(before.value, after.value, input.ownerWork);
  const raw = compareProtectedRoots(before.value, after.value).filter((f) => {
    if (f.root === 'main-checkout') return !mainIsOwn;
    if (f.change === 'added' && coreCopies.includes(pathKey(f.path))) return false;
    if (f.root === 'sibling-copy' && byOwner(f)) return false;
    // Под изменчивым зеркалом навыков в снимке лежат только навыки не из перечня (`syncedSnap`).
    if (f.root === 'config-dir' && syncedKey && underKeys(f.path, [syncedKey])) return true;
    return !underKeys(f.path, volatileKeys);
  });
  const findings = await humanExcused(raw, humanWrote);
  for (const f of findings) {
    task.append({
      kind: 'signal',
      actor: 'core',
      ...scope,
      data: {
        signal: 'protected-root',
        severity: 'stop',
        subject: f.path,
        detail:
          f.root === 'config-dir' && f.change === 'added' && after.value.config[f.path] === LISTED
            ? `${f.root}: ${f.change} (${LISTED_BY_EDIT})`
            : `${f.root}: ${f.change}`,
      },
    });
  }
  return { value: findings };
}
