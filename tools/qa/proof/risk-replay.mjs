/**
 * Риск в тени (план эталона, N4): ступень R0–R3 и вид работы каждого куска без запуска модели.
 *
 *   node tools/qa/proof/risk-replay.mjs [--runs <каталог прогонов плеча>…] [--json]
 *
 * Без `--runs` — все задачи библиотеки v1 (куски — каталоги единиц эталонной правки); с `--runs` —
 * ещё и замороженные журналы прогонов (`unit.created` задачи и детей XL). В выбор ступени ничего не
 * уходит. Код выхода 1 — у куска нет ступени или кусок задачи M/L/XL со своими путями остался
 * `unknown`: такой риск ведёт потолок за незнание, и замер ничего бы не показал.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { harness } from './harness.mjs';

/** Куски всех задач библиотеки. */
export function libraryRisk() {
  return harness('risk-library', join(mkdtempSync(join(tmpdir(), 'proof-risk-')), 'repos'));
}

/**
 * Последний каталог прогона на каждую задачу библиотеки в каталоге плеча — по времени начала
 * `run.startedAt`, как у `pickRunDirs`: по имени `<task>-<stamp>` переименованная копия старого
 * прогона встала бы в конец и вытеснила новый. Имя решает только при равном времени и у задачи,
 * где у кого-то из прогонов времени начала нет. Без суда годности заморозки: замер в тени читает
 * любой прогон, и отказ по происхождению или имени плеча молча выкинул бы его куски из замера.
 */
export function latestRunDirs(armDir) {
  const byTask = new Map();
  for (const name of readdirSync(armDir).sort()) {
    const dir = join(armDir, name);
    if (!statSync(dir).isDirectory() || !existsSync(join(dir, 'run.json'))) continue;
    const run = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
    const at =
      typeof run.startedAt === 'number' && Number.isFinite(run.startedAt) ? run.startedAt : null;
    const list = byTask.get(run.libraryTask) ?? [];
    list.push({ dir, at });
    byTask.set(run.libraryTask, list);
  }
  return [...byTask.values()].map((list) => {
    // Имена уже по порядку (sort выше): сортировка устойчива, при равном времени решает имя.
    if (list.every((c) => c.at !== null)) list.sort((a, b) => a.at - b.at);
    return list.at(-1).dir;
  });
}

/** Куски одного прогона по его `run.json` (задача библиотеки и id задачи ядра). */
export function runRisk(runDir) {
  const run = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'));
  return harness('risk-run', runDir, run.coreTaskId, run.libraryTask);
}

/** Нарушения замера: строка без ступени; кусок M/L/XL со своими путями, оставшийся неизвестным. */
export function replayProblems(rows) {
  const out = [];
  for (const r of rows) {
    const where = `${r.source} ${r.task} ${r.unit}`;
    if (!['R0', 'R1', 'R2', 'R3'].includes(r.decision?.tier)) out.push(`${where}: no tier`);
    const owned = (r.ownedPaths ?? []).some((p) => p.trim() !== '');
    if (['M', 'L', 'XL'].includes(r.class) && owned && r.decision?.unknown)
      out.push(`${where}: unknown risk with owned paths ${r.ownedPaths.join(', ')}`);
  }
  return out;
}

function table(rows) {
  const lines = rows.map((r) =>
    [
      r.source.padEnd(7),
      r.task.padEnd(8),
      String(r.class).padEnd(3),
      r.unit.slice(0, 28).padEnd(28),
      r.decision.tier,
      r.decision.workKind.padEnd(15),
      r.decision.unknown ? 'unknown' : '       ',
      r.decision.reasons.at(-1) ?? '',
    ].join(' '),
  );
  const by = (t) => rows.filter((r) => r.decision.tier === t).length;
  lines.push(
    `кусков ${rows.length}: R0 ${by('R0')}, R1 ${by('R1')}, R2 ${by('R2')}, R3 ${by('R3')}`,
  );
  return lines.join('\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const arms = args.flatMap((a, i) => (args[i - 1] === '--runs' ? [a] : []));
  const rows = [...libraryRisk(), ...arms.flatMap((arm) => latestRunDirs(arm).flatMap(runRisk))];
  if (args.includes('--json')) console.log(JSON.stringify(rows));
  else console.log(table(rows));
  const problems = replayProblems(rows);
  for (const p of problems) console.error(`замер риска: ${p}`);
  process.exitCode = problems.length > 0 ? 1 : 0;
}
