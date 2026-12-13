import type { IntegrationConnection, IntegrationLink } from '@agentdeck/contracts';

/** Поле закрепления привязки (P207) и системы, чьи подключения в нём выбираются. */
export type PinField = 'jiraConnection' | 'confluenceConnection' | 'forgeConnection';

export const PIN_KINDS: Record<PinField, readonly IntegrationConnection['kind'][]> = {
  jiraConnection: ['jira'],
  confluenceConnection: ['confluence'],
  forgeConnection: ['gitlab', 'github'],
};

export interface PinOption {
  value: string;
  label: string;
}

/**
 * Варианты выбора «Подключение» одного поля. Пусто — выбора нет вовсе: при одном подключении
 * закреплять нечего, и лишний выбор только спрашивал бы очевидное. Закреплённое и удалённое
 * остаётся вариантом с пометкой — иначе выбор молча показал бы «по ссылке», а сервер отказывал бы.
 */
export function pinOptions(
  connections: readonly IntegrationConnection[],
  field: PinField,
  pinned: string | undefined,
  missingLabel: (id: string) => string,
): PinOption[] {
  const own = connections.filter((c) => PIN_KINDS[field].includes(c.kind));
  const known = own.some((c) => c.id === pinned);
  if (own.length < 2 && (!pinned || known)) return [];
  const many = PIN_KINDS[field].length > 1;
  return [
    ...own.map((c) => ({
      value: c.id,
      label: `${c.label || c.host}${many ? ` · ${c.kind === 'gitlab' ? 'GitLab' : 'GitHub'}` : ''}`,
    })),
    ...(pinned && !known ? [{ value: pinned, label: missingLabel(pinned) }] : []),
  ];
}

/**
 * Смена закрепления. Задача, проект и страница, выбранные на ДРУГОМ сайте, на новом ничего не
 * значат (ключ PRJ-1 там — чужая задача или пусто) — они снимаются вместе со сменой. Репозиторий
 * форджа — строка человека, её не трогаем.
 */
export function withPin(link: IntegrationLink, field: PinField, id: string): IntegrationLink {
  if ((link[field] ?? '') === id) return link;
  const next: IntegrationLink = { ...link, [field]: id || undefined };
  if (field === 'jiraConnection') {
    delete next.jiraIssueKey;
    delete next.jiraIssueTitle;
    delete next.jiraProjectKey;
  }
  if (field === 'confluenceConnection') {
    delete next.confluencePageId;
    delete next.confluencePageTitle;
  }
  if (!id) delete next[field];
  return next;
}
