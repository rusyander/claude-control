import type { AtlassianSiteSettings, IntegrationLink } from '@agentdeck/contracts';
import {
  connectionById,
  connectionsOf,
  type Connection,
} from '@agentdeck/contracts/integration-connections';

/** Jira и Confluence — две интеграции, у каждой свой адрес (владелец 10.10.2026). */
export interface AtlassianSites {
  jira: AtlassianSiteSettings;
  confluence: AtlassianSiteSettings;
}

const NO_SITE: AtlassianSiteSettings = { enabled: false, baseUrl: '', email: '', deployment: '' };

const siteOf = (connection: Connection | undefined): AtlassianSiteSettings =>
  connection
    ? {
        enabled: connection.enabled,
        baseUrl: connection.baseUrl,
        email: connection.email,
        deployment: connection.deployment,
      }
    : NO_SITE;

/**
 * Сайт одного вида для привязки. Привязка закреплена на подключении — его адрес; закреплённого
 * больше нет — пустой адрес, а не соседний сайт (ссылка на чужую установку хуже, чем никакой).
 * Не закреплена — основное подключение, как было до второго сайта. Список и порядок подключений —
 * общий разбор контрактов, тот же, что у сервера и панели.
 */
function pinnedSite(
  integrations: unknown,
  kind: 'jira' | 'confluence',
  pin: string | undefined,
): AtlassianSiteSettings {
  if (pin) return siteOf(connectionById(integrations, kind, pin));
  return siteOf(connectionsOf(integrations, kind)[0]);
}

/** Адреса Jira и Confluence, по которым открываются задача и страница этой привязки. */
export function linkSites(
  integrations: unknown,
  link: Pick<IntegrationLink, 'jiraConnection' | 'confluenceConnection'> | undefined,
): AtlassianSites {
  return {
    jira: pinnedSite(integrations, 'jira', link?.jiraConnection),
    confluence: pinnedSite(integrations, 'confluence', link?.confluenceConnection),
  };
}
