import { z } from 'zod';
import { BOARD_COLUMNS, type BoardCard, type BoardReply } from '@agentdeck/contracts/core/board';
import {
  EMPTY_INBOX_FILTER,
  boardProjectValueOf,
  boardSystemOf,
  facetsOf,
  isActive,
  labelClassesOf,
  matches,
  factsOf,
  modalPriorityOf,
  type AreaValue,
  type AssigneePick,
  type FacetOption,
  type InboxFilter,
  type InboxFilterContext,
} from '@agentdeck/contracts/core/board-filter';
import { definePanelAction } from '../registry.ts';

/**
 * Доска ядра для агента панели: чтение с ТЕМ ЖЕ фильтром «Входящих», что у окна (контракты
 * `core/board-filter`), и подготовка выбора для кнопки человека. Агент ходов на доске не делает:
 * `core_board_prepare` лишь открывает доску с выбранными карточками и взведённой кнопкой, нажимает
 * её человек (ход несёт доказательство человека, `POST /api/core/board/move` — `human:rights`).
 */

/** Сколько карточек в ответе `core_board`: модель читает его каждый ход. */
export const CORE_BOARD_LIMIT = 100;
/** Сколько карточек по умолчанию. */
export const CORE_BOARD_LIMIT_DEFAULT = 50;
/** Сколько вариантов каждого измерения уходит модели. */
export const CORE_BOARD_FACETS_SHOWN = 15;
/** Сколько записей можно назвать в `core_board_prepare` поимённо. */
export const CORE_BOARD_PREPARE_MAX = 50;

/** Ходы, к которым человека подводит `core_board_prepare` (кнопки панели выбора). */
export const CORE_BOARD_PREPARE_ACTIONS = [
  'queue',
  'work',
  'inbox',
  'rejected',
  'group',
  'merge',
] as const;

const list = (describe: string) =>
  z.array(z.string().min(1).max(200)).max(20).optional().describe(describe);

/** Поля фильтра «Входящих» — общие у чтения и подготовки. */
const filterFields = {
  q: z
    .string()
    .max(200)
    .optional()
    .describe('Search words (all must be found) in title, key, labels, people, status, type'),
  sources: list('Sources: jira, gitlab, manual, chat, tests, telegram … (any of)'),
  projects: list('Projects as <system>:<project>, e.g. jira:PROJ or gitlab:group/app (any of)'),
  types: list('Ticket types as the tracker names them, plus @defect and @mr (any of)'),
  labels: list('Labels (any of)'),
  areas: list('Areas: frontend, backend, devops, qa, docs, mobile, or c:<component> (any of)'),
  assignees: list('Assignee names, or none for unassigned (any of)'),
  authors: list('Author names (any of)'),
};

type FilterInput = {
  [K in keyof typeof filterFields]?: z.infer<(typeof filterFields)[K]>;
};

function filterOf(input: FilterInput): InboxFilter {
  return {
    ...EMPTY_INBOX_FILTER,
    q: input.q ?? '',
    sources: input.sources ?? [],
    projects: input.projects ?? [],
    types: input.types ?? [],
    labels: input.labels ?? [],
    areas: (input.areas ?? []) as AreaValue[],
    assignees: (input.assignees ?? []).map((a): AssigneePick => (a === 'none' ? 'none' : `p:${a}`)),
    authors: input.authors ?? [],
  };
}

const columnInput = z.enum([...BOARD_COLUMNS, 'all'] as const);

/**
 * Область для поиска по тексту — по-английски, как её id (`frontend`) или имя компонента:
 * подписи панели на языке человека агенту ни к чему.
 */
function contextOf(inbox: readonly BoardCard[]): InboxFilterContext {
  return {
    // Разделов настройки «Входящих» здесь нет: метки отбора источников не распознаются, и такая
    // метка считается обычной — отличие только в подписи классов вариантов, отбор тот же.
    classes: labelClassesOf(inbox, []),
    modalPriority: modalPriorityOf(inbox),
    areaName: (area) => (area.startsWith('c:') ? area.slice(2) : area),
  };
}

function facetRows<V extends string>(options: readonly FacetOption<V>[]) {
  return {
    options: options
      .slice(0, CORE_BOARD_FACETS_SHOWN)
      .map(({ value, count }) => ({ value, count })),
    more: Math.max(options.length - CORE_BOARD_FACETS_SHOWN, 0),
  };
}

function cardRow(card: BoardCard): Record<string, unknown> {
  const ticket = card.ticket;
  return {
    id: card.id,
    ...(card.entryId ? { entryId: card.entryId } : {}),
    ...(card.taskId ? { taskId: card.taskId } : {}),
    column: card.column,
    key: card.source?.key ?? null,
    title: card.title,
    type: ticket?.type ?? null,
    status: ticket?.status ?? null,
    priority: ticket?.priority ?? null,
    assignees: ticket?.assignees ?? [],
    author: ticket?.author ?? null,
    system: boardSystemOf(card.source),
    project: boardProjectValueOf(card.source),
    preset: card.preset ?? null,
    groupId: card.groupId ?? null,
    waiting: card.waiting,
    moves: card.moves,
  };
}

/** Карточки после фильтра: «Входящие» сужены им, остальные колонки — отбором группы и колонкой. */
export function boardView(
  cards: readonly BoardCard[],
  input: FilterInput & { column?: string; groupId?: string; limit?: number },
): Record<string, unknown> {
  const filter = filterOf(input);
  const inbox = cards.filter((card) => card.column === 'inbox');
  const ctx = contextOf(inbox);
  const column = input.column ?? 'inbox';
  const picked = cards.filter((card) => {
    if (column !== 'all' && card.column !== column) return false;
    if (input.groupId !== undefined && card.groupId !== input.groupId) return false;
    return card.column !== 'inbox' || matches(factsOf(card, ctx), filter);
  });
  const counts: Record<string, number> = {};
  for (const card of picked) counts[card.column] = (counts[card.column] ?? 0) + 1;
  const facets = facetsOf(inbox, filter, ctx);
  const limit = Math.min(input.limit ?? CORE_BOARD_LIMIT_DEFAULT, CORE_BOARD_LIMIT);
  return {
    matched: picked.length,
    shown: Math.min(picked.length, limit),
    inbox: { total: inbox.length, filtered: isActive(filter) },
    counts,
    // Варианты считает тот же `facetsOf`, что рисует панель: сколько подойдёт при выборе значения.
    facets: {
      sources: facetRows(facets.sources),
      projects: facetRows(facets.projects),
      types: facetRows(facets.types),
      labels: facetRows(facets.labels),
      areas: facetRows(facets.areas),
      assignees: { ...facetRows(facets.assignees), unassigned: facets.unassigned },
      authors: facetRows(facets.authors),
    },
    cards: picked.slice(0, limit).map(cardRow),
  };
}

const coreBoard = definePanelAction({
  name: 'core_board',
  section: 'core',
  risk: 'read',
  description:
    'Read the core task board. Default column = inbox; column "all" lists every column. Filters ' +
    '(q, sources, projects, types, labels, areas, assignees, authors) narrow the INBOX column only ' +
    'with the same rules as the board page (within one dimension OR, between dimensions AND); ' +
    'groupId narrows any column. Result: matched total, per-column counts, facets with counts ' +
    '(what a value would match), and up to `limit` cards (id, key, title, type, status, priority, ' +
    'assignees, author, project, preset, groupId, allowed moves). Read-only: to put cards in the ' +
    'queue, send them to work, group or merge them, call core_board_prepare — the human presses.',
  input: z.object({
    column: columnInput.optional().describe('Column to list, default inbox, or all'),
    ...filterFields,
    groupId: z.string().min(1).max(200).optional().describe('Only cards of this group'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(CORE_BOARD_LIMIT)
      .optional()
      .describe(
        `Cards in the answer, default ${CORE_BOARD_LIMIT_DEFAULT}, at most ${CORE_BOARD_LIMIT}`,
      ),
  }),
  route: () => ({ method: 'GET', url: '/api/core/board' }),
  shape: (input, body) => boardView((body as BoardReply).cards, input),
  summary: 'journal-core-board',
});

/** Ключи адреса доски (`pages/CoreTask/model/boardSearch.ts`) для измерений фильтра. */
const FILTER_KEYS = {
  sources: 'insource',
  projects: 'inproject',
  types: 'intype',
  labels: 'inlabel',
  areas: 'inarea',
  assignees: 'inassignee',
  authors: 'inauthor',
} as const;

/** Значение в адресе: люди пишутся `p:<имя>` (исполнитель ещё и `none`), как в окне. */
function urlValue(field: keyof typeof FILTER_KEYS, value: string): string {
  if (field === 'authors') return `p:${value}`;
  if (field === 'assignees') return value === 'none' ? value : `p:${value}`;
  return value;
}

type PrepareInput = FilterInput & {
  select: 'filtered' | { entryIds: string[] };
  action?: (typeof CORE_BOARD_PREPARE_ACTIONS)[number] | undefined;
};

/**
 * Адрес доски с отбором и выбором. `sel` — `filtered` (все карточки «Входящих» по фильтру) или id
 * записей через запятую; `prep` — какую кнопку панели выбора взвести. Окно читает ключи один раз
 * после загрузки доски и снимает их из адреса.
 */
export function boardPrepareRoute(input: PrepareInput): string {
  const query = new URLSearchParams({ view: 'board' });
  if (input.q?.trim()) query.set('inq', input.q.trim());
  for (const [field, key] of Object.entries(FILTER_KEYS) as [keyof typeof FILTER_KEYS, string][]) {
    for (const value of input[field] ?? []) {
      query.append(key, urlValue(field, value));
    }
  }
  query.set('sel', input.select === 'filtered' ? 'filtered' : input.select.entryIds.join(','));
  if (input.action) query.set('prep', input.action);
  return `/core?${query.toString()}`;
}

const coreBoardPrepare = definePanelAction({
  name: 'core_board_prepare',
  section: 'navigation',
  risk: 'read',
  description:
    'Prepare a bulk move on the core board for the human: opens the board on the human’s screen ' +
    'with the filter applied and cards selected (select "filtered" = every inbox card the filter ' +
    'matches, or entryIds, at most 50, from core_board), and arms the button for `action` ' +
    '(queue, work, inbox, rejected, group, merge). Nothing is moved: the human reviews the ' +
    'selection and presses the button — each card then carries its own human proof. You never ' +
    'move cards. Result `windows` = how many panel windows received it (0 = nobody sees it).',
  input: z.object({
    ...filterFields,
    select: z
      .union([
        z.literal('filtered'),
        z.object({
          entryIds: z.array(z.uuid()).min(1).max(CORE_BOARD_PREPARE_MAX),
        }),
      ])
      .describe('"filtered" or the entry ids to select (from core_board cards, `entryId`)'),
    action: z.enum(CORE_BOARD_PREPARE_ACTIONS).optional().describe('Button to arm for the human'),
  }),
  local: (input, env) => ({
    opened: '/core',
    selected: input.select === 'filtered' ? 'filtered' : input.select.entryIds.length,
    action: input.action ?? null,
    windows: env.windows(),
  }),
  summary: 'journal-core-board-prepare',
  page: (input) => ({ route: boardPrepareRoute(input) }),
});

export const CORE_BOARD_ACTIONS = [coreBoard, coreBoardPrepare] as const;
