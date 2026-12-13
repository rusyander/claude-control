import type { FastifyInstance } from 'fastify';
import type { CoreWorkVolumeReply } from '@agentdeck/contracts/work-volume';
import { apiError } from './errors.ts';
import type { RouteContext } from './route-context.types.ts';

/**
 * `GET /v1/work-volume` — рабочий том глазами ядра: раздел настройки, замер тома и вердикт той же
 * меркой, которой ядро решает, куда класть копию задачи и временные каталоги сессий. Суд — как у
 * чтения `/v1/config` (токен ядра или Bearer панели); пишет раздел только `POST /v1/config` со
 * строгим судом `set-config`. Порта нет — 501.
 */

export interface WorkVolumePort {
  status(): Promise<CoreWorkVolumeReply>;
}

export function registerWorkVolume(
  app: FastifyInstance,
  ctx: RouteContext,
  port: () => WorkVolumePort | undefined,
): void {
  app.get('/v1/work-volume', async (request, reply) => {
    if (!ctx.requireRead(request, reply)) return reply;
    const volume = port();
    if (!volume) {
      return reply.code(501).send(apiError('not-implemented', 'Рабочий том ещё не подключён'));
    }
    return volume.status();
  });
}
