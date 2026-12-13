/**
 * Один фильтр доски для панели и для ассистента панели: поиск, источник, проект, тип, исполнители,
 * авторы, метки, области. Чистые функции над карточками `GET /v1/board` — без запросов и без
 * языка (подпись области приходит снаружи, `InboxFilterContext.areaName`).
 *
 * Фильтр сужает ТОЛЬКО карточки колонки `inbox` — остальные колонки он не трогает. Внутри
 * измерения выбор — ИЛИ (метка `a` или `b`), между измерениями — И; слова поиска — И.
 *
 * Карточка без свойств тикета (старая запись, не трекер) находится поиском по названию и ключу, а
 * также по источнику, проекту и типу `@defect`/`@mr` — они читаются из самой записи; под метку,
 * область, исполнителя или автора она не подходит: о ней этого не известно, и «не назначена» она
 * тоже не значит.
 *
 * Класс метки — первый подошедший: `selector` (метка отбора своего источника — она есть у каждой
 * его карточки), `bug` (метка ошибки источника — пресет её уже показал), `area` (метка целиком из
 * словаря областей или скоуп GitLab `area::`/`component::`/`team::` — уходит в чип области),
 * `common` (на половине и больше «Входящих», если их от 20 — ничего не различает), иначе `shown`.
 * Метка с хвостом из словаря (`chat-ui`) даёт область, но остаётся видна — она называет модуль.
 */
import type { BoardCard, BoardSource, BoardTicket } from './board.ts';
import { INBOX_BUG_LABELS_DEFAULT, type InboxSource } from './inbox.ts';

/** Класс метки во «Входящих»: решает, видна ли метка на карточке и как подписана в фильтре. */
export type LabelClass = 'selector' | 'bug' | 'area' | 'common' | 'shown';

/** Область из словаря панели; подпись — в i18n (`coreBoard.inbox.areas.<id>`). */
export type AreaId = 'frontend' | 'backend' | 'devops' | 'qa' | 'docs' | 'mobile';

/**
 * Значение области в фильтре и на карточке: id словаря (`frontend`) или компонент трекера /
 * область GitLab как есть, с приставкой `c:` (`c:Платежи`) — чтобы не спутать со словарём.
 */
export type AreaValue = AreaId | `c:${string}`;

/** Что знает о «Входящих» целиком каждая карточка: классы меток и типичный приоритет. */
export interface InboxTicketContext {
  classes: ReadonlyMap<string, LabelClass>;
  /** Самый частый приоритет «Входящих»; на карточке такой не пишется — он не различает. */
  modalPriority: string | null;
}

/** Исполнитель в фильтре: «не назначена» или человек (`p:<имя>`). */
export type AssigneePick = 'none' | `p:${string}`;

/** Тип «дефект» в фильтре: тип трекера «Bug» ИЛИ метка ошибки — пресет `bug-fix` ядра. */
export const TYPE_DEFECT = '@defect';
/** Тип «MR на ревью» в фильтре: ключ форжа вида `<проект>!<iid>`. */
export const TYPE_MR = '@mr';

/** Фильтр колонки «Входящие» (A5): живёт в адресе, сужает только эту колонку. */
export interface InboxFilter {
  /** Поиск: слова через пробел, каждое должно найтись (И). */
  q: string;
  /** Источники (`jira`, `gitlab`, `manual`, …): хоть один из выбранных (ИЛИ). */
  sources: string[];
  /** Проекты `<система>:<проект>` (`jira:PROJ`, `gitlab:group/app`): хоть один (ИЛИ). */
  projects: string[];
  /** Типы тикета как их назвал источник, плюс `@defect` и `@mr`: хоть один (ИЛИ). */
  types: string[];
  /** Метки: хоть одна из выбранных (ИЛИ). */
  labels: string[];
  /** Области: хоть одна из выбранных (ИЛИ). */
  areas: AreaValue[];
  /** Исполнители: хоть один из выбранных (ИЛИ), `none` — без исполнителя. */
  assignees: AssigneePick[];
  /** Авторы целиком: хоть один (ИЛИ); пусто — любой. */
  authors: string[];
}

export const EMPTY_INBOX_FILTER: InboxFilter = {
  q: '',
  sources: [],
  projects: [],
  types: [],
  labels: [],
  areas: [],
  assignees: [],
  authors: [],
};

/** Контекст фильтра: классы меток колонки и подпись области на языке панели (для поиска). */
export interface InboxFilterContext extends InboxTicketContext {
  areaName(area: AreaValue): string;
}

export interface FacetOption<V extends string = string> {
  value: V;
  /** Сколько карточек подойдёт, если выбрать это значение при прочих выбранных. */
  count: number;
}

export interface LabelFacet extends FacetOption {
  cls: LabelClass;
}

export interface InboxFacets {
  sources: FacetOption[];
  /** Проекты; при выбранных источниках — только проекты этих источников. */
  projects: FacetOption[];
  types: FacetOption[];
  labels: LabelFacet[];
  areas: FacetOption<AreaValue>[];
  /** Люди-исполнители; «не назначена» — отдельным числом. */
  assignees: FacetOption[];
  unassigned: number;
  authors: FacetOption[];
}

/** Словарь областей: слово метки → область. Подписи областей — в i18n. */
export const AREA_WORDS: Readonly<Record<AreaId, readonly string[]>> = {
  frontend: ['frontend', 'front', 'fe', 'ui', 'web'],
  backend: ['backend', 'back', 'be', 'api', 'server'],
  devops: ['devops', 'ops', 'infra', 'ci', 'deploy'],
  qa: ['qa', 'tests', 'test', 'e2e'],
  docs: ['docs', 'documentation'],
  mobile: ['mobile', 'ios', 'android'],
};

const AREA_OF = new Map<string, AreaId>(
  (Object.entries(AREA_WORDS) as [AreaId, readonly string[]][]).flatMap(([id, words]) =>
    words.map((w) => [w, id] as const),
  ),
);

/** Скоупы GitLab, чьё значение — область (`area::frontend`, `component::billing`). */
const AREA_SCOPES = ['area::', 'component::', 'team::'];

/** Доля «Входящих», с которой метка считается общей, и сколько карточек нужно для суждения. */
export const COMMON_SHARE = 0.5;
export const COMMON_MIN_CARDS = 20;

const lower = (s: string) => s.trim().toLowerCase();

/** Область из слова: словарь — id, иначе своё имя с `c:`. */
function areaOfWord(word: string): AreaValue {
  return AREA_OF.get(lower(word)) ?? `c:${word.trim()}`;
}

/** Метка-область целиком: слово словаря или скоуп GitLab; иначе `null`. */
function wholeArea(label: string): AreaValue | null {
  const l = lower(label);
  const scope = AREA_SCOPES.find((s) => l.startsWith(s));
  if (scope) {
    const value = label.trim().slice(scope.length).trim();
    return value ? areaOfWord(value) : null;
  }
  return AREA_OF.get(l) ?? null;
}

/** Хвост метки (`chat-ui` → `ui`) из словаря — область, которую метка называет попутно. */
function tailArea(label: string): AreaId | null {
  const parts = lower(label)
    .split(/::|[-_/]/)
    .filter(Boolean);
  if (parts.length < 2) return null;
  return AREA_OF.get(parts[parts.length - 1]!) ?? null;
}

function sourceLabels(source: InboxSource): { selector: string[]; bug: string[] } {
  const selector = source.system === 'jira' ? source.jira.labels : source.gitlab.issues.labels;
  return { selector, bug: source.bugLabels ?? [...INBOX_BUG_LABELS_DEFAULT] };
}

const ticketsOf = (cards: readonly BoardCard[]): BoardTicket[] =>
  cards.flatMap((c) => (c.ticket ? [c.ticket] : []));

/**
 * Классы всех меток «Входящих». Доли считаются по всем карточкам колонки без фильтра — класс не
 * мигает, когда человек сужает список.
 */
export function labelClassesOf(
  inboxCards: readonly BoardCard[],
  sources: readonly InboxSource[],
): Map<string, LabelClass> {
  const selector = new Set<string>();
  const bug = new Set<string>();
  for (const source of sources) {
    const own = sourceLabels(source);
    for (const l of own.selector) selector.add(lower(l));
    for (const l of own.bug) bug.add(lower(l));
  }
  if (sources.length === 0) for (const l of INBOX_BUG_LABELS_DEFAULT) bug.add(lower(l));
  const tickets = ticketsOf(inboxCards);
  const counts = new Map<string, number>();
  for (const t of tickets)
    for (const l of new Set(t.labels)) counts.set(l, (counts.get(l) ?? 0) + 1);
  const judged = tickets.length >= COMMON_MIN_CARDS;
  const out = new Map<string, LabelClass>();
  for (const [label, count] of counts) {
    const l = lower(label);
    if (selector.has(l)) out.set(label, 'selector');
    else if (bug.has(l)) out.set(label, 'bug');
    else if (wholeArea(label)) out.set(label, 'area');
    else if (judged && count / tickets.length >= COMMON_SHARE) out.set(label, 'common');
    else out.set(label, 'shown');
  }
  return out;
}

/** Самый частый приоритет; ничья — по алфавиту (стабильно между перечитками). */
export function modalPriorityOf(inboxCards: readonly BoardCard[]): string | null {
  const counts = new Map<string, number>();
  for (const t of ticketsOf(inboxCards))
    if (t.priority) counts.set(t.priority, (counts.get(t.priority) ?? 0) + 1);
  let best: [string, number] | null = null;
  for (const entry of [...counts].sort(([a], [b]) => a.localeCompare(b)))
    if (!best || entry[1] > best[1]) best = entry;
  return best ? best[0] : null;
}

/** Области тикета: метки-области, хвосты меток из словаря, компоненты трекера; без повторов. */
export function areasOf(
  ticket: Pick<BoardTicket, 'labels' | 'components'>,
  classes: ReadonlyMap<string, LabelClass>,
): AreaValue[] {
  const out: AreaValue[] = [];
  const add = (a: AreaValue | null) => {
    if (a && !out.includes(a)) out.push(a);
  };
  for (const label of ticket.labels) {
    const cls = classes.get(label) ?? 'shown';
    if (cls === 'area') add(wholeArea(label));
    else if (cls === 'shown') add(tailArea(label));
  }
  for (const c of ticket.components) add(areaOfWord(c));
  return out;
}

/** Путь проекта форжа из ключа: `<проект>!<iid>` у MR, `<проект>#<iid>` у задачи форжа. */
export function forgeProjectOf(key: string): string {
  const cut = key.search(/[!#]\d+$/);
  return cut > 0 ? key.slice(0, cut) : key;
}

/** Ключ проекта Jira из ключа задачи: `PROJ-12` → `PROJ`. */
export function jiraProjectOf(key: string): string {
  const cut = key.lastIndexOf('-');
  return cut > 0 ? key.slice(0, cut) : key;
}

type SourceLike = Pick<BoardSource, 'kind' | 'system' | 'key'>;

/** Система источника для фильтра: трекер — `jira`, форж — `gitlab`, остальные — свой вид. */
export function boardSystemOf(source: SourceLike | undefined): string | null {
  if (!source) return null;
  if (source.kind === 'tracker') return 'jira';
  if (source.kind === 'forge') return 'gitlab';
  return source.kind;
}

/** Проект записи (`PROJ`, `group/app`) по ключу; у записи без ключа трекера или форжа — `null`. */
export function boardProjectOf(source: SourceLike | undefined): string | null {
  if (!source?.key) return null;
  if (source.kind === 'tracker') return jiraProjectOf(source.key);
  if (source.kind === 'forge') return forgeProjectOf(source.key);
  return null;
}

/** Значение измерения «Проект»: `<система>:<проект>`; `null`, когда проекта нет. */
export function boardProjectValueOf(source: SourceLike | undefined): string | null {
  const project = boardProjectOf(source);
  const system = boardSystemOf(source);
  return project && system ? `${system}:${project}` : null;
}

/** Типы карточки для фильтра: тип тикета как есть, `@defect` по пресету, `@mr` по ключу форжа. */
export function boardTypesOf(card: Pick<BoardCard, 'ticket' | 'source' | 'preset'>): string[] {
  const out: string[] = [];
  const type = card.ticket?.type;
  if (type) out.push(type);
  if (card.preset === 'bug-fix') out.push(TYPE_DEFECT);
  if (card.source?.kind === 'forge' && /![0-9]+$/.test(card.source.key ?? '')) out.push(TYPE_MR);
  return out;
}

/** Строка для сравнения: нижний регистр, ё = е, пробелы схлопнуты. */
export function normalize(s: string): string {
  return s.toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
}

export function isActive(filter: InboxFilter): boolean {
  return (
    normalize(filter.q) !== '' ||
    filter.sources.length > 0 ||
    filter.projects.length > 0 ||
    filter.types.length > 0 ||
    filter.labels.length > 0 ||
    filter.areas.length > 0 ||
    filter.assignees.length > 0 ||
    filter.authors.length > 0
  );
}

type Dim = 'q' | 'sources' | 'projects' | 'types' | 'labels' | 'areas' | 'assignees' | 'authors';

export interface CardFacts {
  hay: string;
  hasTicket: boolean;
  source: string | null;
  project: string | null;
  types: readonly string[];
  labels: readonly string[];
  areas: readonly AreaValue[];
  assignees: readonly string[];
  author: string | null;
}

export function factsOf(card: BoardCard, ctx: InboxFilterContext): CardFacts {
  const t = card.ticket;
  const areas = t ? areasOf(t, ctx.classes) : [];
  const source = boardSystemOf(card.source);
  const project = boardProjectValueOf(card.source);
  const words = [
    card.title,
    card.source?.key ?? '',
    ...(t
      ? [
          ...t.labels,
          ...t.assignees,
          t.author ?? '',
          ...t.components,
          t.status ?? '',
          t.type ?? '',
          ...areas.map(ctx.areaName),
        ]
      : []),
  ];
  return {
    hay: normalize(words.join('\n')),
    hasTicket: !!t,
    source,
    project,
    types: boardTypesOf(card),
    labels: t?.labels ?? [],
    areas,
    assignees: t?.assignees ?? [],
    author: t?.author ?? null,
  };
}

function assigneeMatches(f: CardFacts, picks: readonly AssigneePick[]): boolean {
  if (!f.hasTicket) return false;
  return picks.some((pick) =>
    pick === 'none' ? f.assignees.length === 0 : f.assignees.includes(pick.slice(2)),
  );
}

/** Подходит ли карточка под фильтр; `skip` — измерение, которое в расчёт не входит (счёт вариантов). */
export function matches(f: CardFacts, filter: InboxFilter, skip?: Dim): boolean {
  const tokens = normalize(filter.q).split(' ').filter(Boolean);
  if (skip !== 'q' && !tokens.every((token) => f.hay.includes(token))) return false;
  if (
    skip !== 'sources' &&
    filter.sources.length > 0 &&
    !(f.source !== null && filter.sources.includes(f.source))
  )
    return false;
  if (
    skip !== 'projects' &&
    filter.projects.length > 0 &&
    !(f.project !== null && filter.projects.includes(f.project))
  )
    return false;
  if (
    skip !== 'types' &&
    filter.types.length > 0 &&
    !filter.types.some((type) => f.types.includes(type))
  )
    return false;
  if (
    skip !== 'labels' &&
    filter.labels.length > 0 &&
    !filter.labels.some((l) => f.labels.includes(l))
  )
    return false;
  if (skip !== 'areas' && filter.areas.length > 0 && !filter.areas.some((a) => f.areas.includes(a)))
    return false;
  if (skip !== 'assignees' && filter.assignees.length > 0 && !assigneeMatches(f, filter.assignees))
    return false;
  if (
    skip !== 'authors' &&
    filter.authors.length > 0 &&
    !(f.author !== null && filter.authors.includes(f.author))
  )
    return false;
  return true;
}

/** Карточки доски после фильтра: «Входящие» сужены, остальные колонки — как были. */
export function applyInboxFilter(
  cards: readonly BoardCard[],
  filter: InboxFilter,
  ctx: InboxFilterContext,
): BoardCard[] {
  if (!isActive(filter)) return [...cards];
  return cards.filter((c) => c.column !== 'inbox' || matches(factsOf(c, ctx), filter));
}

function counted<V extends string>(
  counts: Map<V, number>,
  selected: readonly V[],
): FacetOption<V>[] {
  for (const v of selected) if (!counts.has(v)) counts.set(v, 0);
  return [...counts]
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
}

const bump = <V>(m: Map<V, number>, v: V) => m.set(v, (m.get(v) ?? 0) + 1);

/**
 * Варианты фильтра со счётом: сколько карточек «Входящих» подойдёт, если выбрать значение при
 * прочих выбранных измерениях (своё измерение в счёт не входит — иначе выбранная метка обнулила
 * бы соседние). Метки предлагаются все, скрытые с карточки — со своим классом. Проекты при
 * выбранных источниках предлагаются только этих источников (каскад).
 */
export function facetsOf(
  inboxCards: readonly BoardCard[],
  filter: InboxFilter,
  ctx: InboxFilterContext,
): InboxFacets {
  const sources = new Map<string, number>();
  const projects = new Map<string, number>();
  const types = new Map<string, number>();
  const labels = new Map<string, number>();
  const areas = new Map<AreaValue, number>();
  const assignees = new Map<string, number>();
  const authors = new Map<string, number>();
  let unassigned = 0;
  // Значения, которые вообще есть во «Входящих», — вариант с нулём тоже виден.
  for (const c of inboxCards) {
    const source = boardSystemOf(c.source);
    if (source) sources.set(source, 0);
    const project = boardProjectValueOf(c.source);
    if (project && (filter.sources.length === 0 || (source && filter.sources.includes(source))))
      projects.set(project, 0);
    for (const type of boardTypesOf(c)) types.set(type, 0);
    const t = c.ticket;
    if (!t) continue;
    for (const l of t.labels) labels.set(l, 0);
    for (const a of areasOf(t, ctx.classes)) areas.set(a, 0);
    for (const p of t.assignees) assignees.set(p, 0);
    if (t.author) authors.set(t.author, 0);
  }
  for (const c of inboxCards) {
    const f = factsOf(c, ctx);
    if (f.source && matches(f, filter, 'sources')) bump(sources, f.source);
    if (f.project && projects.has(f.project) && matches(f, filter, 'projects'))
      bump(projects, f.project);
    if (matches(f, filter, 'types')) for (const type of new Set(f.types)) bump(types, type);
    if (!f.hasTicket) continue;
    if (matches(f, filter, 'labels')) for (const l of new Set(f.labels)) bump(labels, l);
    if (matches(f, filter, 'areas')) for (const a of f.areas) bump(areas, a);
    if (matches(f, filter, 'assignees')) {
      for (const p of new Set(f.assignees)) bump(assignees, p);
      if (f.assignees.length === 0) unassigned += 1;
    }
    if (matches(f, filter, 'authors') && f.author) bump(authors, f.author);
  }
  const people = filter.assignees.flatMap((p) => (p === 'none' ? [] : [p.slice(2)]));
  return {
    sources: counted(sources, filter.sources),
    projects: counted(projects, filter.projects),
    types: counted(types, filter.types),
    labels: counted(labels, filter.labels).map((o): LabelFacet => ({
      ...o,
      cls: ctx.classes.get(o.value) ?? 'shown',
    })),
    areas: counted(areas, filter.areas),
    assignees: counted(assignees, people),
    unassigned,
    authors: counted(authors, filter.authors),
  };
}
