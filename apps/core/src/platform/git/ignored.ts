import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { Fact } from '@agentdeck/contracts/core/facts';
import { gitBaseArgs } from '../encoding.ts';
import { currentOs } from '../os-kind.ts';
import { longForm } from '../paths.ts';
import { runTool } from '../run-tool.ts';
import { gitEnv } from './run.ts';

/**
 * Чтения для свежести записей проверки (ts-l-03 D7 b). Процесс git ждётся асинхронно (F-61):
 * синхронный `spawnSync` с потолком 10 с держал цикл ядра на каждом чтении ключа.
 */

const CHECK_IGNORE_TIMEOUT_MS = 10_000;

/**
 * Какие из путей `paths` (от корня `repo`, через `/`) git не берёт в дерево: `.gitignore`,
 * `info/exclude`, `core.excludesFile`. Путь может и не существовать; отслеживаемый файл не
 * назван никогда (`check-ignore` без `--no-index`).
 */
export async function checkIgnored(
  repo: string,
  paths: readonly string[],
): Promise<Fact<string[]>> {
  if (paths.length === 0) return { value: [] };
  const os = currentOs();
  const run = await runTool(
    'git',
    [...gitBaseArgs(os), '-C', longForm(repo, os), 'check-ignore', '-z', '--stdin'],
    {
      input: `${paths.join('\0')}\0`,
      env: gitEnv(),
      timeoutMs: CHECK_IGNORE_TIMEOUT_MS,
      // Потолок буфера по умолчанию (1 МиБ) на длинных путях давал `ENOBUFS` и `unknown`: все
      // названные пути считались спрятанными.
      maxBuffer: 64 * 1024 * 1024,
      acceptNonZero: true,
    },
  );
  if (!run.ok) return { unknown: `git check-ignore: ${run.reason}` };
  // 0 — что-то спрятано, 1 — ничего; иное — сбой, а не ответ.
  if (run.code !== 0 && run.code !== 1)
    return { unknown: `git check-ignore: exit ${String(run.code)}: ${run.stderr.trim()}` };
  return { value: run.stdout.split('\0').filter((p) => p !== '') };
}

/**
 * Последняя смена, видная по пути `rel` внутри `repo` (мс): время правки файла, а файла нет —
 * ближайшего существующего каталога над ним, но не выше первого сегмента (удаление записи меняет
 * время каталога). Нет ни одного существующего сегмента ниже корня — `undefined`: имя не файл этой
 * копии (слово из названия теста под `*.local`, корневой `dist/`, которого не собирали). Время
 * самого корня здесь не берётся: оно движется от любой правки его записей и поднимало границу
 * свежести выше всех записей ключа (rr-l-01: полный перепрогон на 16 минут). Путь есть, но не
 * читается — `null`. Корень берёт только тот, кто знает, что имя при красном лежало и пропало
 * (`freshRecords` по `CheckRecord.namedPresent`): `'.'` — сам корень копии.
 */
export function modifiedAtSync(repo: string, rel: string): number | null | undefined {
  const parts = rel.split('/').filter((p) => p !== '');
  for (let n = parts.length; n >= 1; n -= 1) {
    try {
      const stats = statSync(join(repo, ...parts.slice(0, n)), { throwIfNoEntry: false });
      if (stats) return stats.mtimeMs;
    } catch (error) {
      // `ENOENT` `throwIfNoEntry` уже сводит к `undefined`; `ENOTDIR` (над «каталогом» лежит файл) —
      // тоже отсутствие: смотрим каталог выше. Прочее — путь есть, но не читается (`EACCES`,
      // `EPERM`, `ELOOP`): время каталога над ним было бы раньше правки файла, и запись до правки
      // пережила бы её. Граница бесконечна (04 §свежесть).
      if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') continue;
      return null;
    }
  }
  return undefined;
}
