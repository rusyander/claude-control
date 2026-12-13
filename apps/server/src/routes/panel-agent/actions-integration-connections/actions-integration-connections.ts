import { z } from 'zod';
import type { IntegrationConnection } from '@agentdeck/contracts';
import { CONNECTION_KINDS } from '@agentdeck/contracts/integration-connections';
import {
  definePanelAction,
  fingerprintOf,
  type AnyPanelAction,
  type InjectRoute,
} from '../registry.ts';
import { card, encode, readRoute } from '../action-kit/action-kit.ts';
import { dataField, textField } from '../texts/texts.ts';
import { maskResult } from '../result-net/result-net.ts';

/**
 * Подключения интеграций (P207): второй сайт Jira, Confluence, GitLab, GitHub. Агент панели видит
 * их список, читает каталоги (проекты, доски, метки) выбранного подключения, проверяет связь и
 * удаляет дополнительное — с подтверждением человека. Завести или поменять подключение — нет:
 * тело несёт ключ, это дело человека (`human:secret` в реестре возможностей).
 *
 * Маска ключа модели не отдаётся ни в одном ответе: только признак «ключ сохранён».
 */

const CONNECTIONS_URL = '/api/integrations/connections';

const kindSchema = z.enum(CONNECTION_KINDS).describe('jira, confluence, gitlab or github');
const connIdSchema = z
  .string()
  .trim()
  .regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
  .describe('Connection id from list_integration_connections (the primary one = the kind)');

/** Необязательный `connection` чтений Jira и Confluence: какой сайт читать при двух. */
export const connectionArg = connIdSchema
  .optional()
  .describe(
    'Connection id when there are two sites (list_integration_connections, or the pin in ' +
      'list_integration_links); omit — the first connected one.',
  );

/** Добавить `connection` к адресу чтения, если назван. */
export function withConnection(url: string, connection: string | undefined): string {
  if (!connection) return url;
  return `${url}${url.includes('?') ? '&' : '?'}connection=${encode(connection)}`;
}

/** Строка подключения для модели: без маски ключа. */
const row = (connection: IntegrationConnection) => {
  const { maskedToken: _mask, ...rest } = connection;
  return rest;
};

const readConnections = (inject: InjectRoute, kind?: string) =>
  readRoute<IntegrationConnection[]>(
    inject,
    kind ? `${CONNECTIONS_URL}?kind=${encode(kind)}` : CONNECTIONS_URL,
  );

async function connectionOf(
  inject: InjectRoute,
  kind: string,
  id: string,
): Promise<IntegrationConnection> {
  const found = (await readConnections(inject, kind)).find((c) => c.id === id);
  if (!found) {
    throw new Error(
      `There is no ${kind} connection «${id}». Call list_integration_connections for the ids.`,
    );
  }
  return found;
}

const title = (connection: IntegrationConnection) =>
  `${connection.kind} «${connection.label || connection.host || connection.id}»`;

const listConnections = definePanelAction({
  name: 'list_integration_connections',
  section: 'integrations',
  risk: 'read',
  description:
    'Connections (sites) of Jira, Confluence, GitLab and GitHub: id, label, host, primary, ' +
    'enabled, token saved, check state, inbox sources on it. Pass the id as `connection` to the ' +
    'Jira/Confluence reads when there are two sites. Read-only; no token or mask is returned.',
  input: z.object({ kind: kindSchema.optional() }),
  route: (input) => ({
    method: 'GET',
    url: input.kind ? `${CONNECTIONS_URL}?kind=${encode(input.kind)}` : CONNECTIONS_URL,
  }),
  shape: (_input, body) => ({ connections: (body as IntegrationConnection[]).map(row) }),
  summary: 'journal-list-integration-connections',
});

const CATALOGS = {
  jira: ['projects', 'boards', 'labels'],
  gitlab: ['projects', 'labels'],
} as const;

const integrationCatalog = definePanelAction({
  name: 'integration_catalog',
  section: 'integrations',
  risk: 'read',
  description:
    'Catalog of one connection: Jira projects, boards or labels; GitLab projects or labels. ' +
    'Optional q filters by text, projects narrows labels/boards to those project keys. Reply: ' +
    'items, truncated, problem (unauthorized, forbidden, unreachable…). Read-only.',
  input: z
    .object({
      kind: z.enum(['jira', 'gitlab']),
      connection: connIdSchema,
      catalog: z.enum(['projects', 'boards', 'labels']),
      q: z.string().trim().min(1).max(200).optional(),
      projects: z.array(z.string().trim().min(1).max(100)).max(100).optional(),
    })
    .refine((input) => (CATALOGS[input.kind] as readonly string[]).includes(input.catalog), {
      message: 'GitLab has projects and labels only',
    }),
  route: (input) => {
    const query = new URLSearchParams();
    if (input.q) query.set('q', input.q);
    if (input.projects?.length) query.set('projects', input.projects.join(','));
    const tail = query.size ? `?${query.toString()}` : '';
    const id = encode(input.connection);
    // Адрес каждого вида — буквально: реестр возможностей сверяет действие с маршрутом по тексту.
    return input.kind === 'jira'
      ? { method: 'GET', url: `/api/integrations/jira/${id}/catalog/${input.catalog}${tail}` }
      : { method: 'GET', url: `/api/integrations/gitlab/${id}/catalog/${input.catalog}${tail}` };
  },
  shape: (_input, body) => maskResult(body),
  summary: 'journal-integration-catalog',
});

const connectionPage = (kind: string) => ({ route: '/settings', focus: `integration:${kind}` });

const checkConnection = definePanelAction({
  name: 'check_integration_connection',
  section: 'integrations',
  risk: 'change',
  title: 'journal-check-integration-connection',
  description:
    'Live check of one connection with its saved token; the result is saved on the connection ' +
    'row in Settings. Needs confirmation.',
  input: z.object({ kind: kindSchema, connection: connIdSchema }),
  route: (input) => ({
    method: 'POST',
    url: `${CONNECTIONS_URL}/${input.kind}/${encode(input.connection)}/check`,
  }),
  fingerprint: async (input, inject) =>
    fingerprintOf(row(await connectionOf(inject, input.kind, input.connection))),
  preview: async (input, inject) => {
    const connection = await connectionOf(inject, input.kind, input.connection);
    if (!connection.host) {
      throw new Error(
        `Connection ${title(connection)} has no address yet — nothing to check. The human fills it in Settings.`,
      );
    }
    return {
      ...card('summary-check-integration-connection', { connection: title(connection) }),
      fields: [
        dataField('label-address', connection.host),
        textField('label-what-happens', 'value-happens-integration-check'),
      ],
    };
  },
  shape: (_input, body) => row(body as IntegrationConnection),
  page: (input) => connectionPage(input.kind),
});

const removeConnection = definePanelAction({
  name: 'remove_integration_connection',
  section: 'integrations',
  risk: 'danger',
  title: 'journal-remove-integration-connection',
  description:
    'Remove an EXTRA connection: its entry, saved key and check result. Inbox sources on it stop ' +
    'reading. The primary connection is not removed (forget_integration). Needs confirmation.',
  input: z.object({ kind: kindSchema, connection: connIdSchema }),
  route: (input) => ({
    method: 'DELETE',
    url: `${CONNECTIONS_URL}/${input.kind}/${encode(input.connection)}`,
  }),
  fingerprint: async (input, inject) =>
    fingerprintOf(row(await connectionOf(inject, input.kind, input.connection))),
  preview: async (input, inject) => {
    const connection = await connectionOf(inject, input.kind, input.connection);
    if (connection.primary) {
      throw new Error(
        `${title(connection)} is the primary connection — it is not removed. Use forget_integration to clear it.`,
      );
    }
    return {
      ...card('summary-remove-integration-connection', { connection: title(connection) }),
      fields: [dataField('label-address', connection.host)],
    };
  },
  shape: () => ({ removed: true }),
  page: (input) => connectionPage(input.kind),
});

export const INTEGRATION_CONNECTION_ACTIONS: readonly AnyPanelAction[] = [
  listConnections,
  integrationCatalog,
  checkConnection,
  removeConnection,
];
