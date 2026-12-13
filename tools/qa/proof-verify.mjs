/**
 * Сверка замороженного эталона доказательства (этап 13, план §6): sha256 каждого файла прогонов и
 * ленты входов суда, отпечатки библиотеки задач и генератора репозиториев, лишние файлы, набор задач
 * эталона против библиотеки (пропуск — только записанный при заморозке, `missing`). Этап 18 зовёт её
 * первой: расхождение — сравнивать не с чем. Записи манифеста (пропущенные задачи, выбор прогонов,
 * пары «не применима») печатаются и у целого эталона.
 *
 *   node tools/qa/proof-verify.mjs [--dir .agent/proof/s13/baseline] [--arm baseline]
 *                                  [--allow-missing ts-s-01,ts-m-02]
 *
 * Плечу манифеста сверка не верит: ожидаемое плечо — `--arm`, по умолчанию имя каталога; манифест
 * другого плеча — расхождение (имена без регистра). Плечо из семьи эталона (по каталогу, `--arm`
 * или манифесту) судит набор задач и годность прогонов правилами эталона по их run.json; грязный
 * эталон — расхождение, грязное проверочное плечо — запись. Неполный эталон цел, только если
 * сверке названы те же пропуски (`--allow-missing`, как при заморозке): манифест сам себя не
 * якорит. Лента входов суда сверяется со сборкой из копий прогонов.
 *
 * Код выхода: 0 — эталон цел, 1 — расхождения (каждое названо), 2 — флаг не тот.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MANIFEST_FILE, manifestNotes, verify } from './proof/manifest.mjs';

const REPO = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
const FIXTURES = join(REPO, 'apps/core/src/stub-tasks/__fixtures__/proof');

const args = process.argv.slice(2);
const given = {};
for (let i = 0; i < args.length; i += 2) {
  const [flag, value] = [args[i], args[i + 1]];
  const key = { '--dir': 'dir', '--arm': 'arm', '--allow-missing': 'allowMissing' }[flag];
  if (!key || key in given || value === undefined || value.startsWith('--')) {
    console.error(
      `аргументы: [--dir <каталог эталона>] [--arm <плечо>] [--allow-missing <задачи через запятую>], а дано ${args.join(' ')}`,
    );
    process.exit(2);
  }
  given[key] = value;
}
const dir = given.dir ?? join(REPO, '.agent', 'proof', 's13', 'baseline');
const problems = verify({
  arm: given.arm ?? null,
  allowMissing:
    given.allowMissing === undefined
      ? null
      : given.allowMissing
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
  outDir: dir,
  libraryDir: join(FIXTURES, 'library', 'v1'),
  generatorDir: join(FIXTURES, 'repos'),
});
const file = join(dir, MANIFEST_FILE);
const notes = existsSync(file) ? manifestNotes(JSON.parse(readFileSync(file, 'utf8'))) : [];
if (problems.length === 0) {
  console.log(`эталон цел: ${dir}`);
} else {
  console.log(`эталон испорчен (${problems.length}):`);
  for (const p of problems) console.log(`  ✗ ${p}`);
}
for (const note of notes) console.log(`  · ${note}`);
if (problems.length) process.exit(1);
