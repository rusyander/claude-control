import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GOLDEN_CASES } from './corpus.ts';
import {
  GOLDEN_FILE,
  GOLDEN_MANIFEST,
  captureCase,
  sha256Of,
  type GoldenManifest,
} from './golden.ts';

/**
 * Заморозка золотого корпуса суда `tier` (этап 18, P198) — один раз, на коде ДО первой правки
 * маршрутизации многих провайдеров:
 *
 *   node --experimental-strip-types apps/core/src/economy/__fixtures__/golden/freeze.ts
 *
 * Отказывает, если корпус уже заморожен: переписать эталон после правки суда значит объявить
 * новый выход правдой, и проверка P198 стала бы украшением. Новый случай — новый каталог эталона,
 * не правка этого.
 *
 * Порядок повторной заморозки (был один раз, коммит 324729c04: корпус заново снят на том же коде
 * до этапа 18 — изменилась формулировка одной причины в выходе суда, входы те же): удалить `tier-golden.jsonl` и `MANIFEST.json`, запустить
 * скрипт на чистом дереве. `baseSha` — коммит ветки этапа, на чьём коде снят выход (не предок
 * main); он называет код «до первой правки маршрутизации», а не доказывает достижимость от main.
 * Чистота дерева — `economy/`, `packages/contracts`, `packages/providers`: суд читает и их.
 */

const HERE = fileURLToPath(new URL('.', import.meta.url));
const file = join(HERE, GOLDEN_FILE);
if (existsSync(file)) {
  console.error(`golden: ${file} уже заморожен — эталон не переписывается`);
  process.exit(1);
}
const records = GOLDEN_CASES.map(captureCase);
const text = `${records.map((r) => JSON.stringify(r)).join('\n')}\n`;
const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: HERE, encoding: 'utf8' }).trim();
const dirty = execFileSync(
  'git',
  ['status', '--porcelain', '--', '../../', ':(top)packages/contracts', ':(top)packages/providers'],
  { cwd: HERE, encoding: 'utf8' },
)
  .split('\n')
  .filter((l) => l.trim() !== '' && !l.includes('__fixtures__/golden/'));
if (dirty.length > 0) {
  // Эталон снимается с кода коммита: правка суда в рабочей копии сделала бы его не тем.
  console.error(
    `golden: economy/, contracts или providers грязные, заморозка отказана:\n${dirty.join('\n')}`,
  );
  process.exit(1);
}
writeFileSync(file, text);
const manifest: GoldenManifest = { baseSha, cases: records.length, sha256: sha256Of(text) };
writeFileSync(join(HERE, GOLDEN_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`golden: заморожено ${records.length} случаев на ${baseSha}`);
