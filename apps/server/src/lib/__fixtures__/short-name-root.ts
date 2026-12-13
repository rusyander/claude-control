import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

const cached = new Map<string, string>();

/**
 * Короткое написание 8.3 каталога через `cmd` (`%~sI`); имени нет — исходная строка. Только
 * латиница: вывод `cmd` идёт в кодовой странице консоли, и нелатинский путь вернулся бы искажённым.
 */
export function shortPathOf(dir: string): string {
  return spawnSync('cmd.exe', ['/d', '/s', '/c', `for %I in ("${dir}") do @echo %~sI`], {
    encoding: 'utf8',
    windowsVerbatimArguments: true,
  }).stdout.trim();
}

/**
 * Корень, под которым новый каталог получает короткое имя 8.3. Temp прогона может лежать на томе
 * без 8.3 (Dev Drive на ReFS: имён 8.3 там нет вовсе), и тест короткого написания пропускался
 * молча — от тома, а не от кода. Кандидаты по порядку: `first` (по умолчанию temp процесса), затем
 * общий `%ProgramData%\agentdeck-live\short-names` (тот же, что берут тесты ядра; создать каталог
 * может любой пользователь). У кандидата создаётся проба с пробелом, и берётся первый, где у САМОЙ
 * пробы есть имя `~N` (родитель вида `RUSYAN~1` не в счёт — он мог получить имя до того, как 8.3
 * выключили). Ни у одного нет — исключение: без 8.3 проверять нечего, это провал, а не пропуск.
 * Ответ кэшируется на процесс; каталоги тест создаёт под корнем сам и сам сносит.
 */
export function shortNameRoot(first: string = tmpdir()): string {
  const known = cached.get(first);
  if (known !== undefined) return known;
  if (process.platform !== 'win32') throw new Error('8.3 short names exist only on Windows');
  const candidates = [
    first,
    join(process.env.ProgramData ?? 'C:\\ProgramData', 'agentdeck-live', 'short-names'),
  ];
  const answers: string[] = [];
  for (const root of candidates) {
    const short = probe(root);
    answers.push(`${root} → ${short}`);
    if (/~\d/.test(basename(short))) {
      cached.set(first, root);
      return root;
    }
  }
  throw new Error(`no 8.3 short name under any candidate root: ${answers.join('; ')}`);
}

/** Короткое написание свежего каталога с пробелом под `root`; не создать — причина строкой. */
function probe(root: string): string {
  let holder: string;
  try {
    mkdirSync(root, { recursive: true });
    holder = mkdtempSync(join(root, 'short-probe-'));
  } catch (error) {
    return `unwritable: ${(error as Error).message}`;
  }
  try {
    const dir = join(holder, 'probe with a long name');
    mkdirSync(dir);
    return shortPathOf(dir);
  } finally {
    rmSync(holder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
