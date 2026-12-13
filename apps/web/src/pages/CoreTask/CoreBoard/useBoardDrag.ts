import { useCallback, useRef, useState, type DragEvent } from 'react';
import type { BoardCard, BoardColumn } from '@agentdeck/contracts/core/board';
import { canBulk, type BulkTarget } from '@entities/CoreTask';
import type { Selection } from '../model/boardSelection';
import type { BulkSource } from './BulkBar/useBulkActions';

/** Колонки-приёмники: остальные ведёт журнал задачи, туда карточку не бросают. */
export const DROP_COLUMNS: readonly BoardColumn[] = ['inbox', 'queue'];

/** Что доска знает о перетаскивании; плитки и колонки получают это одним значением. */
export interface BoardDrag {
  /** Карточки сейчас тянут. */
  active: boolean;
  /** Бросить на эту колонку (или в «Отклонить») можно: хотя бы одной тянутой ядро ход разрешило. */
  canDrop: (to: BulkTarget) => boolean;
  start: (card: BoardCard, e: DragEvent) => void;
  end: () => void;
  drop: (to: BulkTarget) => void;
}

/**
 * Перетаскивание карточек: тянут выбранную карточку — уходят все выбранные, невыбранную — она
 * одна, выбор не меняется. Принимают «Входящие», «Очередь» и полоса «Отклонить» — тот же массовый
 * ход, что у кнопок строки (по одной карточке, подтверждение выше предела). Остальные колонки
 * ведёт журнал задачи: бросок туда ни одного хода не шлёт.
 */
export function useBoardDrag(
  shown: readonly BoardCard[],
  selection: Selection,
  request: (cards: readonly BoardCard[], to: BulkTarget, from: BulkSource) => void,
): BoardDrag {
  const [dragging, setDragging] = useState<readonly BoardCard[] | null>(null);
  // Обработчики не пересоздаются: плитки под `memo` не перерисовываются на чужом перетаскивании.
  const latest = useRef({ shown, selection, request, dragging });
  latest.current = { shown, selection, request, dragging };

  const start = useCallback((card: BoardCard, e: DragEvent) => {
    const { shown: now, selection: picked } = latest.current;
    const cards = picked.has(card.id) ? now.filter((c) => picked.has(c.id)) : [card];
    e.dataTransfer.effectAllowed = 'move';
    // Без данных Firefox перетаскивание не начинает.
    e.dataTransfer.setData('text/plain', cards.map((c) => c.title).join('\n'));
    setDragging(cards);
  }, []);
  const end = useCallback(() => setDragging(null), []);
  const drop = useCallback((to: BulkTarget) => {
    const { dragging: cards, request: send } = latest.current;
    setDragging(null);
    if (cards) send(cards, to, 'drag');
  }, []);
  const canDrop = useCallback(
    (to: BulkTarget) => dragging?.some((c) => canBulk(c, to)) ?? false,
    [dragging],
  );
  return { active: dragging !== null, canDrop, start, end, drop };
}
