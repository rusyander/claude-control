/**
 * Заморозка эталона доказательства (этап 13, план §6): последний ГОДНЫЙ прогон каждой задачи плеча →
 * `.agent/proof/s13/<arm>/` с `MANIFEST.json` и лентой входов суда. Эталон не перезаписывается:
 * повтор плеча — новый каталог (`--out …/baseline-r2`).
 *
 *   node tools/qa/proof-freeze.mjs --arm baseline [--from <каталог прогонов плеча>]
 *                                  [--out <…/baseline>]   # имя каталога = плечо, иначе код 2
 *                                  [--paired-from <каталог плеча «потолок»>] [--allow-unpaired]
 *                                  [--allow-missing ts-l-02,ts-m-01]
 *                                  [--allow-dirty]   # только для сухих/проверочных плеч, не эталона
 *
 * Годный прогон плеча эталона (`baseline`, `baseline-rN`; прочие имена `baseline…` отказаны) —
 * настоящий (`mode: real`, версия CLI и слой человека записаны), на чистом дереве, не своя модель,
 * без порчи, сухих флагов, вмешательств и наложения настройки, с пресетом и дорогой задачи из
 * библиотеки и временем не меньше её умолчания (блок `flags` run.json; прогон без него или без
 * пресета, дороги и времени в нём отказан). Новый негодный прогон не вытесняет
 * старый годный; из нескольких годных берётся последний, и манифест называет остальные.
 * Эталон покрывает каждую задачу библиотеки; пропуск — только названный `--allow-missing`, имена
 * ложатся в манифест (`missing`) и показываются сверкой.
 *
 * Пара (F1): плечо «потолок» (`<arm>-mech-ceiling`, `proof-run.mjs` ставит его само у задач с парой)
 * берётся из `.agent/proof-runs/<arm>-mech-ceiling/` и ложится в `<out>/mech-ceiling/<задача>/`;
 * манифест называет оба плеча каждой задачи (`pairs`). У плеча эталона задача с парой без второго
 * плеча — отказ (`--allow-unpaired` снимает). Настоящий прогон без механики и в плане run.json
 * (`pair.rows`), и в журналах — пара «не применима» (`pairsNotApplicable`), эталон задачи морозится;
 * без одной из этих записей — отказ.
 *
 * Код выхода: 0 — заморожено, 1 — отказ (причины названы), 2 — нечего морозить или флаг не тот.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { freeze, manifestNotes, parseFreezeFlags, pickRunDirs } from './proof/manifest.mjs';
import { isBaselineArm, pairedArmOf } from './proof/pair.mjs';

const REPO = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
export const PROOF_FIXTURES = join(REPO, 'apps/core/src/stub-tasks/__fixtures__/proof');

const parsed = parseFreezeFlags(process.argv.slice(2));
if ('refused' in parsed) {
  console.error(parsed.refused);
  process.exit(2);
}
const { opts } = parsed;
const arm = opts.arm;
const from = opts.from ?? join(REPO, '.agent', 'proof-runs', arm);
const out = opts.out ?? join(REPO, '.agent', 'proof', 's13', arm);
if (!existsSync(from)) {
  console.error(`нет каталога прогонов ${from}`);
  process.exit(2);
}
const libraryDir = join(PROOF_FIXTURES, 'library', 'v1');
const main = pickRunDirs(from, { arm, libraryDir });
if (main.dirs.length === 0 && main.selection.length === 0) {
  console.error(`в ${from} нет ни одного прогона с run.json`);
  process.exit(2);
}
const pairedFrom = opts.pairedFrom ?? join(REPO, '.agent', 'proof-runs', pairedArmOf(arm));
const paired = existsSync(pairedFrom)
  ? pickRunDirs(pairedFrom, { arm, paired: true, libraryDir })
  : { dirs: [], selection: [] };
try {
  const m = freeze({
    runDirs: main.dirs,
    pairedRunDirs: paired.dirs,
    requirePairs: isBaselineArm(arm) && !opts.allowUnpaired,
    outDir: out,
    arm,
    libraryDir,
    generatorDir: join(PROOF_FIXTURES, 'repos'),
    allowDirty: opts.allowDirty,
    allowMissing: opts.allowMissing,
    selection: [...main.selection, ...paired.selection],
  });
  const passed = m.runs.filter((r) => r.outcome === 'passed').length;
  console.log(`заморожено ${m.runs.length} прогонов (${passed} зелёных) на ${m.treeSha} → ${out}`);
  for (const p of m.pairs ?? [])
    console.log(
      `  пара ${p.libraryId}: ${p.arms.map((a) => `${a.arm} → ${a.runDir}`).join(' | ')}`,
    );
  for (const note of manifestNotes(m)) console.log(`  ${note}`);
} catch (error) {
  console.error(`отказ:\n${error.message}`);
  process.exit(1);
}
