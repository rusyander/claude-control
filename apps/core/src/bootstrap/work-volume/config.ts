import { readCoreConfig, sectionProblem } from '../../platform/core-config/read.ts';

/**
 * Чтение раздела `workVolume` настройки ядра (идиом `forge-wiring/poll-config.ts`): одним читателем
 * на каждое обращение — правка через API действует со следующего решения, правка мимо API (дрейф)
 * не действует. Файла или раздела нет, `enabled: false`, файл не читается или раздел не прошёл
 * схему — выключено, причина сохранена (её покажет панель). Пишет раздел только человек.
 */

export interface WorkVolumeSetting {
  root: string;
  /** Копии задач на томе. */
  copies: boolean;
  /** Временные каталоги сессий, проверок, мутаций и установок на томе. */
  temp: boolean;
  /** Порог свободного места; нет — порог диска ядра (`DEFAULT_DISK_THRESHOLD`). */
  minFreeBytes?: number;
}

/**
 * `issue` — выключено не человеком, а сбоем: файл не читается или раздел не прошёл схему (панель
 * показывает это ошибкой раздела, а не «выключено»).
 */
export type WorkVolumeRead = { on: WorkVolumeSetting } | { off: string; issue?: true };

export function workVolumeOf(configPath: string): WorkVolumeRead {
  const read = readCoreConfig({ config: configPath });
  if ('absent' in read) return { off: 'no core config' };
  if ('unknown' in read) return { off: `core config unreadable: ${read.unknown}`, issue: true };
  const problem = sectionProblem(read.value, 'workVolume');
  if (problem) return { off: problem, issue: true };
  const section = read.value.doc.workVolume;
  if (!section) return { off: 'no workVolume section' };
  if (!section.enabled) return { off: 'disabled' };
  return {
    on: {
      root: section.root,
      copies: section.copies ?? true,
      temp: section.temp ?? true,
      ...(section.minFreeBytes === undefined ? {} : { minFreeBytes: section.minFreeBytes }),
    },
  };
}
