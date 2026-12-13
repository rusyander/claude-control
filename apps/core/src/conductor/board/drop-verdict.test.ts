import {
  BOARD_COLUMNS,
  BOARD_ENTRY_STATES,
  type BoardCard,
  type BoardColumn,
  type BoardEntry,
  type BoardEntryState,
} from '@agentdeck/contracts/core/board';
import { dropMoveOf, dropVerdictOf } from '@agentdeck/contracts/core/board-drop';
import { describe, expect, it } from 'vitest';
import { newId } from '../../lib/ids/uuidv7.ts';
import { applyMove } from './moves.ts';
import { entryCard } from './stage.ts';
import type { BoardFile } from './store.types.ts';

/**
 * Зелёный бросок доски ядро не отклонит (P258): для каждого состояния записи × колонки × «в группе
 * или нет» вердикт панели по `card.moves` (как его отдаёт `entryCard`) совпадает с тем, примет ли
 * `applyMove` ход колонки — и в хвост, и перед соседом (`before`). Карточка задачи красная везде.
 * Вторая половина — таблица намерения: что именно принимает каждая колонка; правка `ALLOWED`,
 * убравшая перестановку очереди, краснит её, а не проходит молча.
 */

const DIGEST = 'b'.repeat(64);
function entryOf(state: BoardEntryState, over: Partial<BoardEntry> = {}): BoardEntry {
  const key = `PROJ-${Math.floor(Math.random() * 9000) + 1000}`;
  return {
    entryId: newId(),
    state,
    rank: 5,
    stop: 'mr',
    preset: 'tracker-ticket',
    source: {
      kind: 'tracker',
      key,
      url: `https://tracker.example.com/browse/${key}`,
      title: key,
    },
    launch: { kind: 'fields', fields: { title: key, request: `${key} body` } },
    digest: DIGEST,
    createdAt: 1,
    ...(state === 'started' || state === 'starting' ? { taskId: newId() } : {}),
    ...over,
  };
}

/** Карточка записи на доске; отклонённая и начатая на доске не видны — берём её ходы как есть. */
type CardOf = (entry: BoardEntry) => Pick<BoardCard, 'moves'>;
const realCard: CardOf = (entry) => entryCard(entry) ?? { moves: [] };

/** Примет ли ядро ход колонки для этой записи; `before` — сосед в целевой колонке. */
function coreAccepts(entry: BoardEntry, column: BoardColumn, withBefore: boolean): boolean {
  const move = dropMoveOf(column);
  if (move === null) return false;
  const neighbour = entryOf(move === 'queue' ? 'queued' : 'inbox', { rank: 1 });
  const file: BoardFile = { v: 1, entries: [structuredClone(entry), neighbour], moves: [] };
  const result = applyMove(
    file,
    {
      cmdId: newId(),
      entryId: entry.entryId,
      to: move,
      ...(withBefore ? { before: neighbour.entryId } : {}),
    },
    10,
  );
  return result.ok;
}

/** Все расхождения вердикта панели с ядром — пусто, если правило одно. */
function mismatches(cardOf: CardOf): string[] {
  const out: string[] = [];
  for (const state of BOARD_ENTRY_STATES) {
    for (const grouped of [false, true]) {
      const entry = entryOf(state, grouped ? { group: newId() } : {});
      for (const column of BOARD_COLUMNS) {
        const verdict = dropVerdictOf([cardOf(entry)], column);
        for (const withBefore of [false, true]) {
          const core = coreAccepts(entry, column, withBefore);
          if ((verdict === 'accept') !== core) {
            out.push(
              `${state}${grouped ? '+group' : ''} → ${column}${withBefore ? ' before' : ''}`,
            );
          }
        }
      }
    }
  }
  return out;
}

describe('board drop verdict equals the core move rule, P258', () => {
  it('every entry state × column × grouped: accept ⇔ applyMove succeeds, tail and before', () => {
    expect(mismatches(realCard)).toEqual([]);
  });

  it('the check itself goes red: a card claiming a move the core refuses is named', () => {
    // Карточка начатой записи, которой «нарисовали» ход в очередь: ядро его не примет.
    const skewed: CardOf = (entry) =>
      entry.state === 'started' ? { moves: ['queue'] } : realCard(entry);
    expect(mismatches(skewed)).toContain('started → queue');
  });

  it('intent: inbox and queued entries drop on inbox and queue (incl. own column = reorder), nothing else', () => {
    const accepted: string[] = [];
    for (const state of BOARD_ENTRY_STATES) {
      const card = realCard(entryOf(state));
      for (const column of BOARD_COLUMNS) {
        if (dropVerdictOf([card], column) === 'accept') accepted.push(`${state}:${column}`);
      }
    }
    expect(accepted).toEqual(['inbox:inbox', 'inbox:queue', 'queued:inbox', 'queued:queue']);
  });

  it('a task card is refused on every column and the core refuses its move', () => {
    const task = { moves: [] as BoardCard['moves'] };
    for (const column of BOARD_COLUMNS) expect(dropVerdictOf([task], column)).toBe('refuse');
    const entry = entryOf('started');
    const file: BoardFile = { v: 1, entries: [entry], moves: [] };
    const result = applyMove(file, { cmdId: newId(), taskId: entry.taskId!, to: 'queue' }, 10);
    expect(result.ok).toBe(false);
  });
});
