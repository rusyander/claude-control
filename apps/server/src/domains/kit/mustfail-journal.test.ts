import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { builtinKitDir } from './service.ts';

/**
 * Журнал сбоя `tools/mustfail.mjs` набора. На Windows rename поверх файла, который кто-то держит
 * открытым (сторож мутаций набора тестов читает журналы, второй прогон, антивирус), падает с EPERM —
 * прогон рушился посреди работы и оставлял `journal-<pid>.json.tmp`. Теперь rename повторяется,
 * окончательный отказ называет журнал и копии оригиналов, а `.tmp` мёртвого прогона убирается при
 * старте. Доказательство — CLI над одноразовым репозиторием, без моков; удержание журнала — PowerShell
 * без share-delete, поэтому проверки удержания только на Windows.
 */

// AGENTDECK_KIT_UNDER_TEST — копия набора для прогона «красный до» против старого кода; без неё — встроенный.
const MUSTFAIL = join(
  process.env.AGENTDECK_KIT_UNDER_TEST || builtinKitDir(),
  'tools',
  'mustfail.mjs',
);
const WORK = 'module.exports = () => 2; // uncommitted work\n';
const repos: string[] = [];
afterAll(() => {
  for (const d of repos) rmSync(d, { recursive: true, force: true });
});

function repo() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kit-mustfail-journal-')));
  repos.push(dir);
  const git = (...a: string[]) =>
    spawnSync(
      'git',
      [
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@t',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'core.autocrlf=false',
        ...a,
      ],
      { cwd: dir, encoding: 'utf8' },
    );
  const write = (rel: string, text: string) => writeFileSync(join(dir, rel), text);
  git('init', '-q', '-b', 'work');
  for (const f of ['a.js', 'b.js']) write(f, 'module.exports = () => 1;\n');
  write('.gitignore', 'runs.log\nhold.req\nheld.flag\nfreed.flag\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  for (const f of ['a.js', 'b.js']) write(f, WORK);
  const intact = () => ['a.js', 'b.js'].every((f) => readFileSync(join(dir, f), 'utf8') === WORK);
  const state = join(dir, '.git', 'mustfail');
  const left = () =>
    existsSync(state) ? readdirSync(state).filter((n) => /^journal-/.test(n)) : [];
  return { dir, write, intact, state, left };
}

const run = (dir: string, ...args: string[]) => {
  const r = spawnSync(process.execPath, [MUSTFAIL, '--cwd', dir, ...args], { encoding: 'utf8' });
  return { status: r.status, out: (r.stdout || '') + (r.stderr || '') };
};
const row = (out: string, file: string) =>
  out.split('\n').find((l) => l.startsWith(`| ${file}`)) ?? '';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Проверка: на первом откаченном файле просит удержать журнал прогона и ждёт, пока его держат;
// откаченный файл — красный, так что следующий откат прогон журналирует уже в удержанный файл.
const HOLD_CHECK =
  `const fs = require('fs'), path = require('path');\n` +
  `const reverted = fs.readFileSync(path.join(__dirname, process.argv[2]), 'utf8') === 'module.exports = () => 1;\\n';\n` +
  `const req = path.join(__dirname, 'hold.req'), held = path.join(__dirname, 'held.flag');\n` +
  `if (reverted && !fs.existsSync(req)) {\n` +
  `  fs.writeFileSync(req, path.join(__dirname, '.git', 'mustfail', 'journal-' + process.env.MUSTFAIL_PID + '.json'));\n` +
  `  for (const until = Date.now() + 30000; !fs.existsSync(held) && Date.now() < until; ) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);\n` +
  `}\nprocess.exit(reverted ? 1 : 0);\n`;

/** Прогон асинхронно; когда проверка попросит, журнал держит PowerShell `ms` миллисекунд. */
async function runHolding(dir: string, ms: number, ...args: string[]) {
  const child = spawn(process.execPath, [MUSTFAIL, '--cwd', dir, ...args], { windowsHide: true });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  let done = false;
  const exited = new Promise<number | null>((res) =>
    child.on('exit', (code) => {
      done = true;
      res(code);
    }),
  );
  const req = join(dir, 'hold.req');
  while (!done && !existsSync(req)) await sleep(25);
  let holder: ReturnType<typeof spawn> | null = null;
  if (existsSync(req)) {
    const journal = readFileSync(req, 'utf8');
    const held = join(dir, 'held.flag');
    const freed = join(dir, 'freed.flag');
    const ps =
      `$f=[IO.File]::Open('${journal}','Open','Read','Read'); Set-Content -LiteralPath '${held}' -Value held; ` +
      `Start-Sleep -Milliseconds ${ms}; $f.Close(); Set-Content -LiteralPath '${freed}' -Value freed`;
    holder = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      stdio: 'ignore',
      windowsHide: true,
    });
  }
  const status = await exited;
  if (holder && holder.exitCode === null) await new Promise((res) => holder.on('exit', res));
  return { status, out };
}

describe('mustfail набора: журнал сбоя под чужим дескриптором', () => {
  it.runIf(process.platform === 'win32')(
    'журнал удержан короче окна повторов — прогон доходит до конца, дерево цело, журнала не осталось',
    async () => {
      const r = repo();
      r.write('hold.cjs', HOLD_CHECK);
      const v = await runHolding(
        r.dir,
        400,
        '--cmd',
        'node hold.cjs {file}',
        '--files',
        'a.js,b.js',
      );
      expect(existsSync(join(r.dir, 'held.flag')) && existsSync(join(r.dir, 'freed.flag'))).toBe(
        true,
      );
      expect(v.status, v.out.slice(-600)).toBe(0);
      expect(row(v.out, 'a.js')).toMatch(/RED/);
      expect(row(v.out, 'b.js')).toMatch(/RED/);
      expect(r.intact()).toBe(true);
      expect(r.left()).toEqual([]);
    },
    60_000,
  );

  it.runIf(process.platform === 'win32')(
    'журнал удержан дольше окна повторов — отказ называет журнал и копии, дерево цело, .tmp не остался',
    async () => {
      const r = repo();
      r.write('hold.cjs', HOLD_CHECK);
      const v = await runHolding(
        r.dir,
        4000,
        '--cmd',
        'node hold.cjs {file}',
        '--files',
        'a.js,b.js',
      );
      expect(existsSync(join(r.dir, 'freed.flag'))).toBe(true);
      expect(v.status).not.toBe(0);
      expect(v.out).toMatch(/could not update the crash journal .*journal-\d+\.json/);
      expect(v.out).toMatch(/originals of every file touched so far are in /);
      expect(r.intact()).toBe(true);
      expect(r.left().some((n) => n.endsWith('.tmp'))).toBe(false);
      const rec = run(r.dir, '--recover');
      expect(rec.status, rec.out.slice(-400)).toBe(0);
      expect(r.left()).toEqual([]);
      expect(r.intact()).toBe(true);
    },
    60_000,
  );

  it('.tmp журнала мёртвого прогона убирается при старте, .tmp живого pid остаётся', () => {
    const r = repo();
    mkdirSync(r.state, { recursive: true });
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    writeFileSync(join(r.state, `journal-${dead}.json.tmp`), '{"pid":1,"files":{}}');
    writeFileSync(join(r.state, `journal-${process.pid}.json.tmp`), '{"pid":1,"files":{}}');
    const v = run(r.dir, '--recover');
    expect(v.status, v.out.slice(-400)).toBe(0);
    expect(existsSync(join(r.state, `journal-${dead}.json.tmp`))).toBe(false);
    expect(existsSync(join(r.state, `journal-${process.pid}.json.tmp`))).toBe(true);
  });
});
