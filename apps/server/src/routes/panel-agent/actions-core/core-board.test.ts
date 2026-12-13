import { describe, expect, it } from 'vitest';
import type { BoardCard } from '@agentdeck/contracts/core/board';
import { applyInboxFilter, EMPTY_INBOX_FILTER } from '@agentdeck/contracts/core/board-filter';
import {
  boardPrepareRoute,
  boardView,
  CORE_BOARD_ACTIONS,
  CORE_BOARD_FACETS_SHOWN,
  CORE_BOARD_LIMIT,
  CORE_BOARD_PREPARE_MAX,
} from './core-board.ts';

/**
 * `core_board` и `core_board_prepare`: тот же фильтр, что у окна (контракты `core/board-filter`), предел
 * ответа и адрес подготовленного выбора. Сам ответ ядра здесь собран руками: настоящее ядро —
 * `actions-core.integration.test.ts`.
 */
const [coreBoard, prepare] = CORE_BOARD_ACTIONS;
const ID = '01900000-0000-7000-8000-00000000000';

function card(index: number, over: Partial<BoardCard> = {}): BoardCard {
  return {
    kind: 'entry',
    id: `e${index}`,
    entryId: `e${index}`,
    column: 'inbox',
    title: `Карточка ${index}`,
    stop: 'mr',
    waiting: false,
    questions: 0,
    takeover: null,
    moves: ['queue', 'work'],
    createdAt: index,
    ...over,
  };
}

const jira = (key: string, ticket: BoardCard['ticket']): Partial<BoardCard> => ({
  source: { kind: 'tracker', system: 'jira', key, title: key },
  ticket,
});
const ticket = (over: Partial<NonNullable<BoardCard['ticket']>> = {}): BoardCard['ticket'] => ({
  assignees: [],
  labels: [],
  components: [],
  ...over,
});

describe('core_board', () => {
  const cards: BoardCard[] = [
    card(1, jira('PROJ-1', ticket({ type: 'Bug', assignees: ['alice'], labels: ['frontend'] }))),
    card(2, jira('PROJ-2', ticket({ type: 'Story', assignees: ['bob'] }))),
    card(3, {
      source: { kind: 'forge', system: 'gitlab', key: 'grp/app!7', title: 'mr' },
      ticket: ticket({ assignees: ['alice'] }),
    }),
    card(4, { column: 'queue', groupId: 'group-1', ...jira('PROJ-4', ticket({ type: 'Bug' })) }),
  ];

  it('is a GET read of the board and nothing else', () => {
    expect(coreBoard.risk).toBe('read');
    expect(coreBoard.route!({}, (() => undefined) as never)).toEqual({
      method: 'GET',
      url: '/api/core/board',
    });
  });

  it('lists the inbox by default and narrows it with the shared filter', () => {
    const view = boardView(cards, {}) as { matched: number; cards: Array<{ key: string }> };
    expect(view.matched).toBe(3);
    const jiraOnly = boardView(cards, { sources: ['jira'] }) as typeof view;
    expect(jiraOnly.cards.map((c) => c.key)).toEqual(['PROJ-1', 'PROJ-2']);
    const alice = boardView(cards, { assignees: ['alice'], types: ['Bug'] }) as typeof view;
    expect(alice.cards.map((c) => c.key)).toEqual(['PROJ-1']);
    expect(boardView(cards, { q: 'story' }).matched).toBe(1);
    expect(boardView(cards, { areas: ['frontend'] }).matched).toBe(1);
  });

  it('gives the same cards as the board filter itself (one implementation, not two)', () => {
    const filter = { ...EMPTY_INBOX_FILTER, sources: ['jira'], assignees: ['p:alice' as const] };
    const direct = applyInboxFilter(cards, filter, {
      classes: new Map(),
      modalPriority: null,
      areaName: (a) => a,
    }).filter((c) => c.column === 'inbox');
    const view = boardView(cards, { sources: ['jira'], assignees: ['alice'] }) as {
      cards: Array<{ id: string }>;
    };
    expect(view.cards.map((c) => c.id)).toEqual(direct.map((c) => c.id));
  });

  it('filters leave other columns alone; column and groupId pick them', () => {
    const all = boardView(cards, { column: 'all', sources: ['gitlab'] }) as {
      counts: Record<string, number>;
    };
    // Фильтр сужает только «Входящие»: очередь остаётся целиком.
    expect(all.counts).toEqual({ inbox: 1, queue: 1 });
    const grouped = boardView(cards, { column: 'all', groupId: 'group-1' }) as {
      cards: Array<{ key: string; groupId: string }>;
    };
    expect(grouped.cards).toEqual([expect.objectContaining({ key: 'PROJ-4', groupId: 'group-1' })]);
    expect(boardView(cards, { column: 'queue' }).matched).toBe(1);
  });

  it('caps the cards but reports the real total', () => {
    const many = Array.from({ length: 150 }, (_, i) => card(i, jira(`PROJ-${i}`, ticket())));
    const view = boardView(many, { limit: CORE_BOARD_LIMIT }) as {
      matched: number;
      shown: number;
      cards: unknown[];
    };
    expect(view).toMatchObject({ matched: 150, shown: CORE_BOARD_LIMIT });
    expect(view.cards).toHaveLength(CORE_BOARD_LIMIT);
    expect((boardView(many, {}) as { cards: unknown[] }).cards).toHaveLength(50);
    expect(coreBoard.input.safeParse({ limit: CORE_BOARD_LIMIT + 1 }).success).toBe(false);
    // Предел держит и сам вид, не только схема ввода.
    expect((boardView(many, { limit: 500 }) as { shown: number }).shown).toBe(CORE_BOARD_LIMIT);
  });

  it('«none» picks the unassigned, next to named people', () => {
    const two = [
      card(1, jira('A-1', ticket())),
      card(2, jira('A-2', ticket({ assignees: ['bob'] }))),
      card(3, jira('A-3', ticket({ assignees: ['alice'] }))),
    ];
    const keys = (input: { assignees: string[] }) =>
      (boardView(two, input) as { cards: Array<{ key: string }> }).cards.map((c) => c.key);
    expect(keys({ assignees: ['none'] })).toEqual(['A-1']);
    expect(keys({ assignees: ['none', 'bob'] })).toEqual(['A-1', 'A-2']);
  });

  it('facets count what a value would match and are capped', () => {
    const view = boardView(cards, { sources: ['jira'] }) as {
      facets: {
        sources: { options: Array<{ value: string; count: number }> };
        projects: { options: Array<{ value: string }> };
        assignees: { unassigned: number };
      };
    };
    // Свой источник в счёт не входит: gitlab виден с числом, которое он дал бы при выборе.
    expect(view.facets.sources.options).toEqual([
      { value: 'jira', count: 2 },
      { value: 'gitlab', count: 1 },
    ]);
    expect(view.facets.projects.options.map((o) => o.value)).toEqual(['jira:PROJ']);
    expect(view.facets.assignees.unassigned).toBe(0);
    const wide = Array.from({ length: 40 }, (_, i) =>
      card(i, jira(`PROJ-${i}`, ticket({ labels: [`label-${i}`] }))),
    );
    const labels = (
      boardView(wide, {}) as { facets: { labels: { options: unknown[]; more: number } } }
    ).facets.labels;
    expect(labels.options).toHaveLength(CORE_BOARD_FACETS_SHOWN);
    expect(labels.more).toBe(40 - CORE_BOARD_FACETS_SHOWN);
  });
});

describe('core_board_prepare', () => {
  it('has no route: it asks the core for nothing and writes nothing', () => {
    expect(prepare.route).toBeUndefined();
    expect(prepare.risk).toBe('read');
    expect(prepare.description).toMatch(/human reviews the selection and presses the button/);
  });

  it('builds the board address: every filter value, the selection and the armed button', () => {
    const route = boardPrepareRoute({
      q: ' срочно ',
      sources: ['jira', 'gitlab'],
      projects: ['jira:PROJ'],
      types: ['Bug'],
      labels: ['a b'],
      areas: ['frontend', 'c:Платежи'],
      assignees: ['none', 'alice'],
      authors: ['carol'],
      select: 'filtered',
      action: 'queue',
    });
    const [path, query] = route.split('?');
    expect(path).toBe('/core');
    const params = new URLSearchParams(query);
    expect(params.get('view')).toBe('board');
    expect(params.get('inq')).toBe('срочно');
    expect(params.getAll('insource')).toEqual(['jira', 'gitlab']);
    expect(params.getAll('inproject')).toEqual(['jira:PROJ']);
    expect(params.getAll('intype')).toEqual(['Bug']);
    expect(params.getAll('inlabel')).toEqual(['a b']);
    expect(params.getAll('inarea')).toEqual(['frontend', 'c:Платежи']);
    expect(params.getAll('inassignee')).toEqual(['none', 'p:alice']);
    expect(params.getAll('inauthor')).toEqual(['p:carol']);
    expect(params.get('sel')).toBe('filtered');
    expect(params.get('prep')).toBe('queue');
  });

  it('names entries one by one, at most 50, and the button is optional', () => {
    const ids = [`${ID}1`, `${ID}2`];
    const route = boardPrepareRoute({ select: { entryIds: ids } });
    const params = new URLSearchParams(route.split('?')[1]);
    expect(params.get('sel')).toBe(ids.join(','));
    expect(params.has('prep')).toBe(false);
    const many = Array.from(
      { length: CORE_BOARD_PREPARE_MAX + 1 },
      (_, i) => `01900000-0000-7000-8000-${i.toString(16).padStart(12, '0')}`,
    );
    expect(prepare.input.safeParse({ select: { entryIds: many } }).success).toBe(false);
    expect(prepare.input.safeParse({ select: { entryIds: many.slice(0, 50) } }).success).toBe(true);
    expect(prepare.input.safeParse({ select: 'filtered', action: 'merge' }).success).toBe(true);
    expect(prepare.input.safeParse({ select: 'filtered', action: 'delete' }).success).toBe(false);
    expect(prepare.input.safeParse({ action: 'queue' }).success).toBe(false);
  });

  it('the page target is the same address', () => {
    const input = prepare.input.parse({
      sources: ['jira'],
      select: 'filtered',
      action: 'work',
    }) as Parameters<typeof boardPrepareRoute>[0];
    expect(prepare.page!(input, undefined)).toEqual({ route: boardPrepareRoute(input) });
  });
});
