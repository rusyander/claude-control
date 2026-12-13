/**
 * Рабочий том (настройка ядра `workVolume`) глазами панели: ответ ядра `GET /v1/work-volume`
 * (его собственный вердикт — ядро решает, куда кладутся копии задач и временные каталоги сессий)
 * и сводка панели `GET /api/work-volume`, которую рисует карточка в «Настройках». Пишет раздел
 * только человек — `POST /v1/config` со строгим судом; здесь только чтение.
 *
 * Настройка есть только в Windows: выигрыш Dev Drive дают режим производительности Microsoft
 * Defender (проверка файла не задерживает его открытие) и ReFS. В Linux и macOS нет ни проверки
 * каждого файла антивирусом, ни медленной для мелких файлов файловой системы — там ядро отвечает
 * `{ applicable: false }`, а карточка говорит, что настройка не нужна.
 */

/** Факты тома под корнем — то, что сказала ОС (`Get-Volume`). */
export interface WorkVolumeFacts {
  /** Тип ФС (`ReFS`, `NTFS`, …). */
  fs: string;
  label: string;
  freeBytes: number;
  sizeBytes: number;
  /** `Healthy` или то, что сказала ОС. */
  health: string;
}

/** Раздел настройки глазами ядра: выключен, не прошёл схему или включён (с умолчаниями). */
export type CoreWorkVolumeSetting =
  | { state: 'off' }
  | { state: 'issue'; reason: string }
  | { state: 'on'; root: string; copies: boolean; temp: boolean };

/** Ответ ядра `GET /v1/work-volume`; не Windows — только `{ applicable: false }`. */
export type CoreWorkVolumeReply =
  | { applicable: false }
  | {
      applicable: true;
      setting: CoreWorkVolumeSetting;
      /** Замер тома; `null` — раздел не включён или том не измерен. */
      volume: WorkVolumeFacts | null;
      /** Порог свободного места; `null` — нет замера. */
      floorBytes: number | null;
      /** Годен ли том для ядра; `null` — раздел не включён. */
      verdict: null | { ok: true } | { ok: false; reason: string };
    };

/**
 * Состояние карточки:
 * - `not-needed` — не Windows: настройки нет, переносить нечего;
 * - `core-down` — ядро не ответило: раздел неизвестен, на том ничего не кладётся;
 * - `issue` — раздел не прошёл схему ядра и не действует;
 * - `off` — выключен (по умолчанию);
 * - `ready` — включён, том годен: копии задач и временные каталоги идут на него;
 * - `fallback` — включён, но том не годен (нет, нездоров, мало места): прежние места, причина.
 */
export type WorkVolumeState = 'not-needed' | 'core-down' | 'issue' | 'off' | 'ready' | 'fallback';

/** Сводка панели `GET /api/work-volume`. */
export interface WorkVolumeStatus {
  state: WorkVolumeState;
  /** Корень включённого раздела; иначе `null`. */
  root: string | null;
  copies: boolean;
  temp: boolean;
  /** Причина `core-down`, `issue` или `fallback`; иначе `null`. */
  reason: string | null;
  volume: WorkVolumeFacts | null;
  floorBytes: number | null;
  /** Корень, который окно включения предлагает, если раздела ещё нет. */
  defaultRoot: string;
}

/** Предложенный корень: каталог на Dev Drive (`V:` — буква, которую предлагает подсказка создания). */
export const WORK_VOLUME_DEFAULT_ROOT = 'V:\\wt';

/** Сводка панели по ответу ядра; ядро не ответило — `core-down` с причиной. */
export function workVolumeStatusOf(
  reply: CoreWorkVolumeReply | { down: string },
): WorkVolumeStatus {
  const base = {
    root: null,
    copies: true,
    temp: true,
    reason: null,
    volume: null,
    floorBytes: null,
    defaultRoot: WORK_VOLUME_DEFAULT_ROOT,
  };
  if ('down' in reply) return { ...base, state: 'core-down', reason: reply.down };
  if (!reply.applicable) return { ...base, state: 'not-needed' };
  const setting = reply.setting;
  if (setting.state === 'off') return { ...base, state: 'off' };
  if (setting.state === 'issue') return { ...base, state: 'issue', reason: setting.reason };
  const on = {
    ...base,
    root: setting.root,
    copies: setting.copies,
    temp: setting.temp,
    volume: reply.volume,
    floorBytes: reply.floorBytes,
  };
  if (reply.verdict?.ok) return { ...on, state: 'ready' };
  return {
    ...on,
    state: 'fallback',
    reason: reply.verdict && !reply.verdict.ok ? reply.verdict.reason : 'not measured yet',
  };
}
