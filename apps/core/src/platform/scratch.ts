import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureDir } from './safe-io/files.ts';

/**
 * Рабочий каталог лёгкой сессии «ask» (этап 10, F2): временный каталог ОС, не дом ядра — дом ядра
 * для сессии защищённый корень платформы, и CLI в нём не пустили бы ни читать, ни писать. Имя —
 * по задаче: тот же каталог находит и старт сессии, и снятие на конце задачи (`releaseTmp`).
 * С рабочим томом база — `<корень тома>/agentdeck/tmp` вместо временного каталога ОС; какая база
 * досталась задаче, закрепляет строка ресурса `tmpdir` (`work-volume/task-temp.ts`).
 */
export const SCRATCH_PREFIX = 'agentdeck-ask-';

export function scratchDirOf(taskId: string, base: string = tmpdir()): string {
  return join(base, `${SCRATCH_PREFIX}${taskId}`);
}

export function makeScratchDir(taskId: string, base?: string): string {
  const dir = scratchDirOf(taskId, base);
  ensureDir(dir);
  return dir;
}
