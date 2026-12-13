import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';

/** Вход судьи требований, суженный до зоны единицы (`null` — без сужения): суд и бриф шага. */
export function withinScope<T extends { requirements: readonly { id: string }[] }>(
  input: T,
  scope: ReadonlySet<string> | null,
): T {
  return scope
    ? { ...input, requirements: input.requirements.filter((r) => scope.has(r.id)) }
    : input;
}

/**
 * Открытое требование зоны с причиной его вердикта. Открытый вердикт доказательств не несёт
 * (`evidence` пуст у каждой ветки судьи), текст опровержения ревью — в `reason` строки вердикта;
 * `evidence` остаётся запасом для вердикта без причины.
 */
export interface OpenRow {
  ref: string;
  verdict: 'open' | 'unknown';
  evidence: string[];
  reason?: string;
}

/**
 * Открытые требования зоны единицы со своей причиной. Вердикт общий на задачу (судит его ревью
 * любой единицы), поэтому отказ публикации соседней единицы без причины модель правки не могла
 * выполнить: из голого «R6» не видно, чьё ревью и какую строку опровергло.
 */
export function openInScopeRows(
  state: TaskFoldState,
  scope: ReadonlySet<string> | null,
): OpenRow[] {
  const rows: OpenRow[] = [];
  for (const [id, r] of Object.entries(state.requirements)) {
    if (scope && !scope.has(id)) continue;
    if (r.verdict !== 'open' && r.verdict !== 'unknown') continue;
    rows.push({
      ref: `R${r.ordinal}`,
      verdict: r.verdict,
      evidence: r.evidence,
      ...(r.reason ? { reason: r.reason } : {}),
    });
  }
  return rows;
}

/** Открытые требования зоны единицы («R<n>») — то, что держит её публикацию закрытой. */
export function openInScope(state: TaskFoldState, scope: ReadonlySet<string> | null): string[] {
  return openInScopeRows(state, scope).map((r) => r.ref);
}
