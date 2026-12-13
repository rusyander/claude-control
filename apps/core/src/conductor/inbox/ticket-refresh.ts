import type { BoardTicket } from '@agentdeck/contracts/core/board';
import type { InboxSource } from '@agentdeck/contracts/core/inbox';
import { quoteJql } from '@agentdeck/trackers/jira';
import type { TrackerIssue } from '@agentdeck/trackers/jira.types';
import type { CoreTracker } from '../../adapters/tracker/tracker.types.ts';
import type { BoardPort } from '../board/board.types.ts';
import { refreshTicket } from './dedupe.ts';
import type { InboxRead } from './inbox.types.ts';
import { ticketOf } from './ticket.ts';

/**
 * Дочитка свойств тикетов, выпавших из опроса (A3). Опрос Jira читает 100 свежих тикетов; запись,
 * чей тикет в эту сотню не попал, иначе навсегда осталась бы без исполнителя и статуса (или со
 * старыми) — а фильтр «Входящих» по ним и разбирает. Здесь такие записи перечитываются по ключу:
 * `key in (…)` пачками до 50, не больше 4 запросов на источник за круг, каждая запись — не чаще
 * раза в 6 часов (память процесса: перезапуск ядра просто перечитает всё один раз).
 *
 * Своя Jira отказывает ВСЕМУ запросу 400, если хоть одного ключа нет (тикет удалён или перенесён):
 * такая пачка делится пополам, половины ждут следующих кругов; одиночный ключ с 400 откладывается
 * на сутки, остальные читаются. 429/503 с `Retry-After` возвращается опросу — он держит источник.
 *
 * Пишется только тихое обновление свойств (`refreshTicket`) одной записью доски — ни пометки, ни
 * причины, ни снимка запуска. Заметки — одна строка, без текста тикета.
 */

export const TICKET_REFRESH = {
  /** Ключей в одном `key in (…)`. */
  batch: 50,
  /** Запросов к трекеру на источник за круг. */
  callsPerRound: 4,
  /** Запись перечитывается не чаще. */
  ttlMs: 6 * 3_600_000,
  /** Одиночный ключ, на который трекер ответил 400, ждёт столько. */
  holdMs: 24 * 3_600_000,
} as const;

const JIRA_KEY = /^[A-Z][A-Z0-9_]*-\d+$/;

type JiraSource = Extract<InboxSource, { system: 'jira' }>;
type Port = { port: CoreTracker } | { unknown: string };

export interface TicketRefreshDeps {
  now(): number;
  note(message: string): void;
  /** Тикет → строка входящих (`jiraRead` опроса): те же поля, та же обрезка. */
  read(source: JiraSource, issue: TrackerIssue): InboxRead | null;
}

export interface TicketRefreshRound {
  /** Записей, которым обновлены свойства. */
  refreshed: number;
  /** Ключей, отправленных трекеру. */
  asked: number;
  /** Трекер просил подождать: опрос держит источник этот срок. */
  retryAfterMs?: number;
}

export interface TicketRefresh {
  /**
   * Один круг дочитки источника. `seenKeys` — ключи, которые опрос этого круга уже прочёл (их
   * свойства обновил сам приём). Порт берётся лениво: дочитывать нечего — трекер не трогается.
   */
  round(
    source: JiraSource,
    port: () => Port,
    board: BoardPort,
    seenKeys: ReadonlySet<string>,
  ): Promise<TicketRefreshRound>;
}

interface Due {
  key: string;
  checkedAt: number;
}

export function createTicketRefresh(deps: TicketRefreshDeps): TicketRefresh {
  /** Когда ключ (источник + ключ) читался последний раз. */
  const checkedAt = new Map<string, number>();
  /** Одиночные ключи с отказом 400: до какого срока не спрашивать. */
  const heldUntil = new Map<string, number>();
  /** Половины пачек с отказом 400 — по источнику, читаются первыми в следующих кругах. */
  const splits = new Map<string, string[][]>();

  const id = (source: JiraSource, key: string) => `${source.id}\u0000${key}`;

  /** Ключи записей источника, которые ждут человека и давно не читались; старые — первыми. */
  const dueKeys = (source: JiraSource, board: BoardPort, seen: ReadonlySet<string>): Due[] => {
    if (!board.intake) return [];
    const now = deps.now();
    const keys = board.intake<string[]>(null, (file) => ({
      write: false,
      value: file.entries
        .filter(
          (e) =>
            (e.state === 'inbox' || e.state === 'queued') &&
            e.source.kind === 'tracker' &&
            e.source.system === source.id &&
            typeof e.source.key === 'string',
        )
        .map((e) => e.source.key as string),
    }));
    const out: Due[] = [];
    for (const key of new Set(keys)) {
      if (!JIRA_KEY.test(key) || seen.has(key)) continue;
      const held = heldUntil.get(id(source, key));
      if (held !== undefined && now < held) continue;
      const at = checkedAt.get(id(source, key)) ?? 0;
      if (at !== 0 && now - at < TICKET_REFRESH.ttlMs) continue;
      out.push({ key, checkedAt: at });
    }
    return out.sort((a, b) => a.checkedAt - b.checkedAt);
  };

  /** Пачки круга: сначала отложенные половины (с ещё нужными ключами), затем остальное по 50. */
  const batchesOf = (
    source: JiraSource,
    due: readonly Due[],
  ): { queued: string[][]; rest: string[][] } => {
    const wanted = new Set(due.map((d) => d.key));
    const queued = (splits.get(source.id) ?? [])
      .map((batch) => batch.filter((k) => wanted.has(k)))
      .filter((batch) => batch.length > 0);
    const inSplits = new Set(queued.flat());
    const keys = due.map((d) => d.key).filter((k) => !inSplits.has(k));
    const rest: string[][] = [];
    for (let i = 0; i < keys.length; i += TICKET_REFRESH.batch)
      rest.push(keys.slice(i, i + TICKET_REFRESH.batch));
    return { queued, rest };
  };

  const write = (
    source: JiraSource,
    board: BoardPort,
    fresh: Map<string, BoardTicket | undefined>,
  ) =>
    board.intake
      ? board.intake<number>(null, (file) => {
          let count = 0;
          for (const entry of file.entries) {
            const key = entry.source.key;
            if (entry.source.kind !== 'tracker' || entry.source.system !== source.id) continue;
            if (key === undefined || !fresh.has(key)) continue;
            if (refreshTicket(entry, fresh.get(key))) count += 1;
          }
          return { write: count > 0, value: count };
        })
      : 0;

  return {
    async round(source, port, board, seenKeys) {
      const due = dueKeys(source, board, seenKeys);
      if (due.length === 0) return { refreshed: 0, asked: 0 };
      const got = port();
      if ('unknown' in got) return { refreshed: 0, asked: 0 };
      const { queued, rest } = batchesOf(source, due);
      const batches = [...queued, ...rest];
      const done = new Set<string[]>();
      const fresh = new Map<string, BoardTicket | undefined>();
      const nextSplits: string[][] = [];
      let asked = 0;
      let retryAfterMs: number | undefined;
      for (const batch of batches.slice(0, TICKET_REFRESH.callsPerRound)) {
        const jql = `key in (${batch.map(quoteJql).join(', ')})`;
        asked += batch.length;
        const found = await got.port.search({ jql, limit: TICKET_REFRESH.batch });
        if ('value' in found || ('unknown' in found && 'status' in found)) done.add(batch);
        if ('value' in found) {
          const now = deps.now();
          for (const issue of found.value.issues) {
            const read = deps.read(source, issue);
            if (read) fresh.set(issue.key, ticketOf(read));
          }
          // Ключ, которого нет в ответе, тоже прочитан: тикет вне видимости учётки, ждать нечего.
          for (const key of batch) checkedAt.set(id(source, key), now);
          continue;
        }
        if ('unknown' in found && 'status' in found) {
          if (batch.length === 1) {
            heldUntil.set(id(source, batch[0]!), deps.now() + TICKET_REFRESH.holdMs);
            deps.note(
              `inbox: source ${source.id} backfill: key ${batch[0]} refused (400), held 24h`,
            );
          } else {
            const half = Math.ceil(batch.length / 2);
            nextSplits.push(batch.slice(0, half), batch.slice(half));
            deps.note(
              `inbox: source ${source.id} backfill: batch of ${batch.length} refused (400), split for the next round`,
            );
          }
          continue;
        }
        if ('unknown' in found && 'retryAfterMs' in found) retryAfterMs = found.retryAfterMs;
        deps.note(
          `inbox: source ${source.id} backfill stopped: ${'unknown' in found ? found.unknown : 'absent'}`,
        );
        break;
      }
      // Новые половины и не дошедшие до трекера старые ждут следующего круга; обычные пачки
      // следующий круг соберёт заново из ключей, которые всё ещё не прочитаны.
      const keep = [...nextSplits, ...queued.filter((b) => !done.has(b))];
      if (keep.length > 0) splits.set(source.id, keep);
      else splits.delete(source.id);
      const refreshed = fresh.size > 0 ? write(source, board, fresh) : 0;
      if (refreshed > 0)
        deps.note(
          `inbox: source ${source.id} backfill: ${asked} key(s) read, ${refreshed} entr(ies) refreshed`,
        );
      return { refreshed, asked, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) };
    },
  };
}
