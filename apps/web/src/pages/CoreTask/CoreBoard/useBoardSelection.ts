import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { BoardCard, BoardColumn } from '@agentdeck/contracts/core/board';
import {
  EMPTY_SELECTION,
  pickAllIn,
  pickResult,
  prune,
  type PickMode,
  type Selection,
} from '../model/boardSelection';

export type { PickMode };

export interface BoardSelection {
  /** Выбранные карточки из тех, что колонки показывают сейчас. */
  selection: Selection;
  /** Один щелчок: переключить карточку или добавить диапазон от последней выбранной. */
  pick: (card: BoardCard, mode: PickMode) => void;
  /** Выбрать всё, что колонка показывает и можно выбрать. */
  pickColumn: (column: BoardColumn) => void;
  clear: () => void;
  /** Выбор заново: ровно эти карточки (после массового хода — те, что не сдвинулись). */
  replace: (ids: readonly string[]) => void;
}

/**
 * Выбор карточек доски. Держится по `id`, а не по плитке: перечитка доски каждые 5 секунд плитки
 * пересобирает. Выбор — только из показанных карточек: скрытая фильтром выпадает, иначе ход
 * коснулся бы карточки, которой на экране нет. Escape снимает выбор, пока открыто не окно: окно
 * закрывается своим Escape.
 */
export function useBoardSelection(cards: readonly BoardCard[], enabled: boolean): BoardSelection {
  const [ids, setIds] = useState<Selection>(EMPTY_SELECTION);
  const anchor = useRef<string | null>(null);
  const selection = useMemo(() => prune(ids, cards), [ids, cards]);
  useEffect(() => {
    if (selection !== ids) setIds(selection);
  }, [selection, ids]);

  // Обработчики не пересоздаются: плитки под `memo` не перерисовываются на чужом щелчке.
  const latest = useRef({ cards, selection });
  latest.current = { cards, selection };

  const pick = useCallback((card: BoardCard, mode: PickMode) => {
    const { cards: shown, selection: current } = latest.current;
    const next = pickResult(current, anchor.current, card, mode, shown);
    anchor.current = next.anchor;
    setIds(next.selection);
  }, []);

  const pickColumn = useCallback((column: BoardColumn) => {
    const { cards: shown, selection: current } = latest.current;
    setIds(pickAllIn(current, column, shown));
  }, []);

  const clear = useCallback(() => {
    anchor.current = null;
    setIds(EMPTY_SELECTION);
  }, []);

  const replace = useCallback((next: readonly string[]) => {
    anchor.current = null;
    setIds(new Set(next));
  }, []);

  const any = selection.size > 0;
  useEffect(() => {
    if (!enabled || !any) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      // Escape в списке значений фильтра закрывает список, а не выбор.
      if (
        e.target instanceof Element &&
        e.target.closest('[role="listbox"], [role="combobox"], [role="dialog"]')
      )
        return;
      clear();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [enabled, any, clear]);

  return { selection, pick, pickColumn, clear, replace };
}
