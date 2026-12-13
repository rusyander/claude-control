import type { TrackerSend } from './index.ts';
import { callJson } from './client.ts';
import type { TrackerSite } from './client.types.ts';
import { JIRA_SYSTEM, quoteJql, searchIssues, type Capped } from './jira.ts';

export { listProjectsCapped, PROJECTS_CAP, type Capped } from './jira.ts';

/**
 * Каталоги Jira для выбора источника входящих (P212): проекты, доски, метки — с потолками.
 * Потолок назван ответом (`truncated`), а не молча срезан: экран говорит «уточните поиск».
 *
 * Доски — agile API (`/rest/agile/1.0`), у Jira без Software его нет: 404 — вызывающий отвечает
 * `unsupported`. Метки собираются из недавних задач: у Server/DC метод списка меток отсутствует.
 */

export const BOARDS_CAP = 500;
export const LABELS_FROM_ISSUES = 100;

export interface TrackerBoard {
  id: string;
  name: string;
  /** Ключ проекта доски, если Jira его назвала. */
  projectKey?: string;
}

function agileApi(site: TrackerSite): string {
  return `${site.baseUrl}/rest/agile/1.0`;
}

/** Доски agile постранично до `cap`; `q` — фильтр имени на стороне Jira. */
export async function listBoards(
  site: TrackerSite,
  send: TrackerSend,
  options: { q?: string; cap?: number } = {},
): Promise<Capped<TrackerBoard>> {
  const cap = options.cap ?? BOARDS_CAP;
  const name = options.q?.trim();
  const items: TrackerBoard[] = [];
  let startAt = 0;
  for (;;) {
    const query = `startAt=${startAt}&maxResults=50${name ? `&name=${encodeURIComponent(name)}` : ''}`;
    const page = await callJson<{
      values?: Array<{ id?: number | string; name?: string; location?: { projectKey?: string } }>;
      isLast?: boolean;
    } | null>(send, {
      url: `${agileApi(site)}/board?${query}`,
      method: 'GET',
      system: JIRA_SYSTEM,
    });
    const values = page?.values ?? [];
    for (const raw of values) {
      if (raw.id === undefined) continue;
      items.push({
        id: String(raw.id),
        name: raw.name ?? String(raw.id),
        ...(raw.location?.projectKey ? { projectKey: raw.location.projectKey } : {}),
      });
    }
    startAt += values.length;
    const more = values.length > 0 && page?.isLast !== true;
    if (items.length >= cap)
      return { items: items.slice(0, cap), truncated: more || items.length > cap };
    if (!more) return { items, truncated: false };
  }
}

/**
 * Фильтр доски — то, во что доска превращается в JQL (`filter = <id>`). Доски нет или у неё нет
 * фильтра — `undefined`; прочие отказы (401, 429…) бросаются как есть.
 */
export async function boardFilterId(
  site: TrackerSite,
  send: TrackerSend,
  boardId: string,
): Promise<string | undefined> {
  if (!/^\d+$/.test(boardId)) return undefined;
  const config = await callJson<{ filter?: { id?: number | string } } | null>(send, {
    url: `${agileApi(site)}/board/${boardId}/configuration`,
    method: 'GET',
    system: JIRA_SYSTEM,
  });
  const id = config?.filter?.id;
  return id === undefined || id === null || id === '' ? undefined : String(id);
}

/**
 * Метки из недавних задач (не больше `LABELS_FROM_ISSUES`), по проектам, если названы. Список
 * обрезан по определению — метки старых задач сюда не попадут, экран даёт свободный ввод.
 */
export async function harvestLabels(
  site: TrackerSite,
  send: TrackerSend,
  options: { projects?: readonly string[]; q?: string } = {},
): Promise<Capped<string>> {
  const projects = (options.projects ?? []).filter((key) => /^[A-Z][A-Z0-9_]*$/i.test(key));
  const scope = projects.length > 0 ? `project in (${projects.map(quoteJql).join(', ')}) AND ` : '';
  const issues = await searchIssues(site, send, {
    jql: `${scope}labels is not EMPTY ORDER BY updated DESC`,
    limit: LABELS_FROM_ISSUES,
    related: true,
  });
  const q = options.q?.trim().toLowerCase() ?? '';
  const seen = new Set<string>();
  for (const issue of issues) {
    // `related: true` — у каждой задачи массив меток (issueOf), пустой тоже.
    for (const label of issue.labels!) {
      if (!q || label.toLowerCase().includes(q)) seen.add(label);
    }
  }
  return { items: [...seen].sort((a, b) => a.localeCompare(b)), truncated: true };
}
