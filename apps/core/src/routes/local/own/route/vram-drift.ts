import type { GpuMemory } from '../../../../platform/gpu.ts';
import { gib } from './types.ts';

/** Память карты аренды: база до загрузки и чтение сразу после подтверждённой загрузки. */
export interface VramMarks {
  baselineUsedBytes: number;
  baselineDevices?: Record<string, number>;
  loadedUsedBytes: number;
  loadedDevices?: Record<string, number>;
  /**
   * Оценка модели по подбору (`fit.ts`: файл + запас или раскладка вызывающего): след выше неё —
   * чужой рост в окне загрузки, а не модель (ревью 1h, R2). Нет — след не ограничен.
   */
  footprintCapBytes?: number;
}

export type DriftVerdict = { leak: false; text: string } | { leak: true; text: string };

/**
 * Память не вернулась к базе ± допуск, а дерево сервера доказанно снято. WDDM не даёт памяти по
 * процессам, а за долгую задачу растут чужие программы рабочего стола (прогон P11 15.11: +0.47 GiB
 * без единого llama-процесса). Сбежавший потомок сервера держит модель — почти весь её след
 * (загружено − база). Поэтому утечка — излишек от половины следа и выше, на всей карте или на
 * одной карте; меньший излишек назван, но аренде не приписан. Карта без следа (нет чтения после
 * загрузки) судится по-старому: любой излишек сверх допуска — утечка. След не больше оценки модели
 * по подбору: чужой рост в окне загрузки не раздувает его и не ослабляет правило.
 */
export function driftVerdict(now: GpuMemory, marks: VramMarks, tolerance: number): DriftVerdict {
  const used = now.devices.reduce((sum, device) => sum + device.usedBytes, 0);
  const excess = used - marks.baselineUsedBytes;
  const cap = marks.footprintCapBytes ?? Infinity;
  const read = marks.loadedUsedBytes - marks.baselineUsedBytes;
  const footprint = Math.min(read, cap);
  const named: string[] = [];
  let leak = excess > tolerance && excess * 2 >= footprint;
  for (const device of now.devices) {
    const base = marks.baselineDevices?.[device.id];
    if (base === undefined) continue;
    const over = device.usedBytes - base;
    if (over <= tolerance) continue;
    const loaded = marks.loadedDevices?.[device.id];
    const own = loaded === undefined ? undefined : Math.min(loaded - base, cap);
    if (own === undefined || over * 2 >= own) leak = true;
    named.push(
      `device ${device.id} excess ${gib(over)}, footprint ${own === undefined ? 'unread' : gib(own)}`,
    );
  }
  const capped = read > cap ? ` (read ${gib(read)}, capped at the model estimate)` : '';
  const numbers = `excess ${gib(excess)}, load footprint ${gib(footprint)}${capped}${named.length > 0 ? `; ${named.join('; ')}` : ''}`;
  if (leak) return { leak: true, text: `${numbers}; at least half the footprint` };
  return {
    leak: false,
    text: `${numbers}; below half the footprint; not attributable: server tree proven stopped`,
  };
}
