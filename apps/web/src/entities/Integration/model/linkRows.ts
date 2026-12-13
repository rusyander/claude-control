import type { IntegrationLink, AtlassianSiteSettings } from '@agentdeck/contracts';
import { confluencePageUrl } from './confluencePageUrl';
import { jiraIssueUrl } from './links';

/** Что показывать строкой: подпись объекта и адрес, если его удалось собрать. */
export interface LinkRow {
  kind: 'jiraIssue' | 'jiraProject' | 'confluencePage' | 'forgeRepo' | 'note';
  text: string;
  url: string;
}

/**
 * Привязка, разложенная в строки для показа. Порядок — от того, что человек
 * ищет чаще: задача, требования, куда заводить дефекты, свой репозиторий.
 */
/** Адреса, по которым строки собирают ссылки: у Jira и Confluence свои. */
export interface LinkSites {
  jira: AtlassianSiteSettings;
  confluence: AtlassianSiteSettings;
}

/**
 * Сайт закреплённого подключения (P207): ключ PRJ-1 со второго сайта Jira, собранный адресом
 * основного, вёл бы на чужую задачу. Закреплённого нет среди подключений — ссылки нет вовсе:
 * пустая ссылка честнее ссылки не туда.
 */
function pinnedSite(
  site: AtlassianSiteSettings,
  pin: string | undefined,
  kind: 'jira' | 'confluence',
): AtlassianSiteSettings {
  if (!pin || pin === kind) return site;
  const extra = site.extra?.find((row) => row.id === pin);
  return extra
    ? { ...site, baseUrl: extra.baseUrl, email: extra.email, deployment: extra.deployment }
    : { ...site, baseUrl: '' };
}

export function linkRows(link: IntegrationLink | undefined, sites: LinkSites): LinkRow[] {
  if (!link) return [];
  const rows: LinkRow[] = [];
  const jira = pinnedSite(sites.jira, link.jiraConnection, 'jira');
  const confluence = pinnedSite(sites.confluence, link.confluenceConnection, 'confluence');

  if (link.jiraIssueKey) {
    const title = link.jiraIssueTitle ? ` · ${link.jiraIssueTitle}` : '';
    rows.push({
      kind: 'jiraIssue',
      text: `${link.jiraIssueKey}${title}`,
      url: jiraIssueUrl(jira.baseUrl, link.jiraIssueKey),
    });
  }
  if (link.confluencePageId) {
    rows.push({
      kind: 'confluencePage',
      text: link.confluencePageTitle || link.confluencePageId,
      url: confluencePageUrl(confluence, link.confluencePageId),
    });
  }
  if (link.jiraProjectKey) {
    rows.push({ kind: 'jiraProject', text: link.jiraProjectKey, url: '' });
  }
  if (link.forgeRepo) rows.push({ kind: 'forgeRepo', text: link.forgeRepo, url: '' });
  if (link.note) rows.push({ kind: 'note', text: link.note, url: '' });

  return rows;
}
