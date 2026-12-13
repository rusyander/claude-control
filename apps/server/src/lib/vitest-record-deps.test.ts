import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { hasRecords } from '../../../../tools/test-since.mjs';

/**
 * Записи зависимостей vitest на настоящем vitest во временном проекте — то, на что опирается
 * `pnpm test:since`: конфигурация с `wholeSuiteExperimental` (как у всех пакетов) пишет записи
 * только прогоном всего набора, а `--since-last-run` по ним не гонит ничего без правок и гонит
 * ровно задетый тест после правки. Подмены нет: vitest пакета, его разбор argv, его кэш.
 */
const TOOLS = fileURLToPath(new URL('../../../../tools/', import.meta.url));
const require = createRequire(import.meta.url);
const VITEST_DIR = dirname(require.resolve('vitest/package.json'));
const CLI = join(VITEST_DIR, 'vitest.mjs');
const NODE_ENTRY = pathToFileURL(join(VITEST_DIR, 'dist', 'node.js')).href;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Проект: два источника, по тесту на каждый; файлы «старше» любого прогона. */
function project(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vitest-record-'));
  dirs.push(dir);
  const helper = pathToFileURL(join(TOOLS, 'vitest-whole-suite.mjs')).href;
  const files: Record<string, string> = {
    // package.json — корень пакета для кэша vite: записи лягут в node_modules/.vite/vitest/<хэш>.
    'package.json': '{ "type": "module" }',
    'vitest.config.mjs': [
      `import { parseCLI } from '${NODE_ENTRY}';`,
      `import { isWholeSuite, wholeSuiteExperimental } from '${helper}';`,
      'const wholeSuite = isWholeSuite(process.argv.slice(2), parseCLI);',
      "export default { test: { globals: true, include: ['*.test.mjs'], experimental: wholeSuiteExperimental(wholeSuite) } };",
    ].join('\n'),
    'add.mjs': 'export const add = (a, b) => a + b;',
    'mul.mjs': 'export const mul = (a, b) => a * b;',
    'add.test.mjs':
      "import { add } from './add.mjs';\ntest('add', () => expect(add(1, 2)).toBe(3));",
    'mul.test.mjs':
      "import { mul } from './mul.mjs';\ntest('mul', () => expect(mul(2, 3)).toBe(6));",
  };
  const past = new Date(Date.now() - 60_000);
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(dir, name), text);
    utimesSync(join(dir, name), past, past);
  }
  mkdirSync(join(dir, 'node_modules'));
  return dir;
}

/** Прогон vitest в проекте; ответ — имена прошедших тестов по его JSON-отчёту. */
function vitest(dir: string, args: string[]): { status: number | null; ran: string[] } {
  const report = join(dir, 'report.json');
  rmSync(report, { force: true });
  // Переменные внешнего vitest (номер воркера, пул) вложенному не нужны и сбивают его.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith('VITEST')),
  );
  const result = spawnSync(
    process.execPath,
    [CLI, 'run', ...args, '--passWithNoTests', '--reporter=json', `--outputFile=${report}`],
    { cwd: dir, env, encoding: 'utf8' },
  );
  const parsed = JSON.parse(readFileSync(report, 'utf8')) as {
    testResults: { assertionResults: { title: string; status: string }[] }[];
  };
  const ran = parsed.testResults
    .flatMap((file) => file.assertionResults)
    .filter((test) => test.status === 'passed')
    .map((test) => test.title)
    .sort();
  return { status: result.status, ran };
}

describe('vitest dependency records (tools/vitest-whole-suite.mjs wholeSuiteExperimental + --since-last-run)', () => {
  it('a run of one file records nothing; the whole suite writes the records', () => {
    const dir = project();
    expect(vitest(dir, ['add.test.mjs'])).toEqual({ status: 0, ran: ['add'] });
    expect(hasRecords(dir)).toBe(false);
    expect(vitest(dir, [])).toEqual({ status: 0, ran: ['add', 'mul'] });
    expect(hasRecords(dir)).toBe(true);
  }, 60_000);

  it('after the whole suite: --since-last-run runs nothing without edits, only the touched test after one', () => {
    const dir = project();
    expect(vitest(dir, []).ran).toEqual(['add', 'mul']);
    expect(vitest(dir, ['--since-last-run'])).toEqual({ status: 0, ran: [] });
    const later = new Date(Date.now() + 5_000);
    utimesSync(join(dir, 'mul.mjs'), later, later);
    expect(vitest(dir, ['--since-last-run'])).toEqual({ status: 0, ran: ['mul'] });
  }, 60_000);
});
