/**
 * Дорога доказательства (этап 13, P3, кейс блока «Тесты»): задача библиотеки её дорогой входа
 * (group / inbox / review-link …) через ядро одноразового стенда на модели-заглушке.
 *
 *   node tools/qa/proof/check-road.mjs --task go-s-01
 *
 * Два прогона: чистый обязан дать 0, порченый (`--sabotage drop-ref`: у кода эталон без одного
 * файла, у ревью — без одного замечания) — 1 с красным пунктом о самой правке. Зелёный чистый без
 * красного порченого ничего не доказывает. Код выхода: 0 — оба сошлись, 1 — нет, 2 — не проверено.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sabotageCaught } from './collect.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const at = process.argv.indexOf('--task');
const task = at > 0 ? process.argv[at + 1] : undefined;
if (!task) {
  console.error('нужен --task <id задачи библиотеки>');
  process.exit(2);
}

function run(extra) {
  const r = spawnSync(
    process.execPath,
    [join(here, '..', 'proof-run.mjs'), '--task', task, '--dry', ...extra],
    { stdio: 'inherit' },
  );
  return r.status ?? 1;
}

/** Самый свежий `run.json` порченых прогонов этой задачи, созданный не раньше `since`. */
function sabotageRun(since) {
  const dir = resolve(here, '..', '..', '..', '.agent', 'proof-runs', 'dry-sabotage');
  if (!existsSync(dir)) return null;
  const fresh = readdirSync(dir)
    .filter((d) => d.startsWith(`${task}-`))
    .map((d) => join(dir, d, 'run.json'))
    .filter((f) => existsSync(f) && statSync(f).mtimeMs >= since)
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  return fresh[0] ? JSON.parse(readFileSync(fresh[0], 'utf8')) : null;
}

const clean = run([]);
if (clean !== 0) process.exit(clean);

const since = Date.now();
const spoiled = run(['--sabotage', 'drop-ref']);
if (spoiled === 2) process.exit(2);
const verdict = sabotageRun(since)?.verdict;
const { caught, path } = sabotageCaught(verdict);
if (spoiled === 1 && caught.length > 0) {
  console.log(`Порча поймана: ${caught.map((r) => r.what).join('; ')}`);
  process.exit(0);
}
const why =
  path.length > 0
    ? `путь до конца не пройден (${path.map((r) => `${r.what} — ${r.detail ?? ''}`).join('; ')})`
    : 'пункт о правке не покраснел';
console.log(
  `Порча НЕ поймана: код ${spoiled}, ${why}, вердикт ${verdict ? JSON.stringify(verdict.rows) : 'нет run.json'}`,
);
process.exit(1);
