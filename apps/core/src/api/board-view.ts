import type { FastifyInstance } from 'fastify';
import type { BoardPort } from '../conductor/board/board.types.ts';
import { withRelatedHints } from '../conductor/inbox/related.ts';
import { apiError } from './errors.ts';
import type { RouteContext } from './route-context.types.ts';

/**
 * `GET /v1/board` (этап 12, P152, P159): карточки, записи и пределы доски. Читают ядро и панель;
 * колонку собирает только ядро — по фактам журнала. Хранилище не прочиталось — 500 с причиной, а
 * не пустая доска; проводки нет — 501. `?view=cards` — то же без `entries` (вид доски панели).
 */

export function registerBoardView(
  app: FastifyInstance,
  ctx: RouteContext,
  port: () => BoardPort | undefined,
): void {
  app.get('/v1/board', async (request, reply) => {
    if (!ctx.requireRead(request, reply)) return reply;
    const board = port();
    if (!board) {
      return reply
        .code(501)
        .send(apiError('not-wired', 'Доска не подключена: проводка доски не собрана в этом ядре'));
    }
    try {
      // Подсказки «связано с …» (D26, P186) — чистая функция записей снимка, считается на чтении.
      const full = withRelatedHints(await board.read());
      // `?view=cards` — вид доски панели (план board-ux §3.9 a): записи с телами снимков тикетов
      // (запрос до 64 КБ на каждую) панель не читает, а под 900 «Входящими» они — мегабайты на
      // каждой перечитке. Подсказки уже посчитаны по записям, карточки их несут.
      if ((request.query as { view?: unknown } | undefined)?.view === 'cards') {
        const { entries: _entries, ...cards } = full;
        return reply.code(200).send(cards);
      }
      return reply.code(200).send(full);
    } catch (error) {
      return reply
        .code(500)
        .send(apiError('board-unreadable', 'Доска не прочиталась', { reason: String(error) }));
    }
  });
}
