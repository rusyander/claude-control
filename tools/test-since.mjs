#!/usr/bin/env node
/**
 * `pnpm test:since [пакет…] [-- флаги vitest]` — проверка посреди работы: в каждом пакете
 * `vitest run --since-last-run` — тесты, чьи записанные зависимости менялись после их последнего
 * прогона, и упавшие в прошлый раз. Вызов без правок не гонит ничего (~3 с на пакет).
 *
 * Записи пишет прогон всего набора (tools/vitest-whole-suite.mjs) и сам `--since-last-run`. Пакет
 * без записей не запускается: первый такой вызов прогнал бы весь набор пакета — в ядре ~38 минут
 * вместо проверки посреди работы. Названный явно — отказ с кодом 1 и что запустить вместо;
 * без имён — пропуск с той же подсказкой, остальные пакеты идут.
 *
 * Пакет — каталог с vitest.config.ts в apps/ или packages/, кроме apps/mobile (свой набор, Vitest 3
 * без записей). Имя — `web`, `keys` или путь `apps/web`.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUTSIDE = new Set(['apps/mobile']);

/** Пакеты рабочего пространства с vitest.config.ts — пути от корня через `/`. */
export function workspacePackages(root) {
  const found = [];
  for (const group of ['apps', 'packages']) {
    const base = join(root, group);
    if (!existsSync(base)) continue;
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      const dir = `${group}/${entry.name}`;
      if (
        entry.isDirectory() &&
        !OUTSIDE.has(dir) &&
        existsSync(join(base, entry.name, 'vitest.config.ts'))
      )
        found.push(dir);
    }
  }
  return found.sort();
}

/** Есть ли записи зависимостей: `<пакет>/node_modules/.vite/vitest/<хэш>/dependencies.json`. */
export function hasRecords(packageDir) {
  const base = join(packageDir, 'node_modules', '.vite', 'vitest');
  if (!existsSync(base)) return false;
  return readdirSync(base).some((hash) => existsSync(join(base, hash, 'dependencies.json')));
}

/**
 * План: какие пакеты запускать. `names` пуст — все пакеты; имя без пакета — ошибка (опечатка не
 * должна молча проверить ничего). Пакет без записей: явный — `refuse`, из «всех» — `skip`.
 */
export function plan(root, names) {
  const all = workspacePackages(root);
  if (names.length === 0)
    return all.map((dir) => ({ dir, action: hasRecords(join(root, dir)) ? 'run' : 'skip' }));
  return names.map((name) => {
    const wanted = name.replaceAll('\\', '/').replace(/\/$/, '');
    const dir = all.find((d) => d === wanted || d.split('/')[1] === wanted);
    if (!dir) return { dir: name, action: 'unknown' };
    return { dir, action: hasRecords(join(root, dir)) ? 'run' : 'refuse' };
  });
}

const NO_RECORDS = (dir) =>
  `${dir}: записей зависимостей нет — первый --since-last-run прогнал бы весь набор пакета. ` +
  `Сейчас — \`pnpm -C ${dir} exec vitest run --changed\` (по git и статическому графу); записи ` +
  `появятся после прогона всего набора пакета.`;

/** Аргументы: имена пакетов до `--`, после — флаги vitest как есть. */
export function splitArgs(argv) {
  const cut = argv.indexOf('--');
  return cut === -1
    ? { names: argv, extra: [] }
    : { names: argv.slice(0, cut), extra: argv.slice(cut + 1) };
}

/** vitest пакета тем же Node: бинарь из его node_modules, без оболочки и pnpm посередине. */
function runVitest(root, dir, extra) {
  const packageDir = join(root, dir);
  const require = createRequire(pathToFileURL(join(packageDir, 'package.json')));
  const cli = join(dirname(require.resolve('vitest/package.json')), 'vitest.mjs');
  const args = [cli, 'run', '--since-last-run', '--passWithNoTests', ...extra];
  return spawnSync(process.execPath, args, { cwd: packageDir, stdio: 'inherit' }).status ?? 1;
}

/** Весь вызов; `run(root, dir, extra)` → код выхода vitest (тест подставляет свой). */
export function main(argv, { root = ROOT, run = runVitest, log = console.log } = {}) {
  const { names, extra } = splitArgs(argv);
  const steps = plan(root, names);
  let failed = 0;
  for (const step of steps) {
    if (step.action === 'unknown') {
      log(`${step.dir}: такого пакета нет; пакеты: ${workspacePackages(root).join(', ')}`);
      failed += 1;
    } else if (step.action === 'refuse') {
      log(NO_RECORDS(step.dir));
      failed += 1;
    } else if (step.action === 'skip') {
      log(NO_RECORDS(step.dir));
    } else {
      log(`▶ ${step.dir}: vitest run --since-last-run`);
      if (run(root, step.dir, extra) !== 0) failed += 1;
    }
  }
  const ran = steps.filter((s) => s.action === 'run').length;
  log(`test:since — пакетов прогнано ${ran}, с ошибкой или отказом ${failed}`);
  return failed === 0 ? 0 : 1;
}

if (process.argv[1] && relative(process.argv[1], fileURLToPath(import.meta.url)) === '')
  process.exit(main(process.argv.slice(2)));
