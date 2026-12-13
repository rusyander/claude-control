import type { InboxSystem } from '@agentdeck/contracts/core/inbox';

/**
 * Черновик одного источника в окне. Списки, выбранные из каталога системы (проекты, доски,
 * метки), — массивы; набранные руками (метки дефекта, прочие репозитории) — текстом, чтобы поле не
 * «съедало» запятую на полуслове; в раздел `inbox` они превращаются только при записи.
 */
export interface SourceDraft {
  /** Ключ строки в окне — не меняется, когда человек правит имя. */
  key: string;
  id: string;
  system: InboxSystem;
  /** Подключение системы в панели (P207): id; основное — id = вид, в настройку не пишется. */
  connection: string;
  enabled: boolean;
  autoQueue: boolean;
  /** Область: ключи проектов Jira или пути проектов GitLab; пусто — весь сайт. */
  projects: string[];
  /** Доски Jira (id); у GitLab пусто. */
  boards: string[];
  /** Метки: у Jira — метки тикетов, у GitLab — метки задач. */
  labels: string[];
  /** У Jira — «назначенные на меня», у GitLab — задачи, назначенные на меня. */
  assignedToMe: boolean;
  /** Свой JQL (только Jira); пусто — нет. Задан — проекты и доски не читаются. */
  jql: string;
  reviewerMrs: boolean;
  ownMrsWithThreads: boolean;
  /** Локальная папка выбранного проекта GitLab: путь проекта → папка (пусто — не выбрана). */
  folders: Record<string, string>;
  /** Прочие строки «путь на форже = локальная папка» — руками. */
  repos: string;
  bugLabels: string;
}

/** Черновик всего раздела: источники, частота опроса в минутах, ответ в тикет. */
export interface InboxDraft {
  sources: SourceDraft[];
  pollMinutes: number;
  commentBack: boolean;
}

/**
 * Почему черновик не записать: код текста `coreInbox.sources.problems.<code>` и его подстановки;
 * `field` — ключ `coreInbox.sources.problems.fields.<field>`, окно переводит его само.
 */
export interface SourceProblem {
  code: 'id' | 'duplicate' | 'repos' | 'schema' | 'tooLong' | 'tooMany' | 'empty';
  values: Record<string, string>;
}

/** Поле источника, которое назвала схема ядра. */
export type SourceField =
  | 'labels'
  | 'jql'
  | 'repos'
  | 'bugLabels'
  | 'projects'
  | 'boards'
  | 'connection'
  | 'other';

/** Подключение глазами окна: то, что нужно полосе и выбору «Подключение». */
export interface ConnectionChoice {
  /** GitHub виден в полосе серым: входящих у него нет (D16). */
  kind: InboxSystem | 'github';
  id: string;
  label: string;
  host: string;
  primary: boolean;
  /** Включено и с ключом: из него можно читать. */
  usable: boolean;
}
