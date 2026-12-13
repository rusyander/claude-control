import { spawn } from 'node:child_process';
import { pidAlive } from '../kept-launch.ts';

/**
 * Номер процесса, который уже вышел и никем не занят. Windows может сразу отдать освободившийся
 * номер другому процессу — тогда тест, полагающийся на «мёртвый номер», краснел бы без дефекта;
 * поэтому номер берётся только после проверки, что он свободен, иначе запускается следующий.
 */
export async function exitedPid(): Promise<number> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    await new Promise((resolve) => child.once('exit', resolve));
    if (child.pid !== undefined && !pidAlive(child.pid)) return child.pid;
  }
  throw new Error('пять вышедших процессов подряд оставили номер занятым');
}
