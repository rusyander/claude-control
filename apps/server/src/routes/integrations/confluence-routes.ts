import type { FastifyInstance } from 'fastify';
import {
  createPage,
  listSpaces,
  readPage,
  searchPages,
  textToStorage,
  updatePage,
} from '../../domains/integrations/atlassian/confluence.ts';
import {
  confluenceAccess,
  guard,
  limitOf,
  optionalString,
  requireString,
  type IntegrationsDeps,
} from './shared.ts';

/**
 * Confluence: пространства, поиск, чтение и запись страницы.
 *
 * Тело страницы ходит через панель ТЕКСТОМ в обе стороны: наружу его читает
 * человек в карточке и агент в задании, внутрь его пишет человек в поле формы.
 * Storage-формат (XHTML Confluence) собирается здесь — заставлять браузер
 * присылать разметку чужой системы значило бы вынести её правила наружу.
 *
 * Создание и обновление — действие человека кнопкой. Удаления нет вовсе.
 */
export function registerIntegrationConfluenceRoutes(
  app: FastifyInstance,
  deps: IntegrationsDeps,
): void {
  app.get('/api/integrations/confluence/spaces', (request, reply) =>
    guard(reply, () => listSpaces(confluenceAccess(deps, request))),
  );

  app.get<{ Querystring: { q?: string; limit?: string } }>(
    '/api/integrations/confluence/search',
    (request, reply) =>
      guard(reply, () =>
        searchPages(
          confluenceAccess(deps, request),
          requireString(
            request.query.q,
            'q',
            'нужен текст поиска',
            'request-search-text-required',
            { field: 'q' },
          ),
          limitOf(request.query.limit),
        ),
      ),
  );

  app.get<{ Params: { id: string } }>('/api/integrations/confluence/page/:id', (request, reply) =>
    guard(reply, () => readPage(confluenceAccess(deps, request), request.params.id)),
  );

  app.post<{ Body: unknown }>('/api/integrations/confluence/page', (request, reply) =>
    guard(reply, () => {
      const body = request.body as {
        spaceKey?: unknown;
        title?: unknown;
        body?: unknown;
        parentId?: unknown;
      } | null;
      return createPage(confluenceAccess(deps, request), {
        spaceKey: requireString(
          body?.spaceKey,
          'spaceKey',
          'не указано пространство',
          'request-space-missing',
          { field: 'spaceKey' },
        ),
        title: requireString(
          body?.title,
          'title',
          'не указан заголовок страницы',
          'request-page-title-missing',
          { field: 'title' },
        ),
        body: textToStorage(typeof body?.body === 'string' ? body.body : ''),
        parentId: optionalString(body?.parentId),
      });
    }),
  );

  /**
   * Обновление не спрашивает номер версии: его читает сам домен. Присланный из
   * браузера номер устарел бы ровно в тот момент, когда страницу успел поправить
   * кто-то ещё, — и правка была бы затёрта.
   */
  app.put<{ Params: { id: string }; Body: unknown }>(
    '/api/integrations/confluence/page/:id',
    (request, reply) =>
      guard(reply, () => {
        const body = request.body as { title?: unknown; body?: unknown } | null;
        return updatePage(confluenceAccess(deps, request), request.params.id, {
          title: optionalString(body?.title),
          body: textToStorage(
            requireString(
              body?.body,
              'body',
              'пустое тело страницы — так её не перезаписывают',
              'request-page-body-empty',
              { field: 'body' },
            ),
          ),
        });
      }),
  );
}
