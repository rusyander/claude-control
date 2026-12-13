import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * @covers tools/qa/junit-run.mjs
 *
 * Настоящий `tools/qa/junit-run.mjs` над каталогами-наборами без vitest: каждый тест под
 * `tools/` — `node:test` (`*.test.mjs`), и кейс-набор `tools/` падал «Нет vitest.config.* над
 * tools/» (прогон b753920a), хотя тесты зелёные. Каталог без vitest.config.* теперь гонит файлы,
 * которыми владеет, через `node --test`: по `<testcase>` на файл, путь файла в classname.
 */
const JUNIT_RUN = resolve(__dirname, '../../../../../../tools/qa/junit-run.mjs');

const automated = (id: string, file: string) => ({
  id,
  type: 'case',
  title: id,
  automation: { status: 'automated', file },
});

const PASSING = "import { it } from 'node:test';\nit('fine', () => {});\n";
/** Первый провал — «breaks here», второй — «breaks again»: в сообщение идёт первый. */
const FAILING = [
  "import { describe, it } from 'node:test';",
  "import assert from 'node:assert/strict';",
  "describe('grp', () => {",
  "  it('good one', () => {});",
  "  it('breaks here', () => assert.equal(1, 2));",
  "  it('breaks again', () => { throw new Error('second boom'); });",
  '});',
  '',
].join('\n');
/** Самозапуск, как у `tools/qa/proof/delegation.test.mjs`: вложенный раннер печатает TAP в stdout. */
const RESPAWN = [
  "import { spawnSync } from 'node:child_process';",
  "import { fileURLToPath } from 'node:url';",
  'if (!process.env.INNER) {',
  "  const r = spawnSync(process.execPath, ['--test', fileURLToPath(import.meta.url)], {",
  "    stdio: 'inherit',",
  "    env: { ...process.env, INNER: '1', NODE_TEST_CONTEXT: undefined },",
  '  });',
  '  process.exit(r.status ?? 1);',
  '}',
  "const { it } = await import('node:test');",
  "it('inner fails', () => { throw new Error('inner boom'); });",
  '',
].join('\n');
const HANGING =
  "import { it } from 'node:test';\nit('never ends', () => new Promise(() => setInterval(() => {}, 1000)));\n";

let root: string;
let server: Server | undefined;

function put(file: string, text: string): void {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), text);
}

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
  report: string;
}

/** Асинхронно: заглушка стенда живёт в этом же процессе и должна отвечать, пока идёт прогон. */
function junitRun(name: string, entries: string[], extra: string[] = [], env = {}): Promise<Run> {
  const out = join(root, 'out', `${name}.xml`);
  const childEnv: NodeJS.ProcessEnv = { ...process.env, NODE_OPTIONS: '', ...env };
  delete childEnv.JUNIT_RUN_HEALTH;
  if (!('AGENTDECK_TEST_CASES' in env)) delete childEnv.AGENTDECK_TEST_CASES;
  return new Promise((done, fail) => {
    const child = spawn(
      process.execPath,
      [JUNIT_RUN, '--project', root, '--out', out, ...extra, ...entries],
      { cwd: root, env: childEnv, windowsHide: true },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.on('error', fail);
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('close', (status) => {
      // Отказ до запуска (код 2) отчёта не пишет.
      const report = existsSync(out) ? readFileSync(out, 'utf8') : '';
      done({ status, stdout, stderr, report });
    });
  });
}

/** `<testcase classname="pkg/a.test.mjs" …>…</testcase>` — записи отчёта по файлу. */
function records(run: Run, file: string): string[] {
  return (
    run.report.match(new RegExp(`<testcase classname="${file}"[^>]*>[\\s\\S]*?</testcase>`, 'g')) ??
    []
  );
}

let both: Run;
let ownOnly: Run;
let respawn: Run;
let empty: Run;
let foreign: Run;
let hang: Run;
let healthy: Run;
let halted: Run;
let badJobs: Run;
let healthHits = 0;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'junit-run-node-dirs-'));
  put('package.json', '{"private":true,"type":"module"}\n');
  put('pkg/ok.test.mjs', PASSING);
  put('pkg/sub/bad.test.mjs', FAILING);
  put('respawn/inner.test.mjs', RESPAWN);
  put('respawn/crash.test.mjs', "throw new Error('top-level crash');\n");
  put('empty/readme.md', 'no tests here\n');
  put('foreign/x.test.ts', "import { it } from 'vitest';\nit('x', () => {});\n");
  put('foreign/y.test.mjs', PASSING);
  put('hang/stuck.test.mjs', HANGING);
  for (const n of [1, 2, 3, 4]) put(`stop/f${n}.test.mjs`, FAILING);
  put('.agent/tests/h.tests.json', JSON.stringify({ id: 'h', cases: [automated('h-1', 'stop/')] }));
  put(
    '.agent/tests/g.tests.json',
    JSON.stringify({
      id: 'g',
      cases: [
        automated('g-1', 'pkg/'),
        automated('g-2', 'pkg/sub/'),
        automated('g-3', 'respawn/'),
        automated('g-4', 'empty/'),
        automated('g-5', 'foreign/'),
        automated('g-6', 'hang/'),
      ],
    }),
  );

  [both, ownOnly, respawn, empty, foreign, hang] = await Promise.all([
    junitRun('both', ['pkg/', 'pkg/sub/']),
    // Выбран один родитель: файл вложенного набора принадлежит своему хозяину и сюда не попадает.
    junitRun('own', ['pkg/'], [], { AGENTDECK_TEST_CASES: 'g:g-1' }),
    junitRun('respawn', ['respawn/']),
    junitRun('empty', ['empty/']),
    junitRun('foreign', ['foreign/']),
    junitRun('hang', ['hang/'], ['--timeout-min', '0.05']),
  ]);
  // Один поток: файлы каталога идут по одному, предел провалов встаёт внутри каталога (F-444).
  halted = await junitRun('halted', ['stop/'], ['--max-failures', '1'], {
    JUNIT_RUN_NODE_TEST_JOBS: '1',
    AGENTDECK_TEST_CASES: 'h:h-1',
  });
  // F-445: ноль потоков — отказ до запуска, а не тихое «без предела».
  badJobs = await junitRun('badjobs', ['pkg/'], [], { JUNIT_RUN_NODE_TEST_JOBS: '0' });

  server = createServer((_req, res) => {
    healthHits += 1;
    res.writeHead(200).end();
  });
  await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  healthy = await junitRun('healthy', ['pkg/'], ['--health', url], {
    AGENTDECK_TEST_CASES: 'g:g-1',
  });
}, 400_000);

afterAll(async () => {
  await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 });
});

describe('junit-run: каталог без vitest.config.* гонит node:test', () => {
  it('больше не отказывает «Нет vitest.config.*» над каталогом', () => {
    expect(both.report).not.toContain('Нет vitest.config');
    expect(both.stdout).toContain('▶ node --test');
  });

  it('родитель и вложенный набор в одном вызове: каждый файл идёт ровно раз', () => {
    expect(both.stdout.match(/▶ node --test pkg\/ok\.test\.mjs/g)).toHaveLength(1);
    expect(both.stdout.match(/▶ node --test pkg\/sub\/bad\.test\.mjs/g)).toHaveLength(1);
    expect(records(both, 'pkg/ok.test.mjs')).toHaveLength(1);
    expect(records(both, 'pkg/sub/bad.test.mjs')).toHaveLength(1);
  });

  it('зелёный файл — зелёный testcase, красный — failure с первой строкой провала', () => {
    expect(records(both, 'pkg/ok.test.mjs')[0]).not.toMatch(/<failure|<skipped/);
    const bad = records(both, 'pkg/sub/bad.test.mjs')[0] ?? '';
    expect(bad).toContain('<failure message="not ok 2 - breaks here"');
    expect(bad).not.toContain('Код выхода');
    expect(both.status).toBe(1);
  });

  it('выбран один родитель: файл вложенного набора не его, не запускается и не в отчёте', () => {
    expect(records(ownOnly, 'pkg/ok.test.mjs')).toHaveLength(1);
    expect(ownOnly.report).not.toContain('bad.test.mjs');
    expect(ownOnly.stdout).not.toContain('bad.test.mjs');
    expect(ownOnly.status).toBe(0);
  });

  it('файл с самозапуском: провал вложенного раннера назван по имени теста', () => {
    const inner = records(respawn, 'respawn/inner.test.mjs')[0] ?? '';
    expect(inner).toContain('<failure message="not ok 1 - inner fails"');
    expect(respawn.status).toBe(1);
  });

  it('файл падает до первого теста: в сообщении ошибка файла, а не безымянное «test failed»', () => {
    const crash = records(respawn, 'respawn/crash.test.mjs')[0] ?? '';
    expect(crash).toContain('<failure message="Error: top-level crash"');
  });

  it('каталог без своих файлов тестов — провал с причиной, а не молчаливый зелёный', () => {
    expect(empty.report).toContain('<failure message="В каталоге empty/ нет файлов тестов');
    expect(empty.status).toBe(1);
  });

  it('файл теста не на node:test без vitest — провал, остальные файлы каталога идут', () => {
    expect(records(foreign, 'foreign/x.test.ts')[0]).toContain(
      '<failure message="Нет vitest.config',
    );
    expect(records(foreign, 'foreign/y.test.mjs')[0]).not.toContain('<failure');
    expect(foreign.status).toBe(1);
  });

  it('--timeout-min снимает зависший файл: провал «Таймаут», прогон не висит', () => {
    expect(records(hang, 'hang/stuck.test.mjs')[0]).toContain('<failure message="Таймаут. ');
    expect(hang.status).toBe(1);
  });

  it('F-444: --max-failures останавливает файлы того же каталога, не только следующие входы', () => {
    expect(halted.stdout.match(/▶ node --test stop\/f\d\.test\.mjs/g)).toHaveLength(1);
    expect(halted.stdout).toContain('не запускалось после предела провалов 3');
  });

  it('F-445: JUNIT_RUN_NODE_TEST_JOBS=0 — отказ с кодом 2 и названием переменной', () => {
    expect(badJobs.status).toBe(2);
    expect(badJobs.stderr).toContain('JUNIT_RUN_NODE_TEST_JOBS');
  });

  it('--health: стенд отвечает — файлы идут как обычно, адрес опрашивается', () => {
    expect(records(healthy, 'pkg/ok.test.mjs')[0]).not.toContain('<failure');
    expect(healthy.status).toBe(0);
    expect(healthHits).toBeGreaterThan(0);
  });
});
