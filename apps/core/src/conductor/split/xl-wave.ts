/**
 * Волна детей XL в журнале родителя (сигнал `xl-children`, Q-2 s11): какой частью какой ребёнок
 * создан и какая часть отказана. Часть названа МЕСТОМ (1..n) в полном упорядоченном списке
 * деления — тем же, из которого выводится `cmdId` ребёнка (`children.ts` `itemCmdId`), — а не
 * именем. Имя части пишет модель, а маска секретов журнала читает деталь сигнала одной строкой:
 * «…body key minor": "<id>"» она приняла за пару ключ–секрет и спрятала id ребёнка — родитель не
 * нашёл ребёнка («child task not found») и кончился красным (эталон этапа 13, ts-l-01). Места и
 * id идут в детали первыми, до любого текста модели (`problems`, причины отказа).
 */

/** Ребёнок части: место части в упорядоченном списке деления (с 1) и id его задачи. */
export interface XlWaveChild {
  unit: number;
  taskId: string;
}

/** Отказ части при создании: место и причина словами. */
export interface XlWaveRefusal {
  unit: number;
  why: string;
}

/** Итог создания волны детей. */
export interface XlWave {
  children: XlWaveChild[];
  refusedUnits: XlWaveRefusal[];
  /** id созданных детей — лента панели показывает их фактом `tasks`. */
  taskIds: string[];
  /** Проблемы словами (имя части: причина) — для ленты и отказа запуска. */
  problems: string[];
}

/** Деталь сигнала волны: места и id — первыми, текст модели — после. */
export function waveDetail(wave: Partial<XlWave> & Pick<XlWave, 'taskIds' | 'problems'>): string {
  return JSON.stringify({
    children: wave.children ?? [],
    refusedUnits: wave.refusedUnits ?? [],
    taskIds: wave.taskIds,
    problems: wave.problems,
  });
}

/** Что волна говорит о частях: имя части → id ребёнка и имя части → причина отказа. */
export interface WaveFacts {
  byName: Map<string, string>;
  refused: Map<string, string>;
}

interface RawWave {
  children?: unknown;
  refusedUnits?: unknown;
  byName?: unknown;
  refused?: unknown;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function placed<T extends { unit: number }>(
  rows: unknown,
  ordered: readonly { name: string }[],
  valid: (row: Record<string, unknown>) => row is Record<string, unknown> & T,
): [string, T][] {
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row) => {
    if (!isRecord(row) || !valid(row) || !Number.isInteger(row.unit)) return [];
    const unit = ordered[row.unit - 1];
    return unit ? [[unit.name, row as T]] : [];
  });
}

/**
 * Деталь сигнала волны → факты по именам частей `ordered`; `null` — не JSON или волна до Q-2
 * (только `taskIds`, без частей): по такой зависимостей не найти, и родитель кончается на запуске.
 */
export function readWave(
  detail: string | undefined,
  ordered: readonly { name: string }[],
): WaveFacts | null {
  let raw: unknown;
  try {
    raw = JSON.parse(detail ?? '{}');
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  const wave = raw as RawWave;
  const byName = new Map<string, string>();
  const refused = new Map<string, string>();
  if (Array.isArray(wave.children)) {
    const childRow = (r: Record<string, unknown>): r is Record<string, unknown> & XlWaveChild =>
      typeof r.taskId === 'string';
    const refusalRow = (r: Record<string, unknown>): r is Record<string, unknown> & XlWaveRefusal =>
      typeof r.why === 'string';
    for (const [name, c] of placed(wave.children, ordered, childRow)) byName.set(name, c.taskId);
    for (const [name, r] of placed(wave.refusedUnits, ordered, refusalRow))
      refused.set(name, r.why);
    return { byName, refused };
  }
  // Журнал прежнего ядра: части по имени. Задача, начатая им, дочитывается так же, как писалась.
  if (!isRecord(wave.byName)) return null;
  for (const [name, id] of Object.entries(wave.byName))
    if (typeof id === 'string') byName.set(name, id);
  if (isRecord(wave.refused))
    for (const [name, why] of Object.entries(wave.refused))
      if (typeof why === 'string') refused.set(name, why);
  return { byName, refused };
}
