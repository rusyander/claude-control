import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Настоящий `tools/qa/junit-run.mjs` над настоящим vitest во временном проекте: файлы одного пакета
 * идут одним вызовом vitest, а не вызовом на файл. 19.11.2026 прогон 1 030 отставших файлов шёл
 * 2,4 ч: ~7 с из ~8 с на файл стоил старт vitest. Пачка не должна размывать вердикт: каждый файл
 * и каждый кейс судится по своим тестам, живой файл идёт своим окружением, `--max-failures`
 * считает провалы пачки.
 */
// `JUNIT_RUN_UNDER_TEST` — копия запускателя рядом с ним (мутант, прежняя версия): дерево, в котором
// идут чужие прогоны, мутировать нельзя, а тест должен уметь покраснеть на копии.
const JUNIT_RUN =
  process.env.JUNIT_RUN_UNDER_TEST ??
  resolve(__dirname, '../../../../../../tools/qa/junit-run.mjs');
/** node_modules пакета целиком: `npx vitest` запускателя ищет свой .bin. */
const MODULES = resolve(__dirname, '../../../../node_modules');

/**
 * Конфиг читается в главном процессе vitest: его pid в окружении доходит до каждого теста, и
 * одинаковая метка у двух файлов = один вызов vitest, при любом пуле. `ghost.test.ts` исключён —
 * файл есть, в пачку идёт, а тестов в отчёте у него не будет.
 */
const CONFIG = `process.env.RUN_MARK = String(process.pid);
export default { test: { exclude: ['**/node_modules/**', '**/ghost.test.ts'] } };
`;

/**
 * Тест пишет метку своего вызова vitest и сверяет окружение: обычный файл должен видеть замок
 * журнала, который дал запускателю тест (`probe`), живой — снятым (`liveEnv`).
 */
const marking = (name: string, lock: string) => `import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
it('окружение ${name}', () => {
  writeFileSync(join(process.env.JUNIT_BATCH_MARKS, '${name}.txt'), process.env.RUN_MARK ?? '');
  expect(process.env.AGENTDECK_VERIFY_LEDGER_LOCK).toBe(${JSON.stringify(lock)});
});
`;

const FILES = {
  'a.test.ts': `${marking('a', 'probe')}it('ok a', () => {});
it('red a', () => expect(1).toBe(2));
`,
  'b.test.ts': `${marking('b', 'probe')}import { describe } from 'vitest';
describe('блок b', () => {
  it('ok b', () => {});
});
`,
  'ghost.test.ts': `import { it } from 'vitest';\nit('призрак', () => {});\n`,
  'stand.live.test.ts': marking('live', ''),
};

const automated = (id: string, file: string, testName?: string) => ({
  id,
  type: 'case',
  title: id,
  automation: { status: 'automated', file: `pkg/${file}`, ...(testName ? { testName } : {}) },
});

let root: string;
let marks: string;
let batched: { stdout: string; report: string };
let halted: { stdout: string; report: string };

function junitRun(out: string, files: string[], extra: string[] = [], env: NodeJS.ProcessEnv = {}) {
  const clean: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_OPTIONS: '',
    AGENTDECK_VERIFY_LEDGER_LOCK: 'probe',
    JUNIT_BATCH_MARKS: marks,
    ...env,
  };
  for (const key of ['AGENTDECK_TEST_CASES', 'AGENTDECK_TEST_FILES', 'JUNIT_RUN_HEALTH'])
    delete clean[key];
  if (!('JUNIT_RUN_MAX_FAILURES' in env)) delete clean.JUNIT_RUN_MAX_FAILURES;
  if (!('JUNIT_RUN_VITEST_CHUNK' in env)) delete clean.JUNIT_RUN_VITEST_CHUNK;
  const run = spawnSync(
    process.execPath,
    [JUNIT_RUN, '--project', root, '--out', out, ...extra, ...files.map((file) => `pkg/${file}`)],
    { cwd: root, encoding: 'utf8', timeout: 120_000, env: clean },
  );
  return {
    stdout: `${run.stdout ?? ''}${run.stderr ?? ''}`,
    report: existsSync(out) ? readFileSync(out, 'utf8') : '',
  };
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'junit-run-batch-'));
  marks = join(root, 'marks');
  mkdirSync(marks);
  symlinkSync(MODULES, join(root, 'node_modules'), 'junction');
  writeFileSync(join(root, 'package.json'), '{"private":true,"type":"module"}\n');
  mkdirSync(join(root, 'pkg'));
  writeFileSync(join(root, 'pkg', 'vitest.config.mjs'), CONFIG);
  for (const [name, body] of Object.entries(FILES)) writeFileSync(join(root, 'pkg', name), body);
  mkdirSync(join(root, '.agent', 'tests'), { recursive: true });
  writeFileSync(
    join(root, '.agent', 'tests', 'g.tests.json'),
    JSON.stringify({
      id: 'g',
      cases: [
        automated('g-a', 'a.test.ts'),
        automated('g-a-ok', 'a.test.ts', 'ok a'),
        automated('g-b', 'b.test.ts'),
        automated('g-b-block', 'b.test.ts', 'блок b'),
        automated('g-b-lost', 'b.test.ts', 'нет такого'),
        automated('g-ghost', 'ghost.test.ts'),
        automated('g-live', 'stand.live.test.ts'),
      ],
    }),
  );
  batched = junitRun(join(root, 'out', 'batch.xml'), Object.keys(FILES));
  // Пачка в один файл и предел в один провал: красный `a` останавливает прогон до `b`.
  halted = junitRun(
    join(root, 'out', 'halted.xml'),
    ['a.test.ts', 'b.test.ts'],
    ['--max-failures', '1'],
    // Метки второго прогона — в свою папку: иначе `a` перезаписал бы метку пачки первого.
    { JUNIT_RUN_VITEST_CHUNK: '1', JUNIT_BATCH_MARKS: mkdtempSync(join(root, 'marks-halted-')) },
  );
}, 240_000);

afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

/** `<testcase>` кейса по его `[id]` в имени. */
function testcase(id: string, xml = batched.report) {
  return xml.match(new RegExp(`<testcase [^>]*name="\\[${id}\\][^>]*>[\\s\\S]*?</testcase>`))?.[0];
}

const mark = (name: string) => readFileSync(join(marks, `${name}.txt`), 'utf8');

describe('junit-run: файлы vitest одного пакета — пачкой', () => {
  it('обычные файлы пакета — один вызов vitest, живой — свой: два заголовка, общая метка у a и b', () => {
    expect(batched.stdout.match(/▶ vitest/g) ?? [], batched.stdout).toHaveLength(2);
    expect(batched.stdout).toContain('▶ vitest файлов: 3 (в pkg)');
    expect(batched.stdout).toContain('▶ vitest stand.live.test.ts (в pkg, живые)');
    expect(mark('a')).not.toBe('');
    expect(mark('a')).toBe(mark('b'));
    expect(mark('live')).not.toBe(mark('a'));
  });

  it('окружение не смешано: обычные видят замок журнала, живой — снятый', () => {
    for (const id of ['g-a-ok', 'g-b', 'g-live'])
      expect(testcase(id), id).not.toContain('<failure');
    expect(testcase('g-a')).not.toContain('окружение a');
  });

  it('красный тест файла a красит только кейс a; кейс на зелёный тест того же файла зелёный', () => {
    expect(testcase('g-a')).toContain('<failure');
    expect(testcase('g-a')).toContain('red a');
    expect(testcase('g-a-ok')).not.toContain('<failure');
    expect(testcase('g-b')).not.toContain('<failure');
    expect(testcase('g-b-block')).not.toContain('<failure');
  });

  it('кейс, чьего теста нет в отчёте, проваливается один — с причиной «не найден»', () => {
    expect(testcase('g-b-lost')).toContain(
      '<failure message="Тест «нет такого» не найден в отчёте vitest по pkg/b.test.ts',
    );
  });

  it('файл пачки без единого теста в отчёте — провал только этого файла', () => {
    expect(testcase('g-ghost')).toContain(
      '<failure message="В отчёте vitest нет ни одного теста pkg/ghost.test.ts',
    );
    expect(testcase('g-live')).not.toContain('<failure');
  });

  it('у каждого файла свой testsuite с прежним именем, тесты — с путём своего файла', () => {
    for (const file of Object.keys(FILES))
      expect(batched.report).toContain(`<testsuite name="pkg/${file}"`);
    expect(batched.stdout).toContain('pkg/a.test.ts: тестов в файле 3, провалов 1');
    expect(batched.stdout).toContain('pkg/ghost.test.ts: тестов в файле 0');
  });

  it('--max-failures считает провалы пачки и останавливает прогон между пачками', () => {
    expect(halted.stdout.match(/▶ vitest/g) ?? [], halted.stdout).toHaveLength(1);
    expect(testcase('g-a', halted.report)).toContain('<failure');
    expect(testcase('g-b', halted.report)).toContain('<skipped message="Не запускался');
  });
});
