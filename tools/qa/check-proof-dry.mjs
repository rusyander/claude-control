/**
 * Сухой прогон доказательства (этап 13, P3, кейс блока «Тесты»): задача библиотеки ts-s-01 через
 * ядро одноразового стенда на модели-заглушке — дорога запуска, политика ответов, MR на заглушке
 * форжа, оценка скрытыми тестами (на базе обязаны покраснеть), суд и числа.
 *
 * Два прогона: чистый обязан дать 0, порченый (`--sabotage drop-ref`, эталон без одного файла) —
 * 1 с красным пунктом о самой правке. Зелёный чистый прогон без красного порченого ничего не
 * доказывает: оценка могла не уметь краснеть. Каталог КАЖДОГО прогона несёт улики стенда
 * (`runEvidenceProblems`): копию журнала ядра `core.jsonl` и замер сна в run.json — так настоящий
 * proof-run судит свою проводку (крючок стенда, замер сна), а не её пересказ в тесте. Код выхода:
 * 0 — оба сошлись, 1 — нет, 2 — не проверено (стенд, CLI).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runEvidenceProblems } from './proof/run-evidence.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const task = process.env.PROOF_TASK || 'ts-s-01';
/** Пункты вердикта, которые судят саму правку: неполная правка обязана уронить хоть один. */
const PRODUCT_ROWS = [
  'исход задачи done',
  'MR открыт и дерево собрано',
  'скрытые тесты зелёные на итоге',
];

function run(extra) {
  const r = spawnSync(
    process.execPath,
    [join(here, 'proof-run.mjs'), '--task', task, '--dry', ...extra],
    {
      stdio: 'inherit',
    },
  );
  return r.status ?? 1;
}

/** Самый свежий каталог прогонов плеча `arm` этой задачи с run.json не старше `since`. */
function freshRunDir(arm, since) {
  const dir = resolve(here, '..', '..', '.agent', 'proof-runs', arm);
  if (!existsSync(dir)) return null;
  const fresh = readdirSync(dir)
    .filter((d) => d.startsWith(`${task}-`))
    .map((d) => join(dir, d))
    .filter(
      (d) => existsSync(join(d, 'run.json')) && statSync(join(d, 'run.json')).mtimeMs >= since,
    )
    .sort((a, b) => statSync(join(b, 'run.json')).mtimeMs - statSync(join(a, 'run.json')).mtimeMs);
  return fresh[0] ?? null;
}

/** Улики стенда в каталоге прогона; нет каталога или улик — код 1 с названной причиной. */
function evidenceOf(arm, since) {
  const dir = freshRunDir(arm, since);
  const why = dir ? runEvidenceProblems(dir) : [`нет свежего прогона плеча ${arm}`];
  if (why.length === 0) return dir;
  console.log(`Улики стенда потеряны (${arm}): ${why.join('; ')}`);
  process.exit(1);
}

const cleanSince = Date.now();
const clean = run([]);
if (clean !== 0) process.exit(clean);
evidenceOf('dry', cleanSince);

const since = Date.now();
const spoiled = run(['--sabotage', 'drop-ref']);
if (spoiled === 2) process.exit(2);
const spoiledDir = evidenceOf('dry-sabotage', since);
const verdict = JSON.parse(readFileSync(join(spoiledDir, 'run.json'), 'utf8')).verdict;
const caught = (verdict?.rows ?? []).filter((r) => PRODUCT_ROWS.includes(r.what) && !r.ok);
if (spoiled === 1 && verdict?.passed === false && caught.length > 0) {
  console.log(`Порча поймана: ${caught.map((r) => r.what).join('; ')}`);
  process.exit(0);
}
console.log(
  `Порча НЕ поймана: код ${spoiled}, вердикт ${verdict ? JSON.stringify(verdict.rows) : 'нет run.json'}`,
);
process.exit(1);
