import type { ConnectionRef } from '@agentdeck/contracts/integration-connections';
import type { AppStore } from '../../../lib/app-store/app-store.ts';
import { toAccess, toConfluenceAccess, type AtlassianAccess } from './client.ts';
import { requireConnection } from '../connections/connections.ts';

/**
 * Доступ к Jira и к Confluence из настроек и сохранённых ключей — у каждой
 * системы свои (владелец 10.10.2026): отключённая Confluence не мешает Jira, и
 * наоборот, а на своей установке ключ одной другой отклоняется с 401.
 *
 * Подключение (P207) выбирается общим порядком `contracts/integration-connections`: явное
 * (`?connection=`), хост читаемого адреса, закрепление проекта, первое подключённое. Адрес и ключ
 * берутся у ОДНОГО выбранного подключения — ключ не уходит на чужой хост (P208). Без ссылки —
 * основное, как до появления дополнительных.
 *
 * Здесь, в домене, а не у маршрутов: тикеты разделения заводит домен чата, и
 * дотягиваться ему до слоя маршрутов нельзя (`pnpm depcruise`).
 */
export function jiraAccessFrom(
  store: AppStore,
  appDataDir: string,
  ref: ConnectionRef = {},
): AtlassianAccess {
  const { connection, token } = requireConnection(store, appDataDir, 'jira', ref);
  return toAccess(connection, token);
}

export function confluenceAccessFrom(
  store: AppStore,
  appDataDir: string,
  ref: ConnectionRef = {},
): AtlassianAccess {
  const { connection, token } = requireConnection(store, appDataDir, 'confluence', ref);
  return toConfluenceAccess(connection, token);
}
