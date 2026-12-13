import type { IntegrationConnection } from '@agentdeck/contracts';
import type { ConfigView, CoreConfig } from '@agentdeck/contracts/core/config';
import {
  INBOX_DEFAULTS,
  inboxSourceSchema,
  type InboxSection,
  type InboxSource,
  type InboxSystem,
} from '@agentdeck/contracts/core/inbox';
import type {
  ConnectionChoice,
  InboxDraft,
  SourceDraft,
  SourceField,
  SourceProblem,
} from './inboxSources.types';

/**
 * Окно «Источники входящих» (этап 12, I7, D16, D28): раздел `inbox` настройки ядра ↔ черновик окна.
 * Раздел пишет только `POST /v1/config` человека (строгий суд); черновик живёт в окне, и запись
 * собирает раздел из него целиком. Новый источник никогда не ставит записи в очередь сам —
 * «Сам в очередь» включает только человек (P183).
 */

/** Имя источника — та же форма, что у схемы ядра (`inboxSourceSchema.id`). */
export const SOURCE_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** Частоты опроса в окне, минуты; чаще минуты трекер не спрашивают (схема ядра). */
export const POLL_MINUTES = [1, 5, 15, 30, 60] as const;

const DEFAULT_POLL_MINUTES = INBOX_DEFAULTS.pollMs / 60_000;

let keySeq = 0;
const nextKey = () => `src-${++keySeq}`;

const listText = (list: readonly string[] | undefined) => (list ?? []).join(', ');

/** Список из текста через запятую: пробелы по краям срезаны, пустые и повторы выброшены. */
export function listOf(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(',')) {
    const value = raw.trim();
    if (value && !out.includes(value)) out.push(value);
  }
  return out;
}

/** Строки репозиториев из записи: «путь на форже = локальная папка». */
export function reposText(repos: Record<string, string>): string {
  return Object.entries(repos)
    .map(([forge, local]) => `${forge} = ${local}`)
    .join('\n');
}

/**
 * Репозитории из текста: строка на проект, делитель — первый «=» (в локальном пути «=» бывает,
 * в пути проекта на форже — нет). Пустые строки пропущены; строка без пути с обеих сторон — ошибка.
 */
export function reposOf(text: string): { repos: Record<string, string>; bad: string[] } {
  const repos: Record<string, string> = {};
  const bad: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const at = line.indexOf('=');
    const forge = at > 0 ? line.slice(0, at).trim() : '';
    const local = at > 0 ? line.slice(at + 1).trim() : '';
    if (!forge || !local) bad.push(line);
    else repos[forge] = local;
  }
  return { repos, bad };
}

/**
 * Репозитории записи → папки выбранных проектов GitLab и прочие строки: строка, чей путь — один из
 * выбранных проектов, уходит в «Локальную папку» этого проекта, остальные остаются текстом.
 */
function splitRepos(
  repos: Record<string, string>,
  projects: readonly string[],
): { folders: Record<string, string>; rest: Record<string, string> } {
  const folders: Record<string, string> = {};
  const rest: Record<string, string> = {};
  for (const [forge, local] of Object.entries(repos)) {
    if (projects.includes(forge)) folders[forge] = local;
    else rest[forge] = local;
  }
  return { folders, rest };
}

function sourceDraftOf(source: InboxSource): SourceDraft {
  const common = {
    key: nextKey(),
    id: source.id,
    system: source.system,
    connection: source.connection ?? source.system,
    enabled: source.enabled,
    autoQueue: source.autoQueue ?? false,
    bugLabels: listText(source.bugLabels),
  };
  if (source.system === 'jira') {
    return {
      ...common,
      projects: [...(source.jira.projects ?? [])],
      boards: [...(source.jira.boards ?? [])],
      labels: [...source.jira.labels],
      assignedToMe: source.jira.assignedToMe,
      jql: source.jira.jql ?? '',
      reviewerMrs: false,
      ownMrsWithThreads: false,
      folders: {},
      repos: reposText(source.repos),
    };
  }
  const projects = [...(source.gitlab.projects ?? [])];
  const { folders, rest } = splitRepos(source.repos, projects);
  return {
    ...common,
    projects,
    boards: [],
    labels: [...source.gitlab.issues.labels],
    assignedToMe: source.gitlab.issues.assignedToMe,
    jql: '',
    reviewerMrs: source.gitlab.reviewerMrs,
    ownMrsWithThreads: source.gitlab.ownMrsWithThreads,
    folders,
    repos: reposText(rest),
  };
}

/** Черновик окна из действующего раздела; раздела нет — умолчания ядра (`INBOX_DEFAULTS`). */
export function draftOf(section: InboxSection | undefined): InboxDraft {
  return {
    sources: (section?.sources ?? []).map(sourceDraftOf),
    pollMinutes: (section?.pollMs ?? INBOX_DEFAULTS.pollMs) / 60_000,
    commentBack: section?.commentBack ?? INBOX_DEFAULTS.commentBack,
  };
}

/** Свободное имя для нового источника: основа, занята — с номером (`jira-2`, `jira-3`…). */
export function freeIdOf(base: string, taken: readonly string[]): string {
  if (!taken.includes(base)) return base;
  let n = 2;
  while (taken.includes(`${base}-${n}`)) n += 1;
  return `${base}-${n}`;
}

const emptyDraft = (system: InboxSystem, id: string, connection: string): SourceDraft => ({
  key: nextKey(),
  id,
  system,
  connection,
  enabled: true,
  autoQueue: false,
  projects: [],
  boards: [],
  labels: [],
  assignedToMe: false,
  jql: '',
  reviewerMrs: false,
  ownMrsWithThreads: false,
  folders: {},
  repos: '',
  bugLabels: '',
});

/**
 * Новый источник на основном подключении: включён, но в очередь сам ничего не ставит (D28 —
 * `autoQueue` выключен), и ничего не читает, пока человек не назовёт метки, «назначенные» или списки.
 */
export function newSourceDraft(system: InboxSystem, taken: readonly string[]): SourceDraft {
  return emptyDraft(system, freeIdOf(system, taken), system);
}

/**
 * Источник одним нажатием на подключении из полосы «Подключённые системы»: имя — id подключения
 * (`-2` при занятом), читает назначенное на меня (у GitLab и MR, где я ревьюер). В очередь сам —
 * ВЫКЛЮЧЕНО всегда (D28, P183): включить может только человек, и только своей записью настройки.
 */
export function sourceFromConnection(
  connection: { kind: InboxSystem; id: string },
  taken: readonly string[],
): SourceDraft {
  const draft = emptyDraft(connection.kind, freeIdOf(connection.id, taken), connection.id);
  draft.assignedToMe = true;
  if (connection.kind === 'gitlab') draft.reviewerMrs = true;
  return draft;
}

/** «Добавить все»: по источнику на каждое пригодное подключение Jira и GitLab, имена не пересекаются. */
export function sourcesFromConnections(
  connections: readonly ConnectionChoice[],
  taken: readonly string[],
): SourceDraft[] {
  const out: SourceDraft[] = [];
  const names = [...taken];
  for (const connection of connections) {
    const { kind, id } = connection;
    if (!connection.usable || kind === 'github') continue;
    const draft = sourceFromConnection({ kind, id }, names);
    names.push(draft.id);
    out.push(draft);
  }
  return out;
}

/** Подключения из ответа сервера → выбор окна: только Jira, GitLab, GitHub (GitHub — серым). */
export function connectionChoicesOf(
  list: readonly IntegrationConnection[] | undefined,
): ConnectionChoice[] {
  const out: ConnectionChoice[] = [];
  for (const c of list ?? []) {
    if (c.kind !== 'jira' && c.kind !== 'gitlab' && c.kind !== 'github') continue;
    out.push({
      kind: c.kind,
      id: c.id,
      label: c.label,
      host: c.host,
      primary: c.primary,
      usable: c.enabled && c.hasToken,
    });
  }
  return out;
}

/** Имя подключения в окне: подпись человека, иначе хост; основное помечено. */
export function connectionLabel(
  connection: Pick<ConnectionChoice, 'label' | 'host' | 'primary'>,
  primaryWord: string,
): string {
  const name = connection.label.trim() || connection.host;
  return connection.primary ? `${name} (${primaryWord})` : name;
}

/** Своя метка из поиска: края срезаны; пусто или длиннее предела схемы (200) — не принимается. */
export function labelOfFree(value: string): string | null {
  const label = value.trim();
  return label && label.length <= 200 ? label : null;
}

/** Сколько источников черновика читают это подключение. */
export function sourcesOn(draft: InboxDraft, connection: Pick<ConnectionChoice, 'kind' | 'id'>) {
  return draft.sources.filter((s) => s.system === connection.kind && s.connection === connection.id)
    .length;
}

/** Читает ли источник хоть что-то: без меток, «назначенных», запроса и списков MR опрос пуст. */
function readsSomething(draft: SourceDraft): boolean {
  if (draft.labels.length > 0 || draft.assignedToMe) return true;
  if (draft.system === 'jira') return draft.jql.trim() !== '';
  return draft.reviewerMrs || draft.ownMrsWithThreads;
}

function sourceOf(draft: SourceDraft, repos: Record<string, string>): unknown {
  const bugLabels = listOf(draft.bugLabels);
  const common = {
    id: draft.id,
    enabled: draft.enabled,
    repos,
    ...(bugLabels.length > 0 ? { bugLabels } : {}),
    // Пишется всегда, и выключенным тоже: кто включил очередь, видно по записи настройки (P183).
    autoQueue: draft.autoQueue,
    // Основное подключение не пишется: старая настройка и старое ядро читают её как прежде.
    ...(draft.connection && draft.connection !== draft.system
      ? { connection: draft.connection }
      : {}),
  };
  if (draft.system === 'jira') {
    const jql = draft.jql.trim();
    return {
      ...common,
      system: 'jira',
      jira: {
        labels: [...draft.labels],
        assignedToMe: draft.assignedToMe,
        ...(jql ? { jql } : {}),
        ...(draft.projects.length > 0 ? { projects: [...draft.projects] } : {}),
        ...(draft.boards.length > 0 ? { boards: [...draft.boards] } : {}),
      },
    };
  }
  return {
    ...common,
    system: 'gitlab',
    gitlab: {
      ...(draft.projects.length > 0 ? { projects: [...draft.projects] } : {}),
      issues: { labels: [...draft.labels], assignedToMe: draft.assignedToMe },
      reviewerMrs: draft.reviewerMrs,
      ownMrsWithThreads: draft.ownMrsWithThreads,
    },
  };
}

/** Поле окна по пути ошибки схемы: первое узнанное имя с конца пути, иначе «значение». */
function fieldOf(path: readonly PropertyKey[]): SourceField {
  const names = path.filter((p): p is string => typeof p === 'string');
  if (names.includes('jql')) return 'jql';
  if (names.includes('bugLabels')) return 'bugLabels';
  if (names.includes('labels')) return 'labels';
  if (names.includes('repos')) return 'repos';
  if (names.includes('projects')) return 'projects';
  if (names.includes('boards')) return 'boards';
  if (names.includes('connection')) return 'connection';
  return 'other';
}

/**
 * Отказ схемы ядра словами окна: какое поле и какой предел. Английская проза zod человеку не
 * показывается — до записи её видит только окно (поле длиннее предела, меток больше предела).
 */
function schemaProblemOf(
  id: string,
  issue:
    | { code: string; path: readonly PropertyKey[]; maximum?: unknown; origin?: unknown }
    | undefined,
): SourceProblem {
  const field = fieldOf(issue?.path ?? []);
  if (issue?.code === 'too_big' && issue.maximum !== undefined) {
    const code = issue.origin === 'array' ? 'tooMany' : 'tooLong';
    return { code, values: { id, field, max: String(issue.maximum) } };
  }
  return { code: 'schema', values: { id, field } };
}

/**
 * Раздел `inbox` из черновика — или причины, почему его не записать: имя не той формы, занятое
 * имя, плохая строка репозитория, источник, который ничего не читает, и всё, что не прошло схему
 * ядра. Частота и ответ в тикет по умолчанию не пишутся (умолчание — ядра).
 */
export function sectionOf(
  draft: InboxDraft,
): { ok: true; section: InboxSection } | { ok: false; problems: SourceProblem[] } {
  const problems: SourceProblem[] = [];
  const sources: InboxSource[] = [];
  const seen = new Set<string>();
  for (const row of draft.sources) {
    if (!SOURCE_ID.test(row.id)) {
      problems.push({ code: 'id', values: { id: row.id } });
      continue;
    }
    if (seen.has(row.id)) problems.push({ code: 'duplicate', values: { id: row.id } });
    seen.add(row.id);
    const { repos: typed, bad } = reposOf(row.repos);
    for (const line of bad) problems.push({ code: 'repos', values: { line } });
    // Папки выбранных проектов поверх строк руками; у снятого с выбора проекта папка не пишется.
    const repos = { ...typed };
    for (const project of row.projects) {
      const folder = row.folders[project]?.trim();
      if (folder) repos[project] = folder;
    }
    if (!readsSomething(row)) problems.push({ code: 'empty', values: { id: row.id } });
    const parsed = inboxSourceSchema.safeParse(sourceOf(row, repos));
    if (parsed.success) sources.push(parsed.data);
    else problems.push(schemaProblemOf(row.id, parsed.error.issues[0]));
  }
  if (problems.length > 0) return { ok: false, problems };
  const pollMs = Math.round(draft.pollMinutes * 60_000);
  return {
    ok: true,
    section: {
      ...(draft.pollMinutes !== DEFAULT_POLL_MINUTES ? { pollMs } : {}),
      sources,
      ...(draft.commentBack ? { commentBack: true } : {}),
    },
  };
}

/**
 * Документ записи: действующая настройка, от которой открыто окно, с новым разделом `inbox`, и её
 * отпечаток. Прочие разделы — как были: правка входящих не трогает чужого. Отпечаток устарел
 * (настройку записали мимо окна) — ядро ответит 409, и окно предложит перечитать, а не перетрёт.
 */
export function withInbox(
  view: ConfigView,
  section: InboxSection,
): { doc: CoreConfig; baseDigest: string } {
  return { doc: { ...view.doc, inbox: section }, baseDigest: view.digest };
}

/** Варианты частоты: список окна и действующее значение, если человек ставил иное. */
export function pollChoices(current: number): number[] {
  const list: number[] = [...POLL_MINUTES];
  if (!list.includes(current)) list.push(current);
  return list.sort((a, b) => a - b);
}
