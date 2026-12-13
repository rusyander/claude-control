import { describe, expect, it } from 'vitest';
import type { BoardCard } from '@agentdeck/contracts/core/board';
import {
  EMPTY_SELECTION,
  addRange,
  clickIntent,
  pickAllIn,
  pickResult,
  prune,
  rangeIds,
  selectable,
  selectedCards,
  toggle,
} from './boardSelection';

/** Выбор карточек: что можно выбрать, диапазон по порядку колонки, чистка после перечитки. */

function card(id: string, over: Partial<BoardCard> = {}): BoardCard {
  return {
    kind: 'entry',
    id,
    entryId: id,
    column: 'inbox',
    title: id,
    stop: 'mr',
    waiting: false,
    questions: 0,
    takeover: null,
    moves: ['queue', 'rejected'],
    createdAt: 1,
    ...over,
  };
}

describe('selectable', () => {
  it('an entry with an allowed move is selectable; a task and an entry without moves are not', () => {
    expect(selectable(card('a'))).toBe(true);
    expect(selectable(card('t', { kind: 'task', moves: [] }))).toBe(false);
    expect(selectable(card('t', { kind: 'task', moves: ['rejected'] }))).toBe(false);
    expect(selectable(card('e', { moves: [] }))).toBe(false);
  });
});

describe('toggle', () => {
  it('adds, then removes, and never changes the set it was given', () => {
    const one = toggle(EMPTY_SELECTION, 'a');
    expect([...one]).toEqual(['a']);
    expect(EMPTY_SELECTION.size).toBe(0);
    expect(toggle(one, 'a').size).toBe(0);
    expect([...toggle(one, 'b')]).toEqual(['a', 'b']);
  });
});

describe('rangeIds', () => {
  const column = ['a', 'b', 'c', 'd', 'e'];

  it('runs from the anchor to the card in either direction, ends included', () => {
    expect(rangeIds('b', 'd', column)).toEqual(['b', 'c', 'd']);
    expect(rangeIds('d', 'b', column)).toEqual(['b', 'c', 'd']);
    expect(rangeIds('c', 'c', column)).toEqual(['c']);
  });

  it('no anchor, or an anchor that is not in this column, is the single card', () => {
    expect(rangeIds(null, 'c', column)).toEqual(['c']);
    expect(rangeIds('zzz', 'c', column)).toEqual(['c']);
    expect(rangeIds('a', 'zzz', column)).toEqual(['zzz']);
  });

  it('follows the shown order, not the id order', () => {
    expect(rangeIds('e', 'c', ['e', 'd', 'c', 'b', 'a'])).toEqual(['e', 'd', 'c']);
  });
});

describe('addRange', () => {
  it('keeps what was selected and adds the range', () => {
    const base = toggle(EMPTY_SELECTION, 'x');
    expect([...addRange(base, ['a', 'b', 'x'])].sort()).toEqual(['a', 'b', 'x']);
  });
});

describe('prune', () => {
  it('drops vanished cards and cards that stopped being selectable', () => {
    const sel = new Set(['a', 'b', 'c', 'd']);
    const cards = [card('a'), card('b', { moves: [] }), card('c', { kind: 'task', moves: [] })];
    expect([...prune(sel, cards)]).toEqual(['a']);
  });

  it('nothing to drop returns the very same set', () => {
    const sel = new Set(['a']);
    expect(prune(sel, [card('a'), card('b')])).toBe(sel);
    expect(prune(EMPTY_SELECTION, [])).toBe(EMPTY_SELECTION);
  });
});

describe('selectedCards', () => {
  it('returns the cards in shown order, not in click order', () => {
    const cards = [card('a'), card('b'), card('c')];
    const sel = toggle(toggle(EMPTY_SELECTION, 'c'), 'a');
    expect(selectedCards(sel, cards).map((c) => c.id)).toEqual(['a', 'c']);
  });
});

describe('clickIntent', () => {
  const none = { ctrlKey: false, metaKey: false, shiftKey: false };

  it('plain click opens the window, Ctrl or Cmd toggles, Shift selects a range', () => {
    expect(clickIntent(true, none)).toBe('open');
    expect(clickIntent(true, { ...none, ctrlKey: true })).toBe('toggle');
    expect(clickIntent(true, { ...none, metaKey: true })).toBe('toggle');
    expect(clickIntent(true, { ...none, shiftKey: true })).toBe('range');
    expect(clickIntent(true, { ...none, ctrlKey: true, shiftKey: true })).toBe('toggle');
  });

  it('a card that cannot be selected always opens, whatever the keys', () => {
    expect(clickIntent(false, { ...none, ctrlKey: true })).toBe('open');
    expect(clickIntent(false, { ...none, shiftKey: true })).toBe('open');
  });
});

describe('pickResult', () => {
  const column = ['a', 'b', 'c', 'd', 'e'].map((id, rank) => card(id, { rank }));

  it('toggle adds then removes one card and moves the anchor to it', () => {
    const first = pickResult(EMPTY_SELECTION, null, column[1]!, 'toggle', column);
    expect([...first.selection]).toEqual(['b']);
    expect(first.anchor).toBe('b');
    const again = pickResult(first.selection, first.anchor, column[1]!, 'toggle', column);
    expect(again.selection.size).toBe(0);
  });

  it('range from the anchor adds every selectable card of the column between, ends included', () => {
    const first = pickResult(EMPTY_SELECTION, null, column[1]!, 'toggle', column);
    const range = pickResult(first.selection, first.anchor, column[3]!, 'range', column);
    expect([...range.selection].sort()).toEqual(['b', 'c', 'd']);
    expect(range.anchor).toBe('d');
  });

  it('range skips cards that cannot be selected and cards of other columns', () => {
    const mixed = [
      card('a', { rank: 0 }),
      card('x', { rank: 1, moves: [] }),
      card('q', { rank: 1, column: 'queue' }),
      card('c', { rank: 2 }),
    ];
    const range = pickResult(new Set(['a']), 'a', mixed[3]!, 'range', mixed);
    expect([...range.selection].sort()).toEqual(['a', 'c']);
  });

  it('a range with an anchor in another column is a plain toggle', () => {
    const other = [card('a', { rank: 0 }), card('q', { rank: 0, column: 'queue' })];
    const out = pickResult(EMPTY_SELECTION, 'q', other[0]!, 'range', other);
    expect([...out.selection]).toEqual(['a']);
  });
});

describe('pickAllIn', () => {
  it('adds every selectable card of the column to what was already selected', () => {
    const shown = [
      card('a'),
      card('b', { moves: [] }),
      card('c'),
      card('q', { column: 'queue' }),
      card('t', { kind: 'task', moves: [], column: 'inbox' }),
    ];
    const out = pickAllIn(new Set(['q']), 'inbox', shown);
    expect([...out].sort()).toEqual(['a', 'c', 'q']);
  });
});
