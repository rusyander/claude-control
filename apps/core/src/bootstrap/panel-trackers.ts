import type { ForgeInbox } from '@agentdeck/contracts/core/forge';
import {
  connectionById,
  sameHost,
  type Connection,
} from '@agentdeck/contracts/integration-connections';
import { trimUrl } from '@agentdeck/trackers/client';
import { createForgeInbox } from '../adapters/forge/index.ts';
import { createJiraTracker, type CoreTracker } from '../adapters/tracker/index.ts';
import { createCaFetch } from '../platform/net/ca-fetch.ts';
import type { NetFetch } from '../platform/net/net.types.ts';
import {
  connectionCredential,
  readPanelIntegrations,
  type PanelCredential,
} from './panel-integrations.ts';
import { INBOX_DEFAULTS } from '@agentdeck/contracts/core/inbox';
import type { ConfigView } from '@agentdeck/contracts/core/config';
import { boardFilePath, readBoardFile } from '../conductor/board/store.ts';
import { readHumanLedger } from '../conductor/human/ledger.ts';
import {
  raiseTrackerWriteAsk,
  trackerWriteApproval,
} from '../conductor/human/tracker-write-ask.ts';
import type { LiveTask } from '../journal/resume.ts';
import { readCoreConfig } from '../platform/core-config/read.ts';
import { layoutOf } from '../platform/core-home.ts';
import type { OutboxPort } from '../publisher/push/push.types.ts';
import type { TrackerCommentPort } from '../publisher/tracker-comment.ts';

/**
 * Трекер и входящие форжа по настройкам панели — ТОЛЬКО чтение (этап 12, D15, P165): сайт Jira и
 * GitLab — в открытом `state.json` панели (`settings.integrations`), значение доступа — в её
 * зашифрованном хранилище под `int:<вид>` (у дополнительного подключения `int:<вид>:<id>`, P207;
 * `@agentdeck/keys`). Источник входящих называет подключение; нет — основное. Ядро в каталог панели не пишет;
 * значение доступа живёт в замыкании порта и в заголовке запроса, наружу — только вид учётки
 * (`credential`) и причина с кодом.
 */

export type TrackerCredential = PanelCredential;

export interface PanelTrackerDeps {
  fetch?: NetFetch;
  caCertPath?: string;
  timeoutMs?: number;
}

export type PanelPort<P> = { port: P; credential: TrackerCredential } | { unknown: string };

/**
 * Подключение вида по id из каталога панели (P207, P209): нет id — основное (id = вид). Нет
 * каталога, файла, раздела или названного подключения — причина; соседнее не подставляется.
 */
export function panelConnection(
  appData: string | null | undefined,
  kind: 'jira' | 'gitlab',
  connection: string | undefined,
): { value: Connection } | { unknown: string } {
  const id = connection ?? kind;
  const label = id === kind ? `${kind} integration` : `${kind} connection ${id}`;
  const got = readPanelIntegrations(appData);
  if ('absent' in got) return { unknown: `${got.absent}: ${kind} is not configured` };
  if ('unknown' in got) return { unknown: `panel state.json unreadable: ${got.unknown}` };
  const found = connectionById(got.value, kind, id);
  if (!found)
    return {
      unknown:
        id === kind ? `${kind} is not configured in the panel` : `${label} not found in the panel`,
    };
  if (!found.enabled) return { unknown: `${label} is off in the panel` };
  return { value: found };
}

/**
 * Jira панели для ядра — подключение `connection` (нет — основное). Не включена, без адреса или
 * названное не найдено — `unknown` (источник не читается, записи не тронуты); ключа нет — порт
 * есть, но каждое чтение называет `missing`. Адрес запросов — сайт ЭТОГО подключения, ключ — его
 * собственный (P208).
 */
export function jiraOfPanel(
  appData: string | null | undefined,
  connection: string | undefined,
  deps: PanelTrackerDeps = {},
): PanelPort<CoreTracker> {
  const got = panelConnection(appData, 'jira', connection);
  if ('unknown' in got) return got;
  const jira = got.value;
  const baseUrl = trimUrl(jira.baseUrl);
  if (!baseUrl) return { unknown: 'jira integration has no site address in the panel' };
  // Пусто — как панель (`toAccess`): с почтой облако, без почты своя установка.
  const guessed = jira.email.trim() ? 'cloud' : 'server';
  const deployment = jira.deployment || guessed;
  const cred = connectionCredential(appData!, jira);
  const port = createJiraTracker({
    site: { baseUrl, deployment },
    email: jira.email.trim(),
    token: cred.token,
    ...(cred.problem ? { tokenProblem: cred.problem } : {}),
    fetch: deps.fetch ?? createCaFetch(deps.caCertPath ?? ''),
    ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
  });
  return { port, credential: cred.credential };
}

export interface CommentBackDeps extends PanelTrackerDeps {
  coreHome: string;
  panelAppData?: string | null;
  /** Причина пропуска не журналится; придержанная и неудачная запись — заметка ядра. */
  note?: (event: string, data: Record<string, unknown>) => void;
}

/**
 * Порт комментария назад для попытки публикации (Z7, P166): всё решается на КАЖДОМ открытии MR по
 * действующей настройке ядра — `inbox.commentBack` (по умолчанию выключено), пункт 9
 * `humanPoints.trackerWrites` (пол — `ask`), запись доски задачи (источник трекера, тикет).
 * Задача не с доски, не из трекера, источник не Jira, Jira панели не собрана — `skip` с причиной.
 * Пункт 9 (W2-D): вопрос `tracker-write` и его ответ — книга вопросов задачи; отпускает запись
 * `publish-wiring/comment-release.ts`.
 */
export function commentBackOf(
  deps: CommentBackDeps,
): (task: LiveTask, outbox: OutboxPort) => TrackerCommentPort {
  const layout = layoutOf(deps.coreHome);
  return (task, outbox) => {
    const config = (): ConfigView | null => {
      const got = readCoreConfig(layout);
      return 'value' in got && !got.value.drift ? got.value : null;
    };
    return {
      outbox,
      async target() {
        const view = config();
        if (!view) return { skip: 'core config unread or drifted: no comment back' };
        const inbox = { ...INBOX_DEFAULTS, ...view.doc.inbox };
        if (inbox.commentBack !== true) return { skip: 'comment back is off (inbox.commentBack)' };
        const born = task.state.created?.boardEntry;
        if (!born) return { skip: 'task did not start from the board' };
        if (born.source !== 'tracker')
          return { skip: `task source is ${born.source}, not tracker` };
        const entry = readBoardFile(boardFilePath(layout.root)).entries.find(
          (e) => e.entryId === born.entryId,
        );
        if (!entry) return { skip: `board entry ${born.entryId} not found` };
        const { system, key } = entry.source;
        if (!system || !key) return { skip: 'board entry has no ticket key' };
        const source = inbox.sources.find((s) => s.id === system);
        if (source?.system !== 'jira') return { skip: `inbox source ${system} is not jira` };
        // Подключение источника (P207, нет — основное); комментарий — только на хост, откуда тикет
        // прочитан (P208): источник, перенаправленный на другой экземпляр, тот же ключ там не тронет.
        const conn = panelConnection(deps.panelAppData, 'jira', source.connection);
        if ('unknown' in conn) return { skip: conn.unknown };
        if (entry.source.url && !sameHost(entry.source.url, conn.value))
          return {
            skip: `ticket ${key} was read from another host than jira connection ${conn.value.id}`,
          };
        const jira = jiraOfPanel(deps.panelAppData, source.connection, deps);
        if ('unknown' in jira) return { skip: jira.unknown };
        return { target: { system, key, post: (body) => jira.port.comment(key, body) } };
      },
      wrote: (key) =>
        Object.values(task.state.actions).some(
          (a) => a.kind === 'tracker-write' && a.target === key,
        ),
      trackerWrites: () => config()?.doc.humanPoints?.trackerWrites ?? 'ask',
      approval: (key, unitId) => trackerWriteApproval(readHumanLedger(task), key, unitId),
      askApproval(target, mr) {
        const got = raiseTrackerWriteAsk(task, target, mr);
        if (got.kind !== 'asked' && got.kind !== 'duplicate')
          deps.note?.('inbox.comment-back', {
            taskId: task.taskId,
            message: `point 9 ask for ${target.key} not raised: ${got.reason}`,
          });
      },
      note: (message) => deps.note?.('inbox.comment-back', { taskId: task.taskId, message }),
    };
  };
}

/**
 * Входящие GitLab по подключению панели `connection` (нет — основное; D16, P209); не включено или
 * не найдено — `unknown`. Ключ — собственный ключ подключения (P208).
 */
export function forgeInboxOfPanel(
  appData: string | null | undefined,
  connection: string | undefined,
  deps: PanelTrackerDeps = {},
): PanelPort<ForgeInbox> {
  if (!appData) return { unknown: 'no panel data directory: forge settings unread' };
  const got = panelConnection(appData, 'gitlab', connection);
  if ('unknown' in got) return got;
  const site = got.value;
  const cred = connectionCredential(appData, site);
  const port = createForgeInbox({
    kind: 'gitlab',
    baseUrl: site.siteUrl,
    token: cred.token,
    ...(cred.problem ? { tokenProblem: cred.problem } : {}),
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
    ...(deps.caCertPath ? { caCertPath: deps.caCertPath } : {}),
    ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
  });
  return { port, credential: cred.credential };
}
