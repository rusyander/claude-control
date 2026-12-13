import { join } from 'node:path';
import { mirroredHolder } from '@agentdeck/contracts/copy-location';
import type { Fact } from '@agentdeck/contracts/core/facts';
import type { CoreWorkVolumeReply } from '@agentdeck/contracts/work-volume';
import { DEFAULT_DISK_THRESHOLD } from '../../platform/machine.ts';
import type { DiskThreshold } from '../../platform/machine.types.ts';
import { currentOs, type OsKind } from '../../platform/os-kind.ts';
import { volumeHealth, volumeVerdict, type VolumeFacts } from '../../platform/work-volume.ts';
import { workVolumeOf, type WorkVolumeRead, type WorkVolumeSetting } from './config.ts';

/**
 * Решения рабочего тома для ядра (S5): куда класть копию репозитория и где база временных
 * каталогов. Настройку читает на каждом решении (`workVolumeOf`), здоровье тома — с кэшем 60 с:
 * запрос PowerShell стоит секунду, а база временных каталогов спрашивается синхронно (очередь
 * проверок, каталог вопроса), поэтому `tempBase()` отвечает последним известным вердиктом и, если
 * он устарел, освежает его в фоне. Нездоровый, отсутствующий или малый том — тихий откат к прежним
 * местам и одна заметка `work-volume.fallback` на каждую новую причину; включение тома ничего не
 * останавливает.
 *
 * Только Windows (выигрыш Dev Drive — режим производительности Defender и ReFS): в Linux и macOS
 * раздел не действует — копии рядом с репозиторием, временные каталоги на прежних местах, том не
 * меряется и заметок нет, а вид для панели — `{ applicable: false }`.
 */

/** Каталог ядра под корнем тома: `<корень>/agentdeck/tmp` — база временных каталогов задач. */
export const VOLUME_TEMP_DIR = ['agentdeck', 'tmp'] as const;

export type CopyPlacement =
  /** Копия ложится в `holder` (зеркало пути основной копии под корнем тома). */
  | { holder: string; root: string; threshold: DiskThreshold }
  /** Соседняя раскладка по настройке или по пути (UNC, уже на томе) — без заметки. */
  | { sibling: string }
  /** Том включён, но не годен — соседняя раскладка и заметка с причиной. */
  | { fallback: string };

export interface WorkVolume {
  copyHolder(mainPath: string): Promise<CopyPlacement>;
  /**
   * База временных каталогов на томе или `undefined` — прежние места. Синхронно: последний
   * вердикт (до первого замера — прежние места, замер уходит в фон). Для очереди проверок.
   */
  tempBase(): string | undefined;
  /** То же, но с вердиктом не старше срока кэша: ждёт замер, если его нет или он устарел. */
  freshTempBase(): Promise<string | undefined>;
  /** Свежий вердикт здоровья (загрузка ядра, тесты). */
  refresh(): Promise<void>;
  /**
   * Вид для панели (`GET /v1/work-volume`): раздел, замер и вердикт с той же меркой, что у копий.
   * Только чтение — заметку отката не пишет (её пишут решения), замер берёт из кэша.
   */
  status(): Promise<CoreWorkVolumeReply>;
}

export interface WorkVolumeDeps {
  configPath: string;
  health?: (root: string) => Promise<Fact<VolumeFacts>>;
  note?: (event: string, data: Record<string, unknown>) => void;
  os?: OsKind;
  now?: () => number;
  ttlMs?: number;
}

const HEALTH_TTL_MS = 60_000;

/** Причина «выключено» вне Windows (копия рядом, без заметки). */
export const NOT_WINDOWS = 'work volume is Windows-only';

/** Порог места тома: свой из настройки или порог диска ядра (меньшее из 10 ГиБ и 5 %). */
export function volumeThreshold(setting: WorkVolumeSetting): DiskThreshold {
  return setting.minFreeBytes === undefined
    ? DEFAULT_DISK_THRESHOLD
    : { minBytes: setting.minFreeBytes, minFraction: 1 };
}

function minFree(t: DiskThreshold, sizeBytes: number): number {
  return Math.min(t.minBytes, Math.floor(sizeBytes * t.minFraction));
}

export function createWorkVolume(deps: WorkVolumeDeps): WorkVolume {
  const windows = (deps.os ?? currentOs()) === 'win32';
  const health = deps.health ?? ((root: string) => volumeHealth(root));
  const now = deps.now ?? Date.now;
  const ttl = deps.ttlMs ?? HEALTH_TTL_MS;
  const cache = new Map<string, { at: number; fact: Fact<VolumeFacts> }>();
  const inFlight = new Map<string, Promise<Fact<VolumeFacts>>>();
  let noted: string | undefined;

  function measure(root: string): Promise<Fact<VolumeFacts>> {
    const running = inFlight.get(root);
    if (running) return running;
    const job = health(root)
      .catch((error: unknown): Fact<VolumeFacts> => ({ unknown: String(error) }))
      .then((fact) => {
        cache.set(root, { at: now(), fact });
        inFlight.delete(root);
        return fact;
      });
    inFlight.set(root, job);
    return job;
  }

  async function factOf(root: string): Promise<Fact<VolumeFacts>> {
    const hit = cache.get(root);
    if (hit && now() - hit.at < ttl) return hit.fact;
    return measure(root);
  }

  function judge(setting: WorkVolumeSetting, fact: Fact<VolumeFacts>) {
    const size = 'value' in fact ? fact.value.sizeBytes : 0;
    const verdict = volumeVerdict(fact, setting.root, minFree(volumeThreshold(setting), size));
    if (verdict.ok) noted = undefined;
    else if (noted !== verdict.reason) {
      noted = verdict.reason;
      deps.note?.('work-volume.fallback', { root: setting.root, reason: verdict.reason });
    }
    return verdict;
  }

  /** Действующий раздел: не Windows — выключен всегда, раздел файла не читается. */
  function settingOf(): WorkVolumeRead {
    return windows ? workVolumeOf(deps.configPath) : { off: NOT_WINDOWS };
  }

  return {
    async copyHolder(mainPath) {
      const read = settingOf();
      if ('off' in read) return { sibling: read.off };
      if (!read.on.copies) return { sibling: 'copies off' };
      const holder = mirroredHolder(mainPath, read.on.root);
      if (holder === null) return { sibling: 'repository is on the volume or not a local path' };
      const verdict = judge(read.on, await factOf(read.on.root));
      if (!verdict.ok) return { fallback: verdict.reason };
      return { holder, root: read.on.root, threshold: volumeThreshold(read.on) };
    },
    tempBase() {
      const read = settingOf();
      if ('off' in read || !read.on.temp) return undefined;
      const hit = cache.get(read.on.root);
      if (!hit || now() - hit.at >= ttl) void measure(read.on.root);
      if (!hit) return undefined;
      return judge(read.on, hit.fact).ok ? join(read.on.root, ...VOLUME_TEMP_DIR) : undefined;
    },
    async freshTempBase() {
      const read = settingOf();
      if ('off' in read || !read.on.temp) return undefined;
      const verdict = judge(read.on, await factOf(read.on.root));
      return verdict.ok ? join(read.on.root, ...VOLUME_TEMP_DIR) : undefined;
    },
    async refresh() {
      const read = settingOf();
      if ('off' in read) return;
      judge(read.on, await measure(read.on.root));
    },
    async status() {
      // Настройка есть только в Windows: в Linux и macOS переносить нечего (см. контракт).
      if (!windows) return { applicable: false };
      const read = workVolumeOf(deps.configPath);
      if ('off' in read) {
        return {
          applicable: true,
          setting: read.issue ? { state: 'issue', reason: read.off } : { state: 'off' },
          volume: null,
          floorBytes: null,
          verdict: null,
        };
      }
      const { root, copies, temp } = read.on;
      const fact = await factOf(root);
      const volume = 'value' in fact ? fact.value : null;
      const floorBytes = volume ? minFree(volumeThreshold(read.on), volume.sizeBytes) : null;
      const verdict = volumeVerdict(fact, root, floorBytes ?? 0);
      return {
        applicable: true,
        setting: { state: 'on', root, copies, temp },
        volume,
        floorBytes,
        verdict: verdict.ok ? { ok: true } : { ok: false, reason: verdict.reason },
      };
    },
  };
}

type Note = (event: string, data: Record<string, unknown>) => void;

const shared = new Map<string, { volume: WorkVolume; note?: Note }>();

/**
 * Один на дом ядра: кэш здоровья общий у дороги сессии, очереди проверок и копий. Заметки идут в
 * первый названный журнал ядра, кто бы ни создал том первым (очередь проверок журнала не передаёт).
 */
export function workVolumeFor(configPath: string, note?: Note): WorkVolume {
  let got = shared.get(configPath);
  if (!got) {
    const entry: { volume?: WorkVolume; note?: Note } = {};
    entry.volume = createWorkVolume({ configPath, note: (e, d) => entry.note?.(e, d) });
    got = entry as { volume: WorkVolume; note?: Note };
    shared.set(configPath, got);
  }
  if (note && !got.note) got.note = note;
  return got.volume;
}
