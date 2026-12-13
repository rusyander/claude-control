import { readJournalLines } from '../../journal/read-lines.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { ensureDir } from '../../platform/safe-io/files.ts';
import { SCRATCH_PREFIX, scratchDirOf } from '../../platform/scratch.ts';
import { basename } from 'node:path';

/**
 * Каталог ядра на время задачи (каталог вопроса, каталог задачи на рабочем томе): создан и записан
 * ресурсом `tmpdir` с выпуском `task-end` один раз — перезапуск ядра второй строки не пишет, а
 * снятый снаружи каталог создаётся заново. Снимает его уборка конца задачи (`cleanup.ts`,
 * `releaseCwdSettled`) с чтением назад — без отдельного крючка конца задачи.
 */
export function journalTmpdirOnce(task: LiveTask, dir: string, unitId?: string): void {
  ensureDir(dir);
  const seen = readJournalLines(task.dir, task.taskId).lines.some(
    (l) =>
      l.kind === 'resource.created' &&
      (l.data as { kind?: string }).kind === 'tmpdir' &&
      (l.data as { ref?: string }).ref === dir,
  );
  if (seen) return;
  task.append({
    kind: 'resource.created',
    actor: 'core',
    ...(unitId ? { unitId } : {}),
    data: { rid: newId(), kind: 'tmpdir', owner: 'core', release: 'task-end', ref: dir },
  });
}

/**
 * Каталог вопроса задачи: записанный ресурсом (база закреплена первой записью — смена настройки
 * тома посреди задачи его не двигает), иначе — под базой `base` (том) или временным каталогом ОС.
 */
export function askScratchOf(task: LiveTask, base?: string): string {
  const name = `${SCRATCH_PREFIX}${task.taskId}`;
  return journaledTmpdir(task, (ref) => basename(ref) === name) ?? scratchDirOf(task.taskId, base);
}

/** Каталог `tmpdir` задачи, записанный ресурсом, по предикату пути (последний живой). */
export function journaledTmpdir(
  task: LiveTask,
  match: (ref: string) => boolean,
): string | undefined {
  let found: string | undefined;
  for (const l of readJournalLines(task.dir, task.taskId).lines) {
    if (l.kind !== 'resource.created') continue;
    const data = l.data as { kind?: string; ref?: string };
    if (data.kind === 'tmpdir' && typeof data.ref === 'string' && match(data.ref)) found = data.ref;
  }
  return found;
}
