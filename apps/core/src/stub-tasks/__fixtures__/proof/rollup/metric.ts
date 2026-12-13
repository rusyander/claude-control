import { quantile } from '../../../../economy/cost.ts';
import type { Metric } from './rollup.types.ts';

/**
 * Число сводки всегда с n. Ниже порога значение остаётся в `observed` для машины, а `value` —
 * пусто, и человек видит «не доказано (n=…)» (план P14, R3: < 20 — не доказательство).
 */

export const MIN_N = 20;

/** Четыре знака: одинаковый ввод — одинаковый файл, без хвостов плавающей точки. */
export const round = (x: number): number => Math.round(x * 10_000) / 10_000;

export function metric(
  name: string,
  unit: Metric['unit'],
  n: number,
  observed: number | null,
  min = MIN_N,
  tasks?: number,
): Metric {
  const obs = observed === null || !Number.isFinite(observed) ? null : round(observed);
  const proven = n >= min && (tasks === undefined || tasks >= min) && obs !== null;
  return {
    name,
    n,
    min,
    ...(tasks === undefined ? {} : { tasks }),
    observed: obs,
    value: proven ? obs : null,
    status: proven ? 'measured' : 'not-proven',
    unit,
  };
}

export function notChecked(name: string, unit: Metric['unit'], why: string): Metric {
  return { name, n: 0, min: MIN_N, observed: null, value: null, status: 'not-checked', unit, why };
}

export const share = (part: number, whole: number): number | null =>
  whole === 0 ? null : part / whole;

export const median = (xs: readonly number[]): number | null => quantile(xs, 0.5);
