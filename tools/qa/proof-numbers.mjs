#!/usr/bin/env node
/**
 * Числа этапа 13 по многим прогонам (план P14): таблица задач, s11 №1-11, оракул продолжения на
 * журналах → `<out>/numbers.{json,md}`. Счёт — в ядре (`stub-tasks/__fixtures__/proof/rollup/`,
 * поверх `numbers.ts`), здесь только запуск ребёнком под strip-types.
 *
 * Запуск: `node tools/qa/proof-numbers.mjs --dir .agent/proof/s13/baseline [--out .agent/proof/s13]
 *   [--solo <плечо>] [--fallback <плечо>] [--noise <плечо>] [--observer <json>]
 *   [--local <плечо P11>] [--sse <json>] [--p4a <json>]` (`--help` — справка). `--dir` — замороженный эталон, каталог плеча (берётся
 * последний читаемый прогон задачи) или один прогон; `--local` — плечо P11 (`proof-run.mjs
 * --local`), №11 читается из блока `local` в его `run.json`. Только чтение прогонов; код выхода
 * 1 — ошибка сборки, в том числе каталог без единого читаемого прогона.
 */
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { PROOF_DIR, REPO } from './proof/harness.mjs';

const argv = process.argv.slice(2);
const at = (name) => argv.indexOf(name);
const pass = [...argv];
for (const name of [
  '--dir',
  '--solo',
  '--fallback',
  '--noise',
  '--observer',
  '--local',
  '--sse',
  '--p4a',
  '--out',
]) {
  const i = at(name);
  if (i >= 0 && pass[i + 1]) pass[i + 1] = resolve(pass[i + 1]);
}
if (at('--out') < 0) pass.push('--out', join(REPO, '.agent', 'proof', 's13'));

const r = spawnSync(
  process.execPath,
  ['--experimental-strip-types', '--no-warnings', join(PROOF_DIR, 'rollup', 'cli.ts'), ...pass],
  { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true },
);
process.stdout.write(r.stdout ?? '');
process.stderr.write(r.stderr ?? '');
process.exit(r.status ?? 1);
