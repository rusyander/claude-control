import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * @covers tools/qa/junit-run.mjs
 * @covers tools/qa/node-test-report.mjs
 *
 * Настоящий `tools/qa/junit-run.mjs` над файлами `node:test` во временном проекте. Кейс с
 * `automation.testName` на таком файле называет ОДИН тест (полный путь «описание > тест»), а запускатель
 * принимал имя за аргументы скрипта и судил весь файл; самозапускающийся файл получал слова имени как
 * маски файлов `node --test` (multi-provider-201: «/» → `C:\` → MODULE_NOT_FOUND при зелёных 136 тестах).
 */
const JUNIT_RUN = resolve(__dirname, '../../../../../../tools/qa/junit-run.mjs');

const mapped = (id: string, file: string, testName?: string) => ({
  id,
  type: 'case',
  title: id,
  automation: { status: 'automated', file, ...(testName ? { testName } : {}) },
});

/** Зелёный и красный соседи под одним описанием, вложенное описание с красным, имя с « / » и « > ». */
const NAMED = [
  "import { after, describe, it } from 'node:test';",
  "describe('F-1 / F-2 > outer', () => {",
  "  it('good one', () => {});",
  "  it('bad one', () => { throw new Error('bad-one-boom'); });",
  "  describe('inner mixed', () => {",
  "    it('inner good', () => {});",
  "    it('inner bad', () => { throw new Error('inner-bad-boom'); });",
  '  });',
  "  describe('inner clean', () => {",
  "    it('clean a', () => {});",
  "    it('clean b', () => {});",
  '  });',
  '});',
  "describe('closing hook', () => {",
  "  it('child ok', () => {});",
  "  after(() => { throw new Error('after-boom'); });",
  '});',
  "it('top level ok', () => {});",
  "it('top level bad', () => { throw new Error('top-bad-boom'); });",
  '',
].join('\n');

/** Самозапуск по признаку `--experimental-strip-types`, как у `tools/qa/proof/delegation.test.mjs`. */
const RESPAWN = [
  "import { spawnSync } from 'node:child_process';",
  "import { fileURLToPath } from 'node:url';",
  "if (!process.execArgv.includes('--experimental-strip-types')) {",
  '  const r = spawnSync(',
  '    process.execPath,',
  "    ['--experimental-strip-types', '--no-warnings', '--test', fileURLToPath(import.meta.url), ...process.argv.slice(2)],",
  "    { stdio: 'inherit', env: { ...process.env, NODE_TEST_CONTEXT: undefined } },",
  '  );',
  '  process.exit(r.status ?? 1);',
  '}',
  "const { describe, it } = await import('node:test');",
  "describe('respawned', () => {",
  "  it('inner ok', () => {});",
  "  it('inner broken', () => { throw new Error('inner-broken-boom'); });",
  '});',
  '',
].join('\n');

/** Файл не загружается: тестов в отчёте нет, судить по имени нечем. */
const BROKEN =
  "import { it } from 'node:test';\nthrow new Error('load-boom');\nit('x', () => {});\n";

/** F-107: два теста с одним полным путём, второй красный; такие же из цикла. */
const DUPLICATES = [
  "import { describe, it } from 'node:test';",
  "describe('grp', () => {",
  "  it('dup', () => {});",
  "  it('dup', () => { throw new Error('dup-second-boom'); });",
  '});',
  'for (const n of [1, 2]) {',
  "  it('loop', () => { if (n === 2) throw new Error('loop-second-boom'); });",
  '}',
  '',
].join('\n');

/** F-172: упавший todo-тест node:test не валит файл — кейс на него пропущен, а не красный. */
const TODO =
  "import { it } from 'node:test';\nit('todo fails', { todo: true }, () => { throw new Error('todo-boom'); });\nit('plain ok', () => {});\n";

/** F-441: тест зелёный, но файл вышел с кодом ≠ 0 вне тестов — именованный кейс не остаётся зелёным. */
const OUTSIDE = "import { it } from 'node:test';\nit('fine', () => {});\nprocess.exitCode = 3;\n";

/** F-446: упавший `before` отменяет детей; текст хука не теряется ни у родителя, ни у детей. */
const HOOK = [
  "import { before, describe, it } from 'node:test';",
  "describe('hk', () => {",
  "  before(() => { throw new Error('before-hook-boom'); });",
  "  it('c1', () => {});",
  '});',
  '',
].join('\n');

let root: string;
let report: string;
let stdout: string;
const DEAD_PID_REPORT = 'node-test-99999999-1.jsonl';
const LIVE_PID_REPORT = `node-test-${process.pid}-1.jsonl`;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'junit-run-node-name-'));
  writeFileSync(join(root, 'package.json'), '{"private":true,"type":"module"}\n');
  writeFileSync(join(root, 'named.test.mjs'), NAMED);
  writeFileSync(join(root, 'respawn.test.mjs'), RESPAWN);
  writeFileSync(join(root, 'broken.test.mjs'), BROKEN);
  writeFileSync(join(root, 'dup.test.mjs'), DUPLICATES);
  writeFileSync(join(root, 'todo.test.mjs'), TODO);
  writeFileSync(join(root, 'outside.test.mjs'), OUTSIDE);
  writeFileSync(join(root, 'hook.test.mjs'), HOOK);
  // F-440: отчёт раннера убитого junit-run остаётся в папке отчётов; чужой живой прогон — не трогается.
  mkdirSync(join(root, 'out'), { recursive: true });
  writeFileSync(join(root, 'out', DEAD_PID_REPORT), '');
  writeFileSync(join(root, 'out', LIVE_PID_REPORT), '');
  const OUTER = 'F-1 / F-2 > outer';
  mkdirSync(join(root, '.agent', 'tests'), { recursive: true });
  writeFileSync(
    join(root, '.agent', 'tests', 'g.tests.json'),
    JSON.stringify({
      id: 'g',
      cases: [
        mapped('n-good', 'named.test.mjs', `${OUTER} > good one`),
        mapped('n-bad', 'named.test.mjs', `${OUTER} > bad one`),
        mapped('n-top', 'named.test.mjs', 'top level ok'),
        mapped('n-top-bad', 'named.test.mjs', 'top level bad'),
        mapped('n-lost', 'named.test.mjs', `${OUTER} > renamed away`),
        mapped('n-mixed', 'named.test.mjs', `${OUTER} > inner mixed`),
        mapped('n-clean', 'named.test.mjs', `${OUTER} > inner clean`),
        mapped('n-leaf', 'named.test.mjs', `${OUTER} > inner mixed > inner good`),
        mapped('n-spaced', 'named.test.mjs', `  ${OUTER.toUpperCase()} › good one `),
        mapped('n-after', 'named.test.mjs', 'closing hook'),
        mapped('n-whole', 'named.test.mjs'),
        mapped('r-ok', 'respawn.test.mjs', 'respawned > inner ok'),
        mapped('r-bad', 'respawn.test.mjs', 'respawned > inner broken'),
        mapped('b-1', 'broken.test.mjs', 'x'),
        mapped('d-dup', 'dup.test.mjs', 'grp > dup'),
        mapped('d-loop', 'dup.test.mjs', 'loop'),
        mapped('t-todo', 'todo.test.mjs', 'todo fails'),
        mapped('t-ok', 'todo.test.mjs', 'plain ok'),
        mapped('o-fine', 'outside.test.mjs', 'fine'),
        mapped('h-parent', 'hook.test.mjs', 'hk'),
        mapped('h-child', 'hook.test.mjs', 'hk > c1'),
      ],
    }),
  );
  const out = join(root, 'out', 'junit.xml');
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_OPTIONS: '' };
  delete env.AGENTDECK_TEST_CASES;
  delete env.AGENTDECK_TEST_FILES;
  delete env.AGENTDECK_JUNIT_REPORT;
  const run = spawnSync(
    process.execPath,
    [
      JUNIT_RUN,
      '--project',
      root,
      '--out',
      out,
      'named.test.mjs',
      'respawn.test.mjs',
      'broken.test.mjs',
      'dup.test.mjs',
      'todo.test.mjs',
      'outside.test.mjs',
      'hook.test.mjs',
    ],
    { cwd: root, encoding: 'utf8', timeout: 120_000, env },
  );
  stdout = String(run.stdout);
  report = readFileSync(out, 'utf8');
}, 150_000);

afterAll(() => rmSync(root, { recursive: true, force: true }));

function testcase(id: string): string {
  return (
    report.match(new RegExp(`<testcase [^>]*name="\\[${id}\\][^>]*>[\\s\\S]*?</testcase>`))?.[0] ??
    ''
  );
}

function failureOf(id: string): string {
  const body = /<failure [^>]*>([\s\S]*?)<\/failure>/.exec(testcase(id))?.[1] ?? '';
  return body
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

describe('junit-run: automation.testName файла node:test — ровно один тест', () => {
  it('названный зелёный тест проходит, хотя сосед по описанию красный', () => {
    expect(testcase('n-good')).not.toBe('');
    expect(testcase('n-good')).not.toMatch(/<failure/);
    expect(testcase('n-top')).not.toMatch(/<failure/);
  });

  it('названный красный тест падает и называет свою причину, а не чужую', () => {
    expect(failureOf('n-bad')).toContain('bad-one-boom');
    expect(failureOf('n-bad')).not.toContain('inner-bad-boom');
    expect(failureOf('n-top-bad')).toContain('top-bad-boom');
  });

  it('имя с « / » и « > » в описании находится целиком; регистр, пробелы и › не мешают', () => {
    expect(testcase('n-good')).not.toMatch(/<failure/);
    expect(testcase('n-spaced')).not.toMatch(/<failure/);
    expect(testcase('n-leaf')).not.toMatch(/<failure/);
  });

  it('имени нет в отчёте — провал «не найден в отчёте node:test»', () => {
    expect(failureOf('n-lost')).toContain(
      'Тест «F-1 / F-2 > outer > renamed away» не найден в отчёте node:test по named.test.mjs (переименован?).',
    );
  });

  it('путь describe покрывает все тесты под ним, худший итог побеждает', () => {
    expect(failureOf('n-mixed')).toContain('inner-bad-boom');
    expect(testcase('n-clean')).not.toMatch(/<failure/);
  });

  it('описание, упавшее само (хук after) при зелёных детях, краснит кейс на его имя', () => {
    expect(failureOf('n-after')).toContain('after-boom');
  });

  it('кейс файла без testName судится по коду выхода всего файла', () => {
    expect(testcase('n-whole')).toMatch(/<failure/);
  });

  it('файл идёт один раз под node --test, а не по разу на кейс', () => {
    expect(stdout.match(/▶ node --test .*named\.test\.mjs/g)).toHaveLength(1);
    // Имя теста не уходит файлу аргументами: ни маской файлов, ни флагом.
    expect(stdout).not.toMatch(/named\.test\.mjs .*good one/);
  });
});

describe('junit-run: имя теста и итог файла node:test', () => {
  it('F-107: два теста с одним полным путём — худший решает, второй красный краснит кейс', () => {
    expect(failureOf('d-dup')).toContain('dup-second-boom');
    expect(failureOf('d-loop')).toContain('loop-second-boom');
  });

  it('F-172: упавший todo-тест — пропуск, как у node:test (файл зелёный), а не красный кейс', () => {
    expect(testcase('t-todo')).not.toMatch(/<failure/);
    expect(testcase('t-todo')).toMatch(/<skipped/);
    expect(testcase('t-ok')).not.toMatch(/<failure|<skipped/);
  });

  it('F-441: провал файла вне тестов (код выхода) краснит и кейс на зелёный тест файла', () => {
    expect(failureOf('o-fine')).toContain('Файл завершился провалом');
  });

  it('F-446: упавший хук называет себя и у родителя, и у отменённого ребёнка', () => {
    expect(failureOf('h-parent')).toContain('before-hook-boom');
    expect(failureOf('h-child')).toContain('before-hook-boom');
  });

  it('F-440: отчёт раннера убитого прогона убирается, отчёт живого процесса остаётся', () => {
    expect(existsSync(join(root, 'out', DEAD_PID_REPORT))).toBe(false);
    expect(existsSync(join(root, 'out', LIVE_PID_REPORT))).toBe(true);
  });
});

describe('junit-run: файл node:test с самозапуском', () => {
  it('тесты вложенного раннера доходят до отчёта: зелёный проходит, красный падает своей причиной', () => {
    expect(testcase('r-ok')).not.toMatch(/<failure/);
    expect(testcase('r-ok')).not.toBe('');
    expect(failureOf('r-bad')).toContain('inner-broken-boom');
  });

  it('файл, не загрузившийся вовсе, красит свои кейсы и называет причину загрузки', () => {
    expect(failureOf('b-1')).toContain('Файл завершился провалом');
    expect(failureOf('b-1')).toContain('load-boom');
  });
});
