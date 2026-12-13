import { createHash } from 'node:crypto';
import { existsSync, renameSync } from 'node:fs';
import { lstat, readdir, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import type {
  ProjectWorktree,
  ProjectWorktreesInfo,
  WorktreeCopyAccess,
  WorktreeMirrorReport,
  WorktreeMirrorSettings,
} from '@agentdeck/contracts';
import { serverText } from '../../lib/server-texts/server-texts.ts';
import { GIT_NETWORK_TIMEOUT_MS } from './constants.ts';
import { copyProjectAccess, dropProjectAccess } from './copy-access.ts';
import { checkCopyReady, describeGaps } from './copy-readiness.ts';
import { GitError, git, gitOutput, type GitOutput } from './exec/exec.ts';
import { parallelCheckoutArgs } from './exec/parallel-checkout.ts';
import {
  LINK_DIRS,
  describeMirror,
  effectiveSettings,
  mirrorLocalLayer,
  unlinkSharedDirs,
  wanted,
} from './mirror-local.ts';
import { parseChurn } from './lockfiles.ts';
import { isGitRepo, requireRepo } from './read.ts';
import { assertBranchName } from './write.ts';
import { coded } from '../../lib/server-text/server-text.ts';
import { carryCopyRuns } from '../project-tests/runs-store/carry-runs.ts';
import { workVolumeView } from '../work-volume/work-volume.ts';

/**
 * Параллельные рабочие копии (`git worktree`) — то, чем несколько агентов
 * работают над одним репозиторием одновременно и не мешают друг другу: у каждой
 * копии свой каталог и своя ветка, а история и объекты общие.
 *
 * Три правила, из которых сделано всё остальное.
 *
 * 1. КОПИЯ НЕ ПРИНАДЛЕЖИТ ВЕТКЕ. Внутри копии агент волен переключаться,
 *    заводить ветки и тянуть чужое — панель это не запрещает и не отслеживает.
 *    Поэтому ветка копии всюду читается заново из `worktree list`, а не хранится
 *    с момента создания: сохранённая — соврала бы при первом же `checkout`.
 * 2. КОПИИ ЖИВУТ РЯДОМ С РЕПОЗИТОРИЕМ, а не внутри него:
 *    `<родитель>/<имя-репозитория>-worktrees/<ветка>`. Внутри рабочего дерева их
 *    держать нельзя — сборщики, линтеры и наблюдатели файлов немедленно приняли
 *    бы копию за часть проекта и пошли бы по ней рекурсивно.
 * 3. УДАЛЯЕТСЯ ТОЛЬКО ТО, ЧТО ПЕРЕЧИСЛИЛ САМ GIT. Путь на удаление сверяется со
 *    списком копий этого репозитория, а основная копия не удаляется вовсе —
 *    иначе кнопка «убрать» дотянулась бы до любого каталога на диске.
 *
 * Слияния здесь нет намеренно и это решение владельца: свести ветку обратно —
 * его собственный шаг, панель такую кнопку не показывает. Всё остальное
 * (коммит, pull в свою ветку, разбор конфликтов) агент делает сам обычными
 * командами git — ему это не запрещено.
 */

/** Путь в сравнимом виде: слэши в одну сторону, регистр — как решает система. */
function samePath(a: string, b: string): boolean {
  const norm = (value: string): string => {
    const text = resolve(value).replace(/\\/g, '/').replace(/\/+$/, '');
    return process.platform === 'win32' ? text.toLowerCase() : text;
  };
  return norm(a) === norm(b);
}

/**
 * Потолок имени каталога копии. Windows считает 260 символов на ВЕСЬ путь, а
 * тратит его в основном чужой репозиторий: у настоящего фронтенда вложенность
 * каталогов сама по себе бывает под две сотни символов. Имя ветки — та часть,
 * которую панель выбирает сама, поэтому она и обязана быть короткой; длинное
 * дописывается хвостом от его же хеша, чтобы две разные ветки не сошлись в один
 * каталог.
 */
const DIR_NAME_MAX = 40;

function shortenDirName(value: string): string {
  if (value.length <= DIR_NAME_MAX) return value;
  const tag = createHash('sha1').update(value).digest('hex').slice(0, 6);
  const head = value.slice(0, DIR_NAME_MAX - tag.length - 1).replace(/[-.]+$/, '');
  return `${head}-${tag}`;
}

/**
 * Имя каталога из имени ветки: `feature/parallel` → `feature-parallel`. Буквы
 * любого алфавита остаются как есть (кириллическая ветка — обычное дело), а всё,
 * что путает файловую систему, схлопывается в дефис.
 */
export function worktreeDirName(name: string): string {
  const safe = name
    .replace(/[\\/]+/g, '-')
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  // Пустое имя оставило бы каталог без названия, а зарезервированные имена
  // Windows (CON, PRN, COM1…) не создаются вовсе — обе беды лечит суффикс.
  if (!safe) return 'wt';
  const named = /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(safe) ? `${safe}-wt` : safe;
  return shortenDirName(named);
}

/**
 * Суффикс соседнего каталога с копиями. Вынесен в константу, потому что по
 * этому же имени копию узнаёт привязка групп к проекту (`group-activation.ts`):
 * копия лежит РЯДОМ с репозиторием, и обычной проверкой «путь внутри проекта»
 * она не ловится.
 */
export const WORKTREES_DIR_SUFFIX = '-worktrees';

/**
 * Куда ляжет копия ветки: соседний каталог `<репозиторий>-worktrees` или, если рабочий том
 * включён и годен, его зеркало под корнем тома (`holder`, S6) — по умолчанию решает общий вид тома.
 */
export function worktreeDirFor(
  mainPath: string,
  name: string,
  holder: string | undefined = workVolumeView().copyHolder(resolve(mainPath)),
): string {
  const main = resolve(mainPath);
  const dir = holder ?? join(dirname(main), `${basename(main)}${WORKTREES_DIR_SUFFIX}`);
  return join(dir, worktreeDirName(name));
}

/**
 * Разбор `git worktree list --porcelain`. Записи разделены пустой строкой,
 * первая — всегда основная копия (так их перечисляет git), поэтому `isMain`
 * ставится по порядку, а не угадывается по путям.
 */
export function parseWorktrees(stdout: string): ProjectWorktree[] {
  const list: ProjectWorktree[] = [];
  let current: ProjectWorktree | undefined;

  const flush = (): void => {
    if (current) list.push(current);
    current = undefined;
  };

  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) {
      flush();
      continue;
    }
    if (line.startsWith('worktree ')) {
      flush();
      current = {
        path: line.slice('worktree '.length).trim(),
        isMain: list.length === 0,
        detached: false,
        locked: false,
        prunable: false,
      };
      continue;
    }
    if (!current) continue;
    if (line.startsWith('HEAD ')) current.head = line.slice('HEAD '.length).trim().slice(0, 8);
    else if (line.startsWith('branch ')) {
      current.branch = line
        .slice('branch '.length)
        .trim()
        .replace(/^refs\/heads\//, '');
    } else if (line === 'detached') current.detached = true;
    // У `locked` и `prunable` бывает причина через пробел — она нас не занимает,
    // важен сам факт: заперта или ждёт уборки.
    else if (line === 'locked' || line.startsWith('locked ')) current.locked = true;
    else if (line === 'prunable' || line.startsWith('prunable ')) current.prunable = true;
  }
  flush();

  // Пути от git всегда со слэшами вперёд, даже в Windows: приводим к виду
  // системы, потому что этим же путём открывается вкладка и запускается агент.
  return list.map((item) => ({ ...item, path: resolve(item.path) }));
}

/** Копии репозитория. Бросает GitError — для маршрута есть `listWorktrees`. */
async function readWorktrees(projectDir: string): Promise<ProjectWorktree[]> {
  return parseWorktrees(await git(projectDir, ['worktree', 'list', '--porcelain']));
}

/**
 * Список копий для клиента. Как и `readProjectGit`, ошибкой запроса не отвечает:
 * не репозиторий — `isRepo:false`, сломанный git — `error` с его текстом.
 */
export async function listWorktrees(projectDir: string): Promise<ProjectWorktreesInfo> {
  if (!isGitRepo(projectDir)) return { isRepo: false, worktrees: [] };
  try {
    return { isRepo: true, worktrees: await readWorktrees(projectDir) };
  } catch (error) {
    return {
      isRepo: true,
      worktrees: [],
      error: error instanceof GitError ? error.message : String(error),
    };
  }
}

/**
 * Завести копию под ветку. Имя ветки решает, что именно произойдёт, и это
 * ровно то, чего ждёшь от git:
 *
 * - ветка есть локально → копия встаёт на неё (git сам откажет, если она уже
 *   занята другой копией — двух рабочих деревьев на одной ветке не бывает);
 * - ветки нет локально, но есть на удалённом → заводим её от `<remote>/<имя>`
 *   с отслеживанием: так разбирают чужую ветку из merge request;
 * - нет нигде → новая ветка от `base`, а без неё — от HEAD того каталога,
 *   откуда позвали.
 *
 * Потолок ожидания сетевой: `worktree add` разворачивает всё дерево файлов, и
 * на большом репозитории это дольше обычной локальной команды.
 */
/**
 * Завести копии запись доступа и одной строкой сказать, чем кончилось.
 * Отказ здесь копию не отменяет: без записи агент задаст вопрос, без копии
 * работать негде вообще.
 */
function prepareCopyAccess(
  mainDir: string,
  copyDir: string,
  claudeJsonPath?: string,
): { line: string; result: WorktreeCopyAccess } | undefined {
  if (!claudeJsonPath) return undefined;
  const result = copyProjectAccess(claudeJsonPath, mainDir, copyDir);
  const line = result.copied
    ? serverText('worktree-access-copied', { fields: result.fields ?? 0 })
    : serverText('worktree-access-skipped', {
        reason: result.reason ?? serverText('worktree-access-reason-unknown'),
      });
  const carried: WorktreeCopyAccess = {
    copied: result.copied,
    key: result.key,
    ...(result.reason ? { reason: result.reason } : {}),
    ...(result.reasonCode ? { reasonCode: result.reasonCode } : {}),
  };
  return { line, result: carried };
}

export async function addWorktree(
  projectDir: string,
  name: string,
  mirror?: WorktreeMirrorSettings,
  /**
   * От какой ветки отвести НОВУЮ ветку копии. Группа разделения передаёт её
   * всегда: ждавшая предшественников (Т1) — их ветку, остальные — основную ветку
   * проекта (`defaultBaseOf`). Пусто — от HEAD основной копии (ручная копия из
   * раздела копий); у уже существующей ветки база не в счёт.
   */
  base?: string,
  /**
   * Путь к `.claude.json`. По нему копия получает запись доступа оригинала —
   * доверие к папке и разрешённые серверы `.mcp.json`; без неё агент в копии
   * начинает с вопросов, на которые человек уже отвечал. Пусто — панель работает
   * не с Claude Code, запись не заводится и не проверяется.
   */
  claudeJsonPath?: string,
  /**
   * Копия без своей ветки: `--detach` на этой ревизии, каталог — по имени
   * `name` (плюс `dirName`, если задан). Нужна работе в MR, чья ветка уже стоит
   * в другой копии: двух деревьев на одной ветке git не даёт, а заводить
   * `<ветка>-2` от базы значит работать не на коде MR (Д2).
   */
  options?: { detachAt?: string; dirName?: string },
): Promise<{ path: string; output: string; mirror?: WorktreeMirrorReport }> {
  const info = await requireRepo(projectDir);
  // Настройка тома — свежая до выбора каталога: копия ложится туда, где том сейчас годен.
  await workVolumeView().ready();
  if (info.unborn) {
    throw coded(
      new GitError('В репозитории ещё нет коммитов — сначала сделайте первый коммит'),
      'git-no-commits-first',
    );
  }
  const value = name.trim();
  await assertBranchName(projectDir, value);

  const list = await readWorktrees(projectDir);
  const main = list[0];
  if (!main) throw coded(new GitError('git не назвал ни одной рабочей копии'), 'git-no-worktrees');

  const detachAt = options?.detachAt?.trim();
  const busy = detachAt ? undefined : list.find((item) => item.branch === value);
  if (busy) {
    throw busy.isMain
      ? coded(
          new GitError(`Ветка ${value} занята основной копией — заведите копию под другую ветку`),
          'worktree-branch-busy-main',
          { branch: value },
        )
      : coded(
          new GitError(`Ветка ${value} уже открыта копией ${busy.path}`),
          'worktree-branch-busy-copy',
          { branch: value, path: busy.path },
        );
  }

  const target = worktreeDirFor(main.path, options?.dirName ?? value);
  if (list.some((item) => samePath(item.path, target))) {
    throw coded(
      new GitError(`Копия ${target} уже есть — откройте её вкладкой`),
      'worktree-exists-open',
      { target },
    );
  }
  if (existsSync(target)) {
    throw coded(
      new GitError(`Каталог ${target} уже существует — выберите другое имя ветки`),
      'worktree-dir-exists',
      { target },
    );
  }

  const existed = Boolean(detachAt) || info.branches.includes(value);
  const add = detachAt
    ? ['worktree', 'add', '--detach', target, detachAt]
    : existed
      ? ['worktree', 'add', target, value]
      : info.remote && info.remoteBranches.includes(value)
        ? ['worktree', 'add', '--track', '-b', value, target, `${info.remote}/${value}`]
        : base?.trim()
          ? // `--no-track`: от `origin/main` git по умолчанию завёл бы ветке
            // отслеживание main — и `git push` из копии целил бы в main.
            ['worktree', 'add', '--no-track', '-b', value, target, base.trim()]
          : ['worktree', 'add', '-b', value, target];
  const args = [...parallelCheckoutArgs(), ...add];

  let out: string;
  try {
    out = await git(projectDir, args, GIT_NETWORK_TIMEOUT_MS);
  } catch (error) {
    await undoFailedAdd(projectDir, target, existed ? undefined : value);
    throw explainAddFailure(error, target);
  }
  await ensureLongPaths(projectDir);

  // Локальный слой — сразу, не спрашивая: без него первый ход агента в копии
  // уходит на «настройку worktree». Отказ зеркала копию не отменяет: она уже
  // есть и рабочая, а что не перенеслось — сказано в выводе.
  let report: WorktreeMirrorReport | undefined;
  let mirrorLine: string;
  try {
    report = await mirrorLocalLayer(main.path, target, mirror);
    mirrorLine = describeMirror(report);
  } catch (error) {
    mirrorLine = serverText('worktree-mirror-failed', {
      reason: error instanceof Error ? error.message : String(error),
    });
  }

  const access = prepareCopyAccess(main.path, target, claudeJsonPath);
  if (access) mirrorLine = `${mirrorLine}\n${access.line}`;

  // Сверка сразу после переноса и ОДИН добор: почти всё, что срывается,
  // срывается разово (файл был занят, каталог ещё не создан). Второй отказ
  // подряд — это не везение, а причина, и её человек должен увидеть, а не
  // получить третью попытку.
  let readiness = checkCopyReady({
    mainDir: main.path,
    copyDir: target,
    ...(claudeJsonPath ? { claudeJsonPath } : {}),
  });
  if (!readiness.ready) {
    try {
      await mirrorLocalLayer(main.path, target, mirror, { newerOnly: true });
    } catch {
      // Причину назовёт сверка ниже: пересказывать её вторым текстом незачем.
    }
    prepareCopyAccess(main.path, target, claudeJsonPath);
    readiness = checkCopyReady({
      mainDir: main.path,
      copyDir: target,
      ...(claudeJsonPath ? { claudeJsonPath } : {}),
    });
  }
  if (!readiness.ready)
    mirrorLine = `${mirrorLine}\n${serverText('worktree-copy-incomplete-line', {
      gaps: describeGaps(readiness.gaps),
    })}`;
  if (report) {
    report.gaps = readiness.gaps;
    if (access) report.access = access.result;
  }

  const created = out.trim() || serverText('worktree-created', { target, branch: value });
  return {
    path: resolve(target),
    output: `${created}\n${mirrorLine}`,
    ...(report ? { mirror: report } : {}),
  };
}

/**
 * Повторное зеркало в существующую копию — кнопкой на карточке или разделением
 * в уже заведённую копию. Перезаписывается только то, что в основной копии
 * свежее; основная копия зеркалом не бывает.
 */
export async function mirrorWorktree(
  projectDir: string,
  worktreePath: string,
  mirror?: WorktreeMirrorSettings,
): Promise<{ output: string; mirror: WorktreeMirrorReport }> {
  const list = await readWorktrees(projectDir);
  const main = list[0];
  if (!main) throw coded(new GitError('git не назвал ни одной рабочей копии'), 'git-no-worktrees');
  const target = list.find((item) => samePath(item.path, worktreePath));
  if (!target)
    throw coded(
      new GitError(`Копии ${worktreePath} нет в списке git`),
      'worktree-not-in-git-list',
      { worktreePath },
    );
  if (target.isMain)
    throw coded(
      new GitError('Основная копия — источник локального слоя, не приёмник'),
      'worktree-main-not-target',
    );
  if (!existsSync(target.path))
    throw coded(new GitError(`Каталога ${target.path} больше нет`), 'worktree-dir-gone', {
      path: target.path,
    });

  const report = await mirrorLocalLayer(main.path, target.path, mirror, { newerOnly: true });
  return { output: describeMirror(report), mirror: report };
}

/**
 * Разрешить длинные пути САМОМУ репозиторию, а не только своим вызовам.
 *
 * Панель кладёт `-c core.longpaths=true` в каждый свой запуск git, и копия
 * выкладывается целиком. Но в копии дальше работает АГЕНТ, и его `git status`,
 * `git add`, `git checkout` — это чужие процессы с обычным конфигом. Для них
 * файл длиннее 260 символов не существует: git отвечает «could not open
 * directory … Filename too long» и показывает эти файлы УДАЛЁННЫМИ, хотя они
 * лежат на диске. Дальше агент честно видит грязное дерево, а `git add -A` в
 * такой копии записал бы удаление настоящих файлов — то есть потерю.
 *
 * Поэтому при заведении копии включаем ключ в конфиге репозитория. Конфиг общий
 * у всех копий (у рабочего дерева своего нет), значит одной записи хватает на
 * все шесть. Ключ безобидный и обратимый, а без него параллельные копии на
 * Windows просто нерабочие. Уже стоит — не трогаем; не Windows — не нужен.
 */
async function ensureLongPaths(projectDir: string): Promise<void> {
  if (process.platform !== 'win32') return;
  try {
    // Именно `--local`: свои вызовы панель запускает с `-c core.longpaths=true`,
    // и обычный `--get` вернул бы этот самый ключ запуска. Проверка тогда всегда
    // говорит «уже стоит», в конфиг не пишется ничего, и агент внутри копии
    // остаётся ровно с той же бедой. Поймано тестом, а не рассуждением.
    const current = await git(projectDir, ['config', '--local', '--get', 'core.longpaths']);
    if (current.trim() === 'true') return;
  } catch {
    // Ключа нет — `git config --get` выходит с ненулевым кодом. Это и значит
    // «надо поставить», а не «сломалось».
  }
  try {
    await git(projectDir, ['config', '--local', 'core.longpaths', 'true']);
  } catch {
    // Не смогли записать (конфиг только на чтение) — копия всё равно выложена
    // целиком, а человеку об этом скажет первый же отказ git внутри неё.
  }
}

/**
 * Откат недоделанной копии. `worktree add` падает ПОСРЕДИ выкладки файлов:
 * ветка уже заведена, запись о копии уже есть, каталог наполовину полон. Без
 * отката следующая попытка натыкается на «ветка уже открыта копией» и человек
 * упирается в последствие своей же первой ошибки.
 *
 * Убираем ровно то, что создала эта попытка, и ровно теми командами, которым
 * это положено: копию — только если git сам её перечислил (правило 3 наверху),
 * ветку — только если её здесь же и завели. Любой сбой уборки проглатываем:
 * наверх должна уйти ПЕРВАЯ причина, а не вторая.
 */
async function undoFailedAdd(
  projectDir: string,
  target: string,
  createdBranch: string | undefined,
): Promise<void> {
  try {
    const list = await readWorktrees(projectDir);
    if (list.some((item) => !item.isMain && samePath(item.path, target))) {
      await git(projectDir, ['worktree', 'remove', '--force', target], GIT_NETWORK_TIMEOUT_MS);
    }
    await git(projectDir, ['worktree', 'prune']);
    if (createdBranch) await git(projectDir, ['branch', '-D', createdBranch]);
  } catch {
    // Уборка — вежливость, а не обязанность: причина отказа важнее.
  }
}

/**
 * Отказ по длине пути объясняем словами. Windows считает 260 символов на весь
 * путь, и у глубокого репозитория запас съеден его собственными каталогами:
 * сообщение git («Filename too long») называет симптом, но не то единственное,
 * что человек может сделать — включить длинные пути в самой системе.
 */
function explainAddFailure(error: unknown, target: string): unknown {
  if (!(error instanceof GitError) || !/filename too long/i.test(error.message)) return error;
  return new GitError(serverText('worktree-longpath-refused', { target, error: error.message }));
}

/**
 * Грязь копии — только наш же локальный слой?
 *
 * Зеркало кладёт в копию `.mcp.json`, `.env`, `CLAUDE.local.md` — для git это
 * неотслеживаемые или изменённые файлы, и он отказывается убирать такую копию
 * без `--force`. То есть КАЖДАЯ копия панели с рождения «грязная», и человек,
 * нажимая «Убрать», всегда упирался во второе подтверждение — а привычка
 * подтверждать не глядя однажды снесёт копию с настоящей работой.
 *
 * Поэтому панель разбирает грязь по именам: всё, что она сама туда положила
 * (или что лежит под ССЫЛКОЙ на оригинал), за работу не считается. Один путь
 * вне списка — и вопрос остаётся, потому что это уже чужая правка.
 */
async function dirtIsOnlyLocalLayer(
  copyDir: string,
  mirror: WorktreeMirrorSettings | undefined,
): Promise<boolean> {
  let status: string;
  try {
    status = await git(copyDir, ['status', '--porcelain', '-z', '-uall']);
  } catch {
    // Не смогли спросить — значит не знаем; вопрос человеку остаётся.
    return false;
  }
  const paths = parseChurn(status).map((item) => item.path.replace(/\\/g, '/'));
  if (paths.length === 0) return true;
  const settings = effectiveSettings(mirror);
  return paths.every(
    (path) =>
      wanted(path, settings) || LINK_DIRS.some((dir) => path === dir || path.startsWith(`${dir}/`)),
  );
}

/** Сколько раз и с каким шагом ждать, пока папку отпустит только что закрытый процесс. */
const LOCK_PROBE_TRIES = 10;
const LOCK_PROBE_STEP_MS = 300;

function isLockError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
}

/**
 * Проба «папку никто не держит»: переименовать туда и обратно. На Windows
 * каталог, который чей-то cwd или в котором открыт файл, не переименовать, как и
 * не удалить; на остальных ОС проба просто проходит. Выходящему процессу даём
 * несколько сотен миллисекунд: закрытый только что CLI уводит за собой свои MCP.
 */
async function assertCopyUnlocked(dir: string): Promise<void> {
  const probe = `${dir}.unlock-probe-${process.pid}`;
  for (let attempt = 1; ; attempt += 1) {
    try {
      renameSync(dir, probe);
      break;
    } catch (error) {
      if (!isLockError(error)) return;
      if (attempt >= LOCK_PROBE_TRIES) {
        throw coded(
          new GitError('Папку копии держит запущенный процесс — закройте его и повторите'),
          'worktree-copy-locked',
        );
      }
      await new Promise((done) => setTimeout(done, LOCK_PROBE_STEP_MS));
    }
  }
  for (let attempt = 1; ; attempt += 1) {
    try {
      renameSync(probe, dir);
      return;
    } catch (error) {
      if (!isLockError(error) || attempt >= LOCK_PROBE_TRIES) throw error;
      await new Promise((done) => setTimeout(done, LOCK_PROBE_STEP_MS));
    }
  }
}

/**
 * Убрать копию. Путь обязан быть из списка копий ЭТОГО репозитория, основная не
 * удаляется никогда. Пропавший каталог (`prunable`) не удаляют, а подчищают
 * `prune`: удалять там уже нечего, а запись в git осталась.
 *
 * Незакоммиченные правки внутри копии git не отдаст без `--force` — и правильно
 * сделает: это чужая работа, а не мусор. Его отказ уходит человеку кодом
 * `worktree-copy-dirty`.
 */
/**
 * Что `git worktree remove` оставил на Windows: каталоги, в которых лежит
 * junction (npm кладёт так `file:`-зависимость — `node_modules/@scope/lib` на
 * соседний каталог копии). Git стирает цель и все файлы, а каталоги со ссылкой
 * внутри не трогает: копия «убрана», папка цела, и ту же ветку не завести.
 *
 * Ссылку снимаем, не заходя в неё; пустые каталоги убираем. Обычный файл —
 * значит, это не остатки git, а чья-то работа: такой каталог остаётся как есть.
 */
async function sweepLinkShell(dir: string): Promise<boolean> {
  let stats;
  try {
    stats = await lstat(dir);
  } catch {
    return true;
  }
  if (stats.isSymbolicLink()) {
    // Junction и ссылка на каталог на Windows снимаются как каталог.
    await unlink(dir).catch(() => rmdir(dir));
    return true;
  }
  if (!stats.isDirectory()) return false;
  let empty = true;
  for (const name of await readdir(dir)) {
    if (!(await sweepLinkShell(join(dir, name)))) empty = false;
  }
  if (!empty) return false;
  await rmdir(dir);
  return true;
}

export async function removeWorktree(
  projectDir: string,
  target: string,
  force = false,
  /** Тот же `.claude.json`: вместе с копией уходит и её запись доступа. */
  claudeJsonPath?: string,
  /** Шаблоны зеркала проекта: по ним отличаем свой слой от работы человека. */
  mirror?: WorktreeMirrorSettings,
  /**
   * Отпустить копию до удаления: закрыть свои процессы с cwd в ней. Зовётся
   * только для настоящей копии этого репозитория (не основной) и может отказать.
   */
  release?: (path: string) => Promise<void>,
): Promise<GitOutput> {
  await requireRepo(projectDir);
  const list = await readWorktrees(projectDir);
  const entry = list.find((item) => samePath(item.path, target));
  if (!entry)
    throw coded(new GitError('Такой рабочей копии в этом репозитории нет'), 'worktree-not-in-repo');
  if (entry.isMain)
    throw coded(
      new GitError('Это основная рабочая копия — её удалить нельзя'),
      'worktree-main-undeletable',
    );

  // Папку держит процесс (cwd простаивающего CLI, открытый файл) — отказ ДО
  // всего, что меняет диск: `git worktree remove` стёр бы файлы, снял копию с
  // учёта и споткнулся о сам каталог, оставив полкопии (живой прогон 25.09).
  if (!entry.prunable) {
    await release?.(entry.path);
    await assertCopyUnlocked(entry.path);
  }

  // Запись доступа снимается ДО удаления каталога: после `worktree remove`
  // путь уже не проверить, а мёртвая запись досталась бы следующей ветке с тем
  // же именем — вместе с доверием, которого ей никто не давал.
  if (claudeJsonPath) dropProjectAccess(claudeJsonPath, entry.path);

  if (entry.prunable) {
    await git(projectDir, ['worktree', 'prune']);
    return {
      output: 'Каталога копии больше нет — запись убрана',
      outputCode: 'worktree-pruned',
    };
  }

  // Ссылки снимаются ДО git: он про них не знает и оставил бы их на диске, а
  // человек прочитал бы «копия убрана» и не смог завести ту же ветку снова.
  unlinkSharedDirs(entry.path, projectDir);

  // Прогоны блока «Тесты», сделанные в копии, переживают копию (F-5): в
  // историю основного — до удаления. Не перенеслось — копия остаётся, иначе
  // удаление молча стёрло бы чужие результаты.
  const carried = carryCopyRuns(entry.path, projectDir);
  if (carried.failed > 0)
    throw coded(
      new GitError(
        `Прогоны блока «Тесты» из копии не перенеслись (${carried.failed}) — копия оставлена`,
      ),
      'worktree-runs-carry-failed',
      { count: String(carried.failed) },
    );

  // Своя же грязь вопросом человеку быть не должна.
  const forced = force || (await dirtIsOnlyLocalLayer(entry.path, mirror));

  const args = ['worktree', 'remove', ...(forced ? ['--force'] : []), entry.path];
  let out: string;
  try {
    out = await git(projectDir, args, GIT_NETWORK_TIMEOUT_MS);
  } catch (error) {
    // Отказ git из-за правок — ожидаемый ответ, а не сбой: человеку — своими
    // словами и с кодом, а не сырым `fatal: … use --force`.
    if (error instanceof GitError && /modified or untracked files/i.test(error.message)) {
      throw coded(
        new GitError(
          'В копии есть незакоммиченные правки — закоммитьте или уберите их и повторите',
        ),
        'worktree-copy-dirty',
      );
    }
    throw error;
  }
  await sweepLinkShell(entry.path);
  if (carried.runs > 0)
    return {
      output: `Копия ${entry.path} убрана, её прогоны блока «Тесты» (${carried.runs}) перенесены в историю проекта`,
      outputCode: 'worktree-removed-runs',
      outputParams: { path: entry.path, runs: String(carried.runs) },
    };
  return gitOutput(out, `Копия ${entry.path} убрана`, 'worktree-removed', { path: entry.path });
}
