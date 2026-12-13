import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { psQuote } from '../hidden-launch.ts';

const cached = new Map<string, string>();

/**
 * Корень, под которым новый каталог получает короткое имя 8.3. Temp прогона может лежать на томе
 * без 8.3 (Dev Drive на ReFS: имён 8.3 там нет вовсе), и проверка короткого написания краснела от
 * тома, а не от кода. Кандидаты по порядку: `first` (по умолчанию temp процесса; живой стенд
 * передаёт свою чистую базу), затем общий `%ProgramData%\agentdeck-live\short-names` (там же живут
 * живые стенды, над ним нет инструкций человека; создать каталог может любой пользователь). У
 * кандидата создаётся проба с пробелом и нелатиницей, и берётся первый, где у САМОЙ пробы есть имя
 * `~N` (родитель вида `RUSYAN~1` не в счёт — он мог получить имя до того, как 8.3 выключили). Ни у
 * одного нет — исключение: без 8.3 проверять нечего, это провал, а не тихий пропуск. Ответ
 * кэшируется на процесс; каталоги тест создаёт под корнем сам и сам сносит.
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

/** Короткое написание свежего каталога с пробелом и нелатиницей под `root`; ошибка — пустая строка. */
function probe(root: string): string {
  let holder: string;
  try {
    mkdirSync(root, { recursive: true });
    holder = mkdtempSync(join(root, 'short-probe-'));
  } catch (error) {
    return `unwritable: ${(error as Error).message}`;
  }
  try {
    const dir = join(holder, 'проба 汉字 ü');
    mkdirSync(dir);
    return execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `(New-Object -ComObject Scripting.FileSystemObject).GetFolder(${psQuote(dir)}).ShortPath`,
      ],
      { encoding: 'utf8' },
    ).trim();
  } finally {
    rmSync(holder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
