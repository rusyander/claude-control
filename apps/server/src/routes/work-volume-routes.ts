import type { FastifyInstance } from 'fastify';
import type { CoreWorkVolumeReply } from '@agentdeck/contracts/work-volume';
import { workVolumeStatus } from '../domains/work-volume/work-volume.ts';

/**
 * `GET /api/work-volume` — сводка рабочего тома для карточки «Настройки → Общие»: вердикт ядра
 * (оно решает, куда идут копии задач и временные каталоги сессий) и предложенный корень; не
 * Windows — `not-needed`. Только чтение: раздел `workVolume` пишет человек через `POST /api/core/config` со
 * строгим судом ядра — сервер строгую настройку не пишет.
 */
export function registerWorkVolumeRoutes(
  app: FastifyInstance,
  read?: () => Promise<CoreWorkVolumeReply>,
  platform: string = process.platform,
): void {
  app.get('/api/work-volume', () => workVolumeStatus(read, platform));
}
