import { join } from 'node:path';
import { quoteGitPath } from '../../lib/git-path/git-path.ts';
import { readCopyLinkTarget, readCopyText } from '../../platform/copy-fs.ts';
import { git } from '../../platform/git/run.ts';
import type { Fact } from '../../platform/os-kind.ts';
import { SKIPPED_MARK } from './tripwire.types.ts';

/**
 * Дифф правки единицы для растяжки: отслеживаемое против основы (`git diff <base>`, без
 * переименований — удалённый тест виден удалённым) и неотслеживаемые файлы копии как новые
 * (модель пишет файлы, коммитит ядро позже). Файл с байтом NUL читается с NUL как переводом строки
 * (секрет перед ним виден). Слишком большой или нечитаемый — в дифф идут заголовок и строка
 * `SKIPPED_MARK` с причиной: путь судится, а пропуск виден вызывающему, не теряется (F-81).
 */

const TIMEOUT_MS = 30_000;
const NEW_FILE_MAX_CHARS = 8_000_000;

/** Заголовок файла, как печатает его git: имя с TAB, переводом строки, кавычкой — в C-кавычках. */
const headerOf = (path: string): string =>
  `diff --git ${quoteGitPath(`a/${path}`)} ${quoteGitPath(`b/${path}`)}`;

/** Состояние файла в пропущенном диффе: удалённый тест-файл не должен читаться «изменённым» (F-365). */
export type SkippedKind = 'new' | 'modified' | 'deleted';

const KIND_LINE: Readonly<Record<SkippedKind, string[]>> = {
  new: ['new file mode 100644'],
  modified: [],
  deleted: ['deleted file mode 100644'],
};

export function skippedFileDiff(path: string, why: string, kind: SkippedKind = 'new'): string {
  return [headerOf(path), ...KIND_LINE[kind], `${SKIPPED_MARK}${why}`, ''].join('\n');
}

/** `--name-status -z`: `M\0path\0D\0path\0…` (без переименований) — состояние и имя каждого файла. */
function namesWithKind(stdout: string): { path: string; kind: SkippedKind }[] {
  const parts = stdout.split('\0').filter(Boolean);
  const out: { path: string; kind: SkippedKind }[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2)
    out.push({
      path: parts[i + 1]!,
      kind: parts[i]!.startsWith('D') ? 'deleted' : parts[i]!.startsWith('A') ? 'new' : 'modified',
    });
  return out;
}

/**
 * Отслеживаемая правка целиком; не влезла в вывод вызова (переписан файл на десятки МБ) — по файлам:
 * прочитанное идёт в дифф, а файл, чей дифф не прочитан, остаётся строкой `SKIPPED_MARK` — путь
 * судится, растяжка не слепнет на всю единицу (F-107). Не прочитался и список файлов — отказ как был.
 */
async function trackedDiffOf(
  dir: string,
  base: string,
  quote: string[],
  call: { timeoutMs: number },
): Promise<string> {
  // `--text`: файл с байтом NUL git иначе печатает одной строкой `Binary files … differ` — ни ключа в нём,
  // ни удалённых тестов растяжка бы не увидела (F-27); как у неотслеживаемых, он читается построчно.
  // `--literal-pathspecs`: имя файла идёт в git как имя, не как шаблон: `src/[id].tsx` не тянет дифф
  // `src/i.tsx`, имя с `:` не читается как магия пути и не даёт пустой дифф (F-03, F-94, F-366).
  const flags = [
    '--literal-pathspecs',
    'diff',
    '--no-color',
    '--no-renames',
    '--no-ext-diff',
    '--text',
  ];
  try {
    return (await git(dir, [...quote, ...flags, base, '--'], call)).stdout;
  } catch (whole) {
    const names = await git(
      dir,
      [...quote, ...flags, '--name-status', '-z', base, '--'],
      call,
    ).catch(() => {
      throw whole;
    });
    const parts: string[] = [];
    for (const { path, kind } of namesWithKind(names.stdout))
      parts.push(
        await git(dir, [...quote, ...flags, base, '--', path], call).then(
          // Имя из списка, а вывод пуст: файл не прочитан — пропуск, не «без изменений».
          (one) => (one.stdout === '' ? skippedFileDiff(path, 'empty diff', kind) : one.stdout),
          () => skippedFileDiff(path, 'diff larger than the output limit', kind),
        ),
      );
    return parts.join('');
  }
}

export function newFileDiff(path: string, text: string): string {
  const lines = text.endsWith('\n') ? text.slice(0, -1).split('\n') : text.split('\n');
  return [
    headerOf(path),
    'new file mode 100644',
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((l) => `+${l}`),
    '',
  ].join('\n');
}

export async function unitDiffOf(dir: string, base: string): Promise<Fact<string>> {
  try {
    const call = { timeoutMs: TIMEOUT_MS };
    const quote = ['-c', 'core.quotepath=false'];
    const tracked = await trackedDiffOf(dir, base, quote, call);
    const untracked = await git(
      dir,
      [...quote, 'ls-files', '--others', '--exclude-standard', '-z'],
      call,
    );
    const parts = [tracked];
    for (const path of untracked.stdout.split('\0').filter(Boolean)) {
      // Ссылка в копии — для git blob с путём цели; читать файл по ссылке нельзя: цель может лежать
      // вне копии, и её текст попал бы в дифф судьи (F-367).
      const target = readCopyLinkTarget(join(dir, path));
      if (target !== undefined) {
        parts.push(newFileDiff(path, target));
        continue;
      }
      const text = readCopyText(join(dir, path));
      if (text === undefined) parts.push(skippedFileDiff(path, 'unreadable'));
      else if (text.length > NEW_FILE_MAX_CHARS)
        parts.push(skippedFileDiff(path, `larger than ${NEW_FILE_MAX_CHARS} chars`));
      else parts.push(newFileDiff(path, text.replaceAll('\0', '\n')));
    }
    // Вывод `git diff` кончается переводом строки, кусок нового файла — тоже.
    return { value: parts.join('') };
  } catch (error) {
    return { unknown: `unit diff: ${(error as Error).message}` };
  }
}
