import type { IntegrationConnection } from '@agentdeck/contracts';
import type { ConnectionKind } from '@agentdeck/contracts/integration-connections';
import type { AppStore } from '../../../lib/app-store/app-store.ts';
import { coded } from '../../../lib/server-text/server-text.ts';
import { serverText } from '../../../lib/server-texts/server-texts.ts';
import { detectConfluenceDeployment, detectDeployment, trimUrl } from '../atlassian/client.ts';
import { checkIntegration } from '../check.ts';
import { IntegrationError } from '../errors.ts';
import { toForgeIdentity, whoAmI } from '../forge.ts';
import { saveConnectionHealth } from '../health.ts';
import {
  connectionsFor,
  describeConnections,
  readConnectionToken,
  saveConnection,
} from './connections.ts';

/**
 * «Проверить связь» одного подключения (`POST /api/integrations/connections/:kind/:connId/check`).
 * Основное — прежняя проверка карточки (`checkIntegration`, итог под `int:<вид>`); дополнительное —
 * та же дешёвая проба «кто я» на ЕГО адресе ЕГО ключом, итог под `int:<вид>:<id>`, а найденный вид
 * установки Atlassian записывается в его же запись `extra`. Ничего не бросает наружу: неудача —
 * состояние подключения с причиной.
 */
export async function checkConnection(
  store: AppStore,
  appDataDir: string,
  kind: ConnectionKind,
  id: string,
): Promise<IntegrationConnection | undefined> {
  if (id === kind) {
    await checkIntegration(store, appDataDir, kind);
    return describeConnections(store, appDataDir, kind).find((c) => c.id === id);
  }
  const connection = connectionsFor(store, kind).find((c) => c.id === id);
  if (!connection) return undefined;
  try {
    const token = readConnectionToken(appDataDir, connection);
    if (!token) {
      throw coded(
        new IntegrationError('integration_not_found', 'Токен не сохранён.'),
        'integration-token-not-saved',
      );
    }
    if (kind === 'jira' || kind === 'confluence') {
      const identity = { baseUrl: trimUrl(connection.baseUrl), email: connection.email, token };
      const probe =
        kind === 'jira'
          ? await detectDeployment(identity)
          : await detectConfluenceDeployment(identity);
      if (connection.deployment !== probe.deployment) {
        saveConnection(store, appDataDir, kind, id, {
          label: connection.label,
          enabled: connection.enabled,
          baseUrl: connection.baseUrl,
          email: connection.email,
          deployment: probe.deployment,
        });
      }
      saveConnectionHealth(store, kind, id, {
        state: 'ok',
        detail: serverText('integration-check-atlassian-ok', {
          account: probe.account,
          deployment: serverText(
            probe.deployment === 'cloud'
              ? 'integration-deployment-cloud'
              : 'integration-deployment-own',
          ),
        }),
        account: probe.account,
        deployment: probe.deployment,
      });
    } else {
      const account = await whoAmI(
        toForgeIdentity({ kind, enabled: true, baseUrl: connection.baseUrl, repo: '' }, token),
      );
      saveConnectionHealth(store, kind, id, {
        state: 'ok',
        detail: serverText('integration-check-logged-in', { account }),
        account,
      });
    }
  } catch (error) {
    saveConnectionHealth(store, kind, id, {
      state: 'error',
      detail: error instanceof Error ? error.message : String(error),
    });
  }
  return describeConnections(store, appDataDir, kind).find((c) => c.id === id);
}
