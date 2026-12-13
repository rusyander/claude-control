// `pnpm lint`: oxlint по всей монорепе в нескольких процессах сразу.
//
// Правила из JS-плагинов (`.oxlintrc.json` → `jsPlugins`) oxlint исполняет в одном потоке JS на
// процесс, и почти всё время прохода уходит туда: на дереве из ~10 тыс. файлов один процесс — около
// 35 с, а нативная часть без плагинов — полсекунды. Поэтому дерево режется на части, и каждая
// проверяется своим процессом.
//
// Разбиение полное по построению: крупные приложения идут отдельными процессами, а последний процесс
// проверяет корень `.` за вычетом ровно этих папок (`--ignore-pattern`). Новая папка в репозитории
// попадает в корневую часть сама, файл не может выпасть или проверяться дважды. Конфигурация одна —
// `.oxlintrc.json` из корня, — так что правила для файла не зависят от того, в какой части он оказался.
//
// С аргументами (`pnpm lint -- --fix`, `pnpm lint apps/web/src`) — один обычный запуск oxlint с ними:
// разбиение нужно только для полного прохода.

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

/**
 * Части, которые проверяются отдельными процессами; остальное дерево — корневой частью. Четыре
 * процесса — по числу ядер раннера CI; на машине с 32 потоками шесть частей не быстрее четырёх.
 */
const SHARDS = ['apps/web', 'apps/server', 'apps/core'];

const OXLINT = join(
  dirname(createRequire(import.meta.url).resolve('oxlint/package.json')),
  'bin',
  'oxlint',
);

/** Аргументы oxlint для каждой части; последняя — корень без выделенных папок. */
function shardArgs() {
  const rest = SHARDS.flatMap((dir) => ['--ignore-pattern', `${dir}/**`]);
  return [...SHARDS.map((dir) => [dir]), [...rest, '.']];
}

/** Запуск с накоплением вывода: части печатаются целиком, по очереди, а не вперемешку. */
function run(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [OXLINT, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));
    child.on('error', (error) => resolve({ code: 2, out: '', err: `${error.message}\n` }));
    child.on('close', (code, signal) =>
      resolve({
        code: code ?? (signal ? 2 : 0),
        out: Buffer.concat(out).toString(),
        err: Buffer.concat(err).toString(),
      }),
    );
  });
}

async function main(argv) {
  if (argv.length > 0) {
    const { code, out, err } = await run(argv);
    process.stdout.write(out);
    process.stderr.write(err);
    return code;
  }
  const results = await Promise.all(shardArgs().map(run));
  let code = 0;
  for (const result of results) {
    process.stdout.write(result.out);
    process.stderr.write(result.err);
    if (result.code !== 0 && code === 0) code = result.code;
  }
  return code;
}

process.exitCode = await main(process.argv.slice(2));
