import type { FastifyInstance, FastifyReply } from 'fastify';
import type { ZodType } from 'zod';
import {
  forgetCatalog,
  gitlabCatalog,
  jiraCatalog,
  type CatalogQuery,
  type GitlabCatalog,
  type JiraCatalog,
} from '../../domains/integrations/catalog/catalog.ts';
import { checkConnection } from '../../domains/integrations/connections/check-connection.ts';
import {
  describeConnections,
  isConnectionKind,
  removeConnection,
  saveConnection,
  type ConnectionFields,
} from '../../domains/integrations/connections/connections.ts';
import { parseBody } from '../../lib/request-body.ts';
import { attachTextCodes } from '../../lib/server-texts/server-texts.ts';
import {
  connectionIdSchema,
  connectionSettingsSchemas,
} from '../../providers/settings-validation/settings-validation.ts';
import { appDataOf, fail, guard, type IntegrationsDeps } from './shared.ts';

/**
 * Несколько подключений одной системы (P207) и их каталоги (P212).
 *
 * Как у карточек (`connector-routes.ts`), ГЛАВНОЕ СВОЙСТВО — ни один ответ не несёт ключа: список
 * отдаёт `hasToken` + маску, каталоги — пункты и код отказа, без тела ответа чужой системы. Ключ
 * приходит отдельным полем и только когда его тронули.
 *
 * Telegram и вебхук здесь не правятся (одиночные системы), поэтому ворот доставки
 * (`deliveryGate`) у этих маршрутов нет: путь пускает только jira / confluence / gitlab / github.
 */

const JIRA_CATALOGS: ReadonlySet<string> = new Set(['projects', 'boards', 'labels']);
const GITLAB_CATALOGS: ReadonlySet<string> = new Set(['projects', 'labels']);

function noSuchConnection(reply: FastifyReply, kind: string, connId: string): FastifyReply {
  return reply.code(404).send({
    code: 'integration_not_found',
    message: `Подключения «${kind}/${connId}» не существует.`,
    messageCode: 'integration-not-found',
    params: { id: `${kind}/${connId}` },
  });
}

function queryOf(raw: unknown): CatalogQuery {
  const query = (raw ?? {}) as { q?: unknown; projects?: unknown };
  const q = typeof query.q === 'string' ? query.q.slice(0, 200) : undefined;
  const list = typeof query.projects === 'string' ? query.projects.split(',') : [];
  const projects = list
    .map((p) => p.trim())
    .filter(Boolean)
    .slice(0, 100);
  return { ...(q ? { q } : {}), ...(projects.length ? { projects } : {}) };
}

export function registerIntegrationConnectionRoutes(
  app: FastifyInstance,
  deps: IntegrationsDeps,
): void {
  const store = (): typeof deps.ctx.store => deps.ctx.store;

  app.get<{ Querystring: { kind?: string } }>('/api/integrations/connections', (request, reply) => {
    const kind = request.query.kind;
    if (kind !== undefined && !isConnectionKind(kind)) return noSuchConnection(reply, kind, '*');
    return describeConnections(store(), appDataOf(deps), kind);
  });

  /**
   * Сохранить подключение: основное (`:connId` = вид) — его поля, `extra` нетронут; иное — запись
   * `extra` с этим id (новая — не больше 10). Токен необязателен, пустая строка стирает.
   */
  app.put<{ Params: { kind: string; connId: string }; Body: unknown }>(
    '/api/integrations/connections/:kind/:connId',
    (request, reply) => {
      const { kind, connId } = request.params;
      if (!isConnectionKind(kind) || !connectionIdSchema.safeParse(connId).success)
        return noSuchConnection(reply, kind, connId);
      const body = request.body as { settings?: unknown; token?: unknown } | undefined;
      const schema: ZodType<unknown> = connectionSettingsSchemas[kind];
      const fields = parseBody(schema, body?.settings, reply);
      if (fields === undefined) return reply;
      try {
        const token = typeof body?.token === 'string' ? body.token.trim() : undefined;
        const saved = saveConnection(
          store(),
          appDataOf(deps),
          kind,
          connId,
          fields as ConnectionFields,
          token,
        );
        forgetCatalog(appDataOf(deps), kind, connId);
        return saved;
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  /** Удалить дополнительное: запись, ключ, итог проверки. Основное — 409 (только «забыть»). */
  app.delete<{ Params: { kind: string; connId: string } }>(
    '/api/integrations/connections/:kind/:connId',
    (request, reply) => {
      const { kind, connId } = request.params;
      if (!isConnectionKind(kind)) return noSuchConnection(reply, kind, connId);
      try {
        removeConnection(store(), appDataOf(deps), kind, connId);
        forgetCatalog(appDataOf(deps), kind, connId);
        return { ok: true };
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  /** Живая проверка подключения: неудача — состояние с причиной, не отказ маршрута. */
  app.post<{ Params: { kind: string; connId: string } }>(
    '/api/integrations/connections/:kind/:connId/check',
    async (request, reply) => {
      const { kind, connId } = request.params;
      if (!isConnectionKind(kind)) return noSuchConnection(reply, kind, connId);
      const checked = await checkConnection(store(), appDataOf(deps), kind, connId);
      if (!checked) return noSuchConnection(reply, kind, connId);
      forgetCatalog(appDataOf(deps), kind, connId);
      return attachTextCodes(checked);
    },
  );

  const catalogDeps = () => ({ store: store(), appDataDir: appDataOf(deps) });

  app.get<{ Params: { connId: string; catalog: string }; Querystring: unknown }>(
    '/api/integrations/jira/:connId/catalog/:catalog',
    (request, reply) => {
      const { connId, catalog } = request.params;
      if (!JIRA_CATALOGS.has(catalog))
        return noSuchConnection(reply, 'jira', `${connId}/${catalog}`);
      return guard(reply, () =>
        jiraCatalog(catalogDeps(), connId, catalog as JiraCatalog, queryOf(request.query)),
      );
    },
  );

  app.get<{ Params: { connId: string; catalog: string }; Querystring: unknown }>(
    '/api/integrations/gitlab/:connId/catalog/:catalog',
    (request, reply) => {
      const { connId, catalog } = request.params;
      if (!GITLAB_CATALOGS.has(catalog))
        return noSuchConnection(reply, 'gitlab', `${connId}/${catalog}`);
      return guard(reply, () =>
        gitlabCatalog(catalogDeps(), connId, catalog as GitlabCatalog, queryOf(request.query)),
      );
    },
  );
}
