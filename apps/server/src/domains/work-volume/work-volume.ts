import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, statfsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ConfigView, WorkVolumeSection } from '@agentdeck/contracts/core/config';
import { logicalCopyPath, mirroredHolder } from '@agentdeck/contracts/copy-location';
import {
  workVolumeStatusOf,
  type CoreWorkVolumeReply,
  type WorkVolumeStatus,
} from '@agentdeck/contracts/work-volume';
import { createCoreIdentityDeps } from '../../lib/listen-identity/listen-identity.ts';
import { coreHomeOf } from '../../lib/hop-recorder.mjs';
import { forwardToCore, locateCore, verifyCore } from '../core-proxy/core-proxy.ts';

/**
 * Рабочий том глазами панели (S6). Настройку `workVolume` пишет только человек через ядро
 * (строгий раздел с доказательством страницы), панель её лишь читает — тем же путём, что
 * пересылка (`procs.json`, сверка личности ядра). Ответ кэшируется; синхронные читатели
 * (узнавание копий, путь новой копии) берут последний известный, устаревший освежается в фоне.
 *
 * Два разных вопроса:
 * - УЗНАТЬ копию на томе (`recognitionRoot`) — по корню раздела, включён он или нет: копии,
 *   выложенные до выключения, остаются копиями своего проекта.
 * - ПОЛОЖИТЬ новое на том (`copyHolder`, `tempRoot`, `mutateRoot`) — только если раздел включён,
 *   ядро ответило недавно, корень есть на диске и места на нём не меньше порога; иначе — прежние
 *   места. Сбой никогда не останавливает работу: прежнее место и есть откат.
 */

/** Каталог панели под корнем тома: `<корень>/agentdeck/…`. */
export const VOLUME_PANEL_DIR = 'agentdeck';
/** Порог места по умолчанию — как у диска ядра (меньшее из 10 ГиБ и 5 %). */
const DEFAULT_MIN_BYTES = 10 * 2 ** 30;
const DEFAULT_MIN_FRACTION = 0.05;
const TTL_MS = 30_000;

export interface WorkVolumeViewDeps {
  /** Раздел настройки ядра (`null` — нет раздела); бросает, если ядро не ответило. */
  readSection: () => Promise<WorkVolumeSection | null>;
  now?: () => number;
  ttlMs?: number;
  /** Свободно и всего на томе корня; `undefined` — не прочиталось (внешняя граница — ОС). */
  space?: (root: string) => { free: number; total: number } | undefined;
  exists?: (path: string) => boolean;
}

export interface WorkVolumeView {
  /** Корень раздела для узнавания копий (включён раздел или нет); `undefined` — раздела нет. */
  recognitionRoot(): string | undefined;
  /** Путь, который копия на томе представляет рядом с основной копией; иначе — как есть. */
  logicalPath(path: string): string;
  /** Каталог копий репозитория на томе или `undefined` — соседняя раскладка. */
  copyHolder(mainPath: string): string | undefined;
  /** База временных каталогов прогонов панели: `<корень>/agentdeck/tmp/panel`. */
  tempRoot(): string | undefined;
  /** Каталог копий проверок мутацией: `<корень>/agentdeck/mutate`. */
  mutateRoot(): string | undefined;
  /** Прочитать раздел, если ответ устарел или его не было (асинхронные пути перед решением). */
  ready(): Promise<void>;
}

interface Known {
  section: WorkVolumeSection | null;
  at: number;
  /** Ядро ответило при последнем чтении. */
  reachable: boolean;
}

function realSpace(root: string): { free: number; total: number } | undefined {
  try {
    const s = statfsSync(root);
    return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
  } catch {
    return undefined;
  }
}

export function createWorkVolumeView(deps: WorkVolumeViewDeps): WorkVolumeView {
  const now = deps.now ?? Date.now;
  const ttl = deps.ttlMs ?? TTL_MS;
  const space = deps.space ?? realSpace;
  const exists = deps.exists ?? existsSync;
  let known: Known | undefined;
  let inFlight: Promise<void> | undefined;

  function read(): Promise<void> {
    inFlight ??= deps
      .readSection()
      .then(
        (section) => {
          known = { section, at: now(), reachable: true };
        },
        () => {
          // Ядро не ответило: корень для узнавания остаётся прежним, класть на том — нельзя.
          known = { section: known?.section ?? null, at: now(), reachable: false };
        },
      )
      .finally(() => {
        inFlight = undefined;
      });
    return inFlight;
  }

  function stale(): boolean {
    return !known || now() - known.at >= ttl;
  }

  function current(): Known | undefined {
    if (stale()) void read();
    return known;
  }

  /** Корень, на который сейчас можно класть: раздел включён, ядро ответило, корень есть, места хватает. */
  function usableRoot(want: 'copies' | 'temp'): string | undefined {
    const k = current();
    const s = k?.section;
    if (!k?.reachable || !s?.enabled || s[want] === false) return undefined;
    if (!exists(s.root)) return undefined;
    const got = space(s.root);
    if (!got) return undefined;
    const floor =
      s.minFreeBytes ?? Math.min(DEFAULT_MIN_BYTES, Math.floor(got.total * DEFAULT_MIN_FRACTION));
    return got.free >= floor ? s.root : undefined;
  }

  return {
    recognitionRoot: () => current()?.section?.root,
    logicalPath(path) {
      const root = current()?.section?.root;
      return root ? logicalCopyPath(path, root) : path;
    },
    copyHolder(mainPath) {
      const root = usableRoot('copies');
      return root ? (mirroredHolder(mainPath, root) ?? undefined) : undefined;
    },
    tempRoot() {
      const root = usableRoot('temp');
      return root ? join(root, VOLUME_PANEL_DIR, 'tmp', 'panel') : undefined;
    },
    mutateRoot() {
      const root = usableRoot('copies');
      return root ? join(root, VOLUME_PANEL_DIR, 'mutate') : undefined;
    },
    async ready() {
      if (stale()) await read();
    },
  };
}

/** Раздел `workVolume` действующей настройки ядра через пересылку (сверка личности до токена). */
export function coreWorkVolumeSection(home: () => string = () => coreHomeOf()) {
  const read = coreReader<ConfigView>(home, '/v1/config');
  return async (): Promise<WorkVolumeSection | null> => (await read()).doc.workVolume ?? null;
}

let shared: WorkVolumeView | undefined;

/**
 * Вид без тома — не Windows: настройки там нет (см. контракт `work-volume`), ядро не спрашивается,
 * ничего не узнаётся и не кладётся.
 */
export const NO_WORK_VOLUME_VIEW: WorkVolumeView = {
  recognitionRoot: () => undefined,
  logicalPath: (path) => path,
  copyHolder: () => undefined,
  tempRoot: () => undefined,
  mutateRoot: () => undefined,
  ready: async () => undefined,
};

/** Один вид тома на процесс панели: кэш общий у копий, узнавания и прогонов. */
export function workVolumeView(platform: string = process.platform): WorkVolumeView {
  shared ??=
    platform === 'win32'
      ? createWorkVolumeView({ readSection: coreWorkVolumeSection() })
      : NO_WORK_VOLUME_VIEW;
  return shared;
}

/** Подмена общего вида (тесты сцены сервера); `undefined` — вернуть настоящий. */
export function setWorkVolumeView(view: WorkVolumeView | undefined): void {
  shared = view;
}

export interface PanelRunTemp {
  /** TEMP/TMP/TMPDIR прогона; пусто — том выключен, окружение не трогается. */
  env: Record<string, string>;
  /** Снять каталог прогона (конец прогона); без тома — ничего. */
  release(): void;
}

/**
 * Каталог панели на томе: короткий отпечаток её каталога данных. Том один на машину, а стендов
 * панели на ней несколько (рабочий, стенды копий, съёмка): уборка одного не трогает чужое.
 */
export function panelScopeOf(appData: string): string {
  return createHash('sha256').update(resolve(appData).toLowerCase()).digest('hex').slice(0, 12);
}

/**
 * Временный каталог прогона панели (мутация, автотесты) на томе: `<база>/<панель>/<runId>`,
 * снимается в конце прогона. Тома нет — пустая добавка, прогон идёт с временным каталогом сервера.
 */
export function panelRunTemp(
  runId: string,
  view: WorkVolumeView = workVolumeView(),
  scope?: string,
): PanelRunTemp {
  const base = view.tempRoot();
  if (!base) return { env: {}, release: () => undefined };
  const dir = scope ? join(base, scope, runId) : join(base, runId);
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    return { env: {}, release: () => undefined };
  }
  return {
    env: { TEMP: dir, TMP: dir, TMPDIR: dir },
    release: () => rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }),
  };
}

/**
 * Возраст, после которого каталог прогона — остаток: прогон панели сутки не живёт (у автотестов и
 * проверок поломкой свои потолки). Моложе — не трогается: раннер автотестов переживает перезапуск
 * панели, и его TEMP в этот момент ещё занят.
 */
export const PANEL_RUN_TEMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Имена каталогов прогонов панели (`panelRunTemp` у мутации и автотестов). */
const RUN_DIR = /^(?:e2e|mutation)-/;

/**
 * Уборка остатков временных каталогов прогонов (S7): упавшая панель не успевает снять каталог
 * прогона. Убирается только своё — каталог этой панели (`panelScopeOf`) и каталоги прогонов без
 * отпечатка панели (раскладка до него), и только старше `maxAgeMs`. Корень — корень раздела, даже
 * если том выключен: остатки, положенные до выключения, тоже свои. Занятое процессом — пропуск,
 * снимется следующей уборкой.
 */
export async function sweepPanelRunTemp(
  appData: string,
  view: WorkVolumeView = workVolumeView(),
  options: { now?: number; maxAgeMs?: number } = {},
): Promise<number> {
  await view.ready();
  const root = view.recognitionRoot();
  if (!root) return 0;
  const cutoff = (options.now ?? Date.now()) - (options.maxAgeMs ?? PANEL_RUN_TEMP_MAX_AGE_MS);
  const base = join(root, VOLUME_PANEL_DIR, 'tmp', 'panel');
  return (
    sweepOlderThan(join(base, panelScopeOf(appData)), cutoff, () => true) +
    sweepOlderThan(base, cutoff, (name) => RUN_DIR.test(name))
  );
}

function sweepOlderThan(dir: string, cutoff: number, pick: (name: string) => boolean): number {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let swept = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !pick(entry.name)) continue;
    const path = join(dir, entry.name);
    try {
      if (statSync(path).mtimeMs >= cutoff) continue;
      rmSync(path, { recursive: true, force: true, maxRetries: 2, retryDelay: 200 });
      swept += 1;
    } catch {
      // Каталог держит живой процесс — снимется следующей уборкой.
    }
  }
  return swept;
}

/**
 * Читатель ядра через пересылку (сверка личности до токена); не ответило — бросает. Сверка
 * личности одна на читателя: её кэш живости процесса ядра переживает вызовы.
 */
function coreReader<T>(home: () => string, path: string): () => Promise<T> {
  const identity = createCoreIdentityDeps();
  return async () => {
    const core = locateCore(home());
    if ('missing' in core) throw new Error(core.missing);
    const proven = await verifyCore(core, identity(core.entry.port));
    if (!('value' in proven)) throw new Error('core entry not verified');
    const res = await forwardToCore(core, { method: 'GET', path });
    if (!res.ok) throw new Error(`GET ${path}: ${res.status}`);
    return (await res.json()) as T;
  };
}

let sharedReply: (() => Promise<CoreWorkVolumeReply>) | undefined;

/** Рабочий том глазами ядра (`GET /v1/work-volume`): раздел, замер и вердикт. */
export function coreWorkVolumeReply(home: () => string = () => coreHomeOf()) {
  return coreReader<CoreWorkVolumeReply>(home, '/v1/work-volume');
}

/**
 * Сводка для карточки настроек (`GET /api/work-volume`): вердикт ядра — оно решает, куда идут
 * копии задач и временные каталоги сессий; не ответило — `core-down` с причиной, и на том тогда
 * ничего не кладётся (тот же откат, что у вида панели). Не Windows — `not-needed` без вопроса ядру.
 */
export async function workVolumeStatus(
  read?: () => Promise<CoreWorkVolumeReply>,
  platform: string = process.platform,
): Promise<WorkVolumeStatus> {
  if (platform !== 'win32') return workVolumeStatusOf({ applicable: false });
  try {
    return workVolumeStatusOf(await (read ?? (sharedReply ??= coreWorkVolumeReply()))());
  } catch (error) {
    return workVolumeStatusOf({ down: error instanceof Error ? error.message : String(error) });
  }
}
