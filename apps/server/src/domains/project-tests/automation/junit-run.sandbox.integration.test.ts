import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { osTempRoots } from '../../../routes/chat/human-only/throwaway-stand.ts';

/**
 * Настоящий `tools/qa/junit-run.mjs` над скриптами-проверками во временном проекте: у каждой
 * проверки свой temp, и он уходит при любом её исходе. До 18.11 проверка жила в TEMP запустившего,
 * а снятие по таймауту было `child.kill()` — на Windows TerminateProcess одной проверки: ни её
 * `finally`, ни `exit` не исполнялись, внуки (панель, ядро стенда) жили сиротами, а каталоги
 * `cc-*` оставались в temp учётной записи навсегда (403 к 18.11).
 *
 * `JUNIT_SRC` — запускатель под проверкой (прежний код для «красного до»).
 */
const JUNIT_RUN = process.env.JUNIT_SRC
  ? resolve(process.env.JUNIT_SRC)
  : resolve(__dirname, '../../../../../../tools/qa/junit-run.mjs');

/**
 * `quick` — пишет файл в свой `os.tmpdir()` и выходит с 0; `hang` — то же, плюс отвязанный внук (как
 * хост сессий ядра стенда), и висит до таймаута. Отвязанный — потому что обычного внука на Windows
 * и так уносит задание libuv (KILL_ON_JOB_CLOSE) вместе с проверкой; переживает её только
 * `detached`. Что видела проверка — в `info-<режим>.json` в корне проекта.
 */
const SCRIPT = `import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const mode = process.argv[2];
const dir = tmpdir();
writeFileSync(join(dir, 'made-by-check-' + mode + '.txt'), 'x');
const info = { dir, marked: existsSync(join(dir, '.stand-owner.json')) };
if (mode === 'hang') {
  const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  grandchild.unref();
  info.grandchild = grandchild.pid;
}
writeFileSync(join(process.cwd(), 'info-' + mode + '.json'), JSON.stringify(info));
if (mode === 'hang') setInterval(() => {}, 1000);
else process.exit(0);
`;

const scripted = (id: string, testName: string) => ({
  id,
  type: 'case',
  title: id,
  automation: { status: 'automated', file: 'check.mjs', testName },
});

interface Info {
  dir: string;
  marked: boolean;
  grandchild?: number;
}

let root: string;
let report: string;
let quick: Info;
let hang: Info;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'junit-run-sandbox-'));
  writeFileSync(join(root, 'package.json'), '{"private":true,"type":"module"}\n');
  writeFileSync(join(root, 'check.mjs'), SCRIPT);
  mkdirSync(join(root, '.agent', 'tests'), { recursive: true });
  writeFileSync(
    join(root, '.agent', 'tests', 'g.tests.json'),
    JSON.stringify({ id: 'g', cases: [scripted('g-1', 'quick'), scripted('g-2', 'hang')] }),
  );
  const out = join(root, 'out', 'junit.xml');
  const inherited: NodeJS.ProcessEnv = { ...process.env, NODE_OPTIONS: '' };
  delete inherited.AGENTDECK_TEST_CASES;
  // 0.25 мин = 15 с: `quick` укладывается с запасом и на нагруженной машине, `hang` — никогда.
  spawnSync(
    process.execPath,
    [JUNIT_RUN, '--project', root, '--out', out, '--timeout-min', '0.25', 'check.mjs'],
    { cwd: root, encoding: 'utf8', timeout: 120_000, env: inherited },
  );
  report = readFileSync(out, 'utf8');
  quick = JSON.parse(readFileSync(join(root, 'info-quick.json'), 'utf8')) as Info;
  hang = JSON.parse(readFileSync(join(root, 'info-hang.json'), 'utf8')) as Info;
}, 150_000);

afterAll(() => {
  // Прежний код (красный прогон): внук жив, файлы проверки — в общем TEMP.
  if (hang?.grandchild && alive(hang.grandchild)) process.kill(hang.grandchild);
  for (const info of [quick, hang]) {
    if (!info) continue;
    for (const mode of ['quick', 'hang']) {
      rmSync(join(info.dir, `made-by-check-${mode}.txt`), { force: true });
    }
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function testcase(id: string) {
  return report.match(
    new RegExp(
      `<testcase [^>]*name="\\[${id}\\][^>]*>[\\s\\S]*?</testcase>|<testcase [^>]*name="\\[${id}\\][^>]*/>`,
    ),
  )?.[0];
}

/**
 * Путь внутри корня temp ОС. Не «прямо в корне»: `osTempBase` берёт свой TEMP проверяющего, если он
 * сам внутри корня, — а набор сервера всегда идёт со своим `vt-*` (vitest.temp-sandbox.ts).
 */
const insideDir = (path: string, root: string) => {
  const norm = (value: string) => {
    const plain = resolve(value).replace(/[\\/]+$/, '');
    return process.platform === 'win32' ? plain.toLowerCase() : plain;
  };
  return norm(path).startsWith(`${norm(root)}${sep}`);
};

describe('junit-run: each check runs in its own temp that leaves with every outcome', () => {
  it('a check gets a marked cc-qa-* temp under the OS account temp, removed after it exits', () => {
    expect(basename(quick.dir)).toMatch(/^cc-qa-/);
    expect(
      osTempRoots().some((r) => insideDir(quick.dir, r)),
      quick.dir,
    ).toBe(true);
    expect(quick.marked).toBe(true);
    expect(existsSync(quick.dir)).toBe(false);
    expect(testcase('g-1')).toBeDefined();
    expect(testcase('g-1')).not.toMatch(/<failure/);
  });

  it('a check killed by the timeout: its process tree is gone and its temp removed', async () => {
    expect(testcase('g-2')).toMatch(/<failure/);
    // TerminateProcess асинхронен: процесс уходит из таблицы не мгновенно.
    for (let i = 0; i < 20 && alive(hang.grandchild!); i += 1) {
      await new Promise((done) => setTimeout(done, 250));
    }
    expect(alive(hang.grandchild!)).toBe(false);
    expect(basename(hang.dir)).toMatch(/^cc-qa-/);
    expect(existsSync(hang.dir)).toBe(false);
  });
});
