/**
 * Адрес раздела «Задачи ядра» (этап 12, D13): `?view=board|list` — вид (по умолчанию доска,
 * список — переключатель), `?lane=group` — полосы групп, `?group=<id>` — отбор одной группы.
 * Общий разбор адреса панели (`validateSearch`) эти ключи срезал бы — маршрут `/core` дописывает
 * их своим разбором поверх общего.
 */
import type { BoardCard } from '@agentdeck/contracts/core/board';
import { CORE_GROUP_LANES_SEARCH } from '@shared/config/routes';
import { selectable } from './boardSelection';
import type { AssigneePick, InboxFilter } from './inboxFilter.types';
import type { AreaValue } from './inboxTicket.types';

export const CORE_VIEWS = ['board', 'list'] as const;
export type CoreView = (typeof CORE_VIEWS)[number];

export interface CoreBoardSearch {
  view?: CoreView;
  lane?: 'group';
  group?: string;
  /**
   * Фильтр «Входящих» (A5): поиск, источники, проекты (`<система>:<проект>`), типы, метки, области,
   * исполнители (`none` | `p:<имя>`), авторы (`p:<имя>`). Прежний адрес с одной строкой
   * (`inassignee=none`) читается как список из одного значения.
   */
  inq?: string;
  insource?: string[];
  inproject?: string[];
  intype?: string[];
  inlabel?: string[];
  inarea?: string[];
  inassignee?: string[];
  inauthor?: string[];
  /**
   * Выбор, подготовленный ассистентом панели (`core_board_prepare`): `filtered` — все выбираемые
   * карточки «Входящих» после фильтра, или id записей через запятую (не больше 50). Доска читает
   * ключ один раз после загрузки и снимает его из адреса.
   */
  sel?: string;
  /** Кнопка панели выбора, которую взвести человеку; ход делает только он. */
  prep?: PreparedAction;
}

/** Кнопки панели выбора, которые ассистент может подвести человеку под руку. */
export const PREPARED_ACTIONS = ['queue', 'work', 'inbox', 'rejected', 'group', 'merge'] as const;
export type PreparedAction = (typeof PREPARED_ACTIONS)[number];

/** Не больше записей названо в `sel` поимённо. */
export const PREPARED_IDS_MAX = 50;
const ENTRY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `sel` из адреса: `filtered` или список id записей; всё чужое и сверх 50 выброшено. */
function selection(value: unknown): string | undefined {
  const s = text(value)?.trim();
  if (!s) return undefined;
  if (s === 'filtered') return s;
  const ids = [...new Set(s.split(',').map((id) => id.trim()))].filter((id) => ENTRY_ID.test(id));
  return ids.length > 0 ? ids.slice(0, PREPARED_IDS_MAX).join(',') : undefined;
}

/** Пределы ключей фильтра в адресе: длина строки и число значений массива. */
export const INBOX_SEARCH_LIMITS = { text: 200, items: 20 } as const;

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function clipped(value: unknown): string | undefined {
  const s = text(value)?.trim();
  return s ? s.slice(0, INBOX_SEARCH_LIMITS.text) : undefined;
}

/** Массив из адреса: одна строка — массив из одной; пустое и чужое выброшено, не больше 20. */
function list(value: unknown): string[] | undefined {
  const raw = Array.isArray(value) ? value : [value];
  const out = [...new Set(raw.map(clipped).filter((s): s is string => !!s))].slice(
    0,
    INBOX_SEARCH_LIMITS.items,
  );
  return out.length > 0 ? out : undefined;
}

const isPerson = (s: string) => s.startsWith('p:') && s.length > 2;

/** Люди из адреса: `p:<имя>`, для исполнителя ещё `none`; чужое выброшено. */
function people(value: unknown, allowNone: boolean): string[] | undefined {
  const out = list(value)?.filter((s) => isPerson(s) || (allowNone && s === 'none'));
  return out && out.length > 0 ? out : undefined;
}

/** Ключи доски из сырого адреса; неизвестное значение отбрасывается, а не угадывается. */
export function coreBoardSearch(search: Record<string, unknown>): CoreBoardSearch {
  const view = text(search.view);
  const lane = text(search.lane);
  const group = text(search.group);
  const inq = clipped(search.inq);
  const insource = list(search.insource);
  const inproject = list(search.inproject);
  const intype = list(search.intype);
  const inlabel = list(search.inlabel);
  const inarea = list(search.inarea);
  const inassignee = people(search.inassignee, true);
  const inauthor = people(search.inauthor, false);
  const sel = selection(search.sel);
  const prep = text(search.prep);
  return {
    ...(view && (CORE_VIEWS as readonly string[]).includes(view) ? { view: view as CoreView } : {}),
    ...(lane === 'group' ? { lane: 'group' as const } : {}),
    ...(group ? { group } : {}),
    ...(inq ? { inq } : {}),
    ...(insource ? { insource } : {}),
    ...(inproject ? { inproject } : {}),
    ...(intype ? { intype } : {}),
    ...(inlabel ? { inlabel } : {}),
    ...(inarea ? { inarea } : {}),
    ...(inassignee ? { inassignee } : {}),
    ...(inauthor ? { inauthor } : {}),
    ...(sel ? { sel } : {}),
    // Кнопка без выбора ничего не значит: `prep` живёт только вместе с `sel`.
    ...(sel && prep && (PREPARED_ACTIONS as readonly string[]).includes(prep)
      ? { prep: prep as PreparedAction }
      : {}),
  };
}

/**
 * Что выбрать из показанных карточек по `sel`: `filtered` — все выбираемые карточки «Входящих»
 * (фильтр уже сузил их), иначе записи с названными id в любой колонке. Порядок — порядок показа.
 */
export function preparedIdsOf(
  sel: string,
  shown: readonly Pick<BoardCard, 'id' | 'column' | 'kind' | 'moves'>[],
): string[] {
  const canSelect = shown.filter(selectable);
  if (sel === 'filtered') return canSelect.filter((c) => c.column === 'inbox').map((c) => c.id);
  const named = new Set(sel.split(','));
  return canSelect.filter((c) => named.has(c.id)).map((c) => c.id);
}

/** Фильтр «Входящих» из ключей адреса. */
export function inboxFilterOf(search: CoreBoardSearch): InboxFilter {
  return {
    q: search.inq ?? '',
    sources: search.insource ?? [],
    projects: search.inproject ?? [],
    types: search.intype ?? [],
    labels: search.inlabel ?? [],
    areas: (search.inarea ?? []) as AreaValue[],
    assignees: (search.inassignee ?? []) as AssigneePick[],
    authors: (search.inauthor ?? []).map((s) => s.slice(2)),
  };
}

/** Текст поиска таким, каким его хранит адрес: без краевых пробелов, не длиннее 200 знаков. */
export function inboxSearchText(q: string): string {
  return q.trim().slice(0, INBOX_SEARCH_LIMITS.text);
}

/** Ключи адреса из фильтра; пустое измерение — ключа нет (`undefined` снимает его из адреса). */
export function inboxSearchOf(
  filter: InboxFilter,
): Pick<
  CoreBoardSearch,
  'inq' | 'insource' | 'inproject' | 'intype' | 'inlabel' | 'inarea' | 'inassignee' | 'inauthor'
> {
  const q = inboxSearchText(filter.q);
  const items = (values: readonly string[]) =>
    values.length > 0 ? values.slice(0, INBOX_SEARCH_LIMITS.items) : undefined;
  return {
    inq: q || undefined,
    insource: items(filter.sources),
    inproject: items(filter.projects),
    intype: items(filter.types),
    inlabel: items(filter.labels),
    inarea: items(filter.areas),
    inassignee: items(filter.assignees),
    inauthor: items(filter.authors.map((a) => `p:${a}`)),
  };
}

/** Вид раздела: адрес главнее, без ключа — доска (D13: `/core` по умолчанию доска). */
export function coreViewOf(search: { view?: string | undefined }): CoreView {
  return search.view === 'list' ? 'list' : 'board';
}

/**
 * Куда ведёт прежний адрес `/groups` (D13, P160): доска в режиме полос групп. Прежние ключи
 * страницы групп (`tab`, `show`) смысла на доске не имеют и не переносятся.
 */
export function groupsBoardTarget(): { to: '/core'; search: CoreBoardSearch } {
  return { to: '/core', search: { ...CORE_GROUP_LANES_SEARCH } };
}
