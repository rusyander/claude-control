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
 * Настоящий `tools/qa/junit-run.mjs` во временном проекте, где тест файла и тест каталога висят
 * дольше предела. 18.11 весь пакет ядра упёрся в предел 45 мин: `spawnSync` снял одну оболочку,
 * npx и vitest жили дальше сиротами, а пустой отчёт, который JUnit-репортёр открывает на старте,
 * лёг тремя наборами «в отчёте нет ни одного теста каталога» — причина ложная, время не названо.
 * Каждый висящий тест пишет номер своего процесса vitest: после возврата запускателя его быть не должно.
 */
const JUNIT_RUN = resolve(__dirname, '../../../../../../tools/qa/junit-run.mjs');
/** node_modules пакета целиком: `npx vitest` запускателя ищет свой .bin. */
const MODULES = resolve(__dirname, '../../../../node_modules');
/** Предел запускателя в минутах для висящих тестов: дольше ждать нечего, они не кончатся. */
const LIMIT_MIN = 0.4;
/**
 * Предел для проходящего файла. Из воркера vitest npx выходит через 13–20 с после своего vitest (из
 * обычного node — через 1–2 с), а запускатель ждёт закрытия каналов, как ждал и прежний `spawnSync`.
 */
const OK_LIMIT_MIN = 1;

const hanging = (name: string) => `import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'vitest';
it('висит дольше предела', async () => {
  writeFileSync(join(process.env.JUNIT_TIMEOUT_PIDS, '${name}.pid'), String(process.pid));
  await new Promise(() => {});
}, 600_000);
`;

/**
 * globalSetup идёт в главном процессе vitest и читает его stdin до конца. Прежний `spawnSync` без входа
 * отдавал vitest закрытый stdin; асинхронный `spawn` по умолчанию держит канал открытым, и такое чтение
 * ждало бы до предела. Воркер теста свой stdin запускателя не видит — поэтому проверка здесь, а не в тесте.
 */
const READS_STDIN = `export default async function () {
  for await (const chunk of process.stdin) void chunk;
}
`;

const automated = (id: string, file: string) => ({
  id,
  type: 'case',
  title: id,
  automation: { status: 'automated', file },
});

let root: string;
let pids: string;
let run: ReturnType<typeof spawnSync>;
let report: string;
let okReport: string;

/** Запускатель на цели с пределом; возвращает процесс и его отчёт. */
function junitRun(out: string, limitMin: number, targets: string[]) {
  const result = spawnSync(
    process.execPath,
    [JUNIT_RUN, '--project', root, '--out', out, '--timeout-min', String(limitMin), ...targets],
    {
      cwd: root,
      encoding: 'utf8',
      timeout: 150_000,
      env: {
        ...process.env,
        NODE_OPTIONS: '',
        MUSTFAIL_PID: '',
        AGENTDECK_VERIFY_LEDGER: 'off',
        JUNIT_TIMEOUT_PIDS: pids,
      },
    },
  );
  return { result, report: readFileSync(out, 'utf8') };
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'junit-run-timeout-'));
  pids = join(root, 'pids');
  mkdirSync(pids);
  spawnSync('git', ['init', '-q'], { cwd: root });
  symlinkSync(MODULES, join(root, 'node_modules'), 'junction');
  writeFileSync(join(root, 'package.json'), '{"private":true,"type":"module"}\n');
  writeFileSync(
    join(root, 'vitest.config.mjs'),
    "export default { test: { globalSetup: './stdin-setup.mjs' } };\n",
  );
  writeFileSync(join(root, 'stdin-setup.mjs'), READS_STDIN);
  mkdirSync(join(root, 'suite'));
  writeFileSync(join(root, 'suite', 'a.test.ts'), hanging('dir'));
  writeFileSync(join(root, 'one.test.ts'), hanging('file'));
  writeFileSync(
    join(root, 'ok.test.ts'),
    "import { it } from 'vitest';\nit('проходит', () => {});\n",
  );
  mkdirSync(join(root, '.agent', 'tests'), { recursive: true });
  writeFileSync(
    join(root, '.agent', 'tests', 'g.tests.json'),
    JSON.stringify({
      id: 'g',
      cases: [
        automated('g-dir', 'suite/'),
        automated('g-file', 'one.test.ts'),
        automated('g-ok', 'ok.test.ts'),
      ],
    }),
  );
  ({ result: run, report } = junitRun(join(root, 'out', 'junit.xml'), LIMIT_MIN, [
    'suite/',
    'one.test.ts',
  ]));
  ({ report: okReport } = junitRun(join(root, 'out', 'ok.xml'), OK_LIMIT_MIN, ['ok.test.ts']));
}, 240_000);

afterAll(() => {
  // Красный прогон (старый запускатель) оставил бы висящие процессы — тест за собой их снимает.
  for (const name of ['dir', 'file']) {
    const pid = readPid(name);
    if (pid && alive(pid)) process.kill(pid);
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

function readPid(name: string) {
  const file = join(pids, `${name}.pid`);
  return existsSync(file) ? Number(readFileSync(file, 'utf8')) : undefined;
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Процесс снимается не мгновенно: ждём до 5 с, потом судим. */
async function goneWithin(pid: number) {
  for (let waited = 0; waited < 5_000 && alive(pid); waited += 100) {
    await new Promise((done) => setTimeout(done, 100));
  }
  return !alive(pid);
}

/** `<testcase>` кейса по его `[id]` в имени. */
function testcase(id: string, xml = report) {
  return xml.match(new RegExp(`<testcase [^>]*name="\\[${id}\\][^>]*>[\\s\\S]*?</testcase>`))?.[0];
}

describe('junit-run: vitest упёрся в предел', () => {
  it('кейс на каталог и кейс на файл — провал с причиной «Таймаут», а не «нет ни одного теста»', () => {
    for (const id of ['g-dir', 'g-file']) {
      const entry = testcase(id);
      expect(entry, id).toContain('<failure message="Таймаут: vitest шёл');
      expect(entry, id).toContain(`при пределе ${LIMIT_MIN} мин`);
      expect(entry, id).not.toContain('нет ни одного теста');
    }
    expect(String(run.stdout).match(/таймаут за \d+ с/g)).toHaveLength(2);
  });

  it('globalSetup, читающий stdin до конца, не держит прогон — vitest получает закрытый stdin, а не открытый канал', () => {
    const entry = testcase('g-ok', okReport);
    expect(entry).toBeDefined();
    expect(entry).not.toContain('<failure');
    expect(entry).not.toContain('<skipped');
  });

  it('процессов vitest обоих прогонов после возврата запускателя нет — дерево снято, а не одна оболочка', async () => {
    for (const name of ['dir', 'file']) {
      const pid = readPid(name);
      expect(pid, `${name}: висящий тест успел записать номер процесса`).toBeGreaterThan(0);
      expect(await goneWithin(pid!), `${name}: процесс ${pid} пережил предел`).toBe(true);
    }
  });
});
