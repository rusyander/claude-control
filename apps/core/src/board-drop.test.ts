import { BOARD_COLUMNS, type BoardMoveTo } from '@agentdeck/contracts/core/board';
import {
  BOARD_DROP_MOVES,
  dropBlockedCount,
  dropMoveOf,
  dropVerdictOf,
} from '@agentdeck/contracts/core/board-drop';
import { describe, expect, it } from 'vitest';

/**
 * Карта броска доски (P258): колонка → ход ядра. Вердикт — пересечение `card.moves` с картой;
 * частичный выбор красный, ничего не тянут — `none`. Сверка с самим правилом ядра — в
 * `conductor/board/drop-verdict.test.ts`.
 */

const card = (...moves: BoardMoveTo[]) => ({ moves });

describe('board drop map, P258', () => {
  it('only inbox and queue take a drop; every other column has no drop move', () => {
    expect(BOARD_DROP_MOVES).toEqual({ inbox: 'inbox', queue: 'queue' });
    const takers = BOARD_COLUMNS.filter((c) => dropMoveOf(c) !== null);
    expect(takers).toEqual(['inbox', 'queue']);
    expect(dropMoveOf('work')).toBeNull();
    expect(dropMoveOf('closed')).toBeNull();
  });

  it('accepts when every dragged card carries the move; one card without it refuses the whole drop', () => {
    expect(dropVerdictOf([card('queue', 'rejected')], 'queue')).toBe('accept');
    expect(dropVerdictOf([card('queue'), card('queue', 'inbox')], 'queue')).toBe('accept');
    expect(dropVerdictOf([card('queue'), card('restore')], 'queue')).toBe('refuse');
    expect(dropBlockedCount([card('queue'), card('restore'), card()], 'queue')).toBe(2);
  });

  it('a column without a drop move refuses even a card that can move anywhere; blocked = all', () => {
    const all = card('inbox', 'queue', 'work', 'rejected');
    expect(dropVerdictOf([all], 'work')).toBe('refuse');
    expect(dropVerdictOf([all], 'triage')).toBe('refuse');
    expect(dropBlockedCount([all, all], 'review')).toBe(2);
  });

  it('nothing dragged is no verdict, not a refusal', () => {
    expect(dropVerdictOf([], 'queue')).toBe('none');
    expect(dropVerdictOf([], 'triage')).toBe('none');
    expect(dropBlockedCount([], 'queue')).toBe(0);
  });

  it('a task card (no board moves) is refused everywhere', () => {
    for (const column of BOARD_COLUMNS) expect(dropVerdictOf([card()], column)).toBe('refuse');
  });
});
