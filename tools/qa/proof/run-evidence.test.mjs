/**
 * Улики прогона доказательства, которые стенд теряет или искажает: журнал ядра `core.jsonl`
 * копируется в каталог прогона до снятия стенда на любом выходе; сон машины (`clock.jump`) — в
 * run.json (`suspendedMs`, `awakeMs`); держатель «не спать» (Windows) — скрытый, по своему PID.
 *
 *   node --test tools/qa/proof/run-evidence.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  ES_CONTINUOUS_SYSTEM_REQUIRED,
  KEEP_AWAKE_HOLDER_ENV,
  holderAlive,
  keepAwakeArgs,
  keepAwakeLine,
  keepAwakeScript,
  keepAwakeSkip,
  pidAlive,
  startKeepAwake,
} from './keep-awake.mjs';
import { parseRunFlags, runMetaOf } from './pair.mjs';
import {
  CORE_LOG_FILE,
  keepCoreLog,
  machineSleepMs,
  proofStandOptions,
  readJournalFile,
  rowSleepMs,
  runEvidenceProblems,
  SLEEP_MIN_MS,
  sleepLine,
  sleepOfTree,
  sleepProblem,
  treeJournals,
} from './run-evidence.mjs';

const roots = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
function temp() {
  const d = mkdtempSync(join(tmpdir(), 'proof-evidence-'));
  roots.push(d);
  return d;
}
function write(path, text) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
}

const PARENT = '01a1df5c-81f2-7000-bab9-2b00f369829f';
const CHILD = '01a1df5c-9000-7000-8000-000000000001';
// Настоящие строки застоя цикла событий из прогонов этапа 13 (a2-dry-fix, a2-dry-fix3-mech-ceiling):
// 5,1 с, 11,9 с и худший виденный — 16,7 с. Сном они не считаются.
const STALLS = [
  '{"v":1,"seq":180,"at":1794748823471,"mono":84147.098,"bootId":"01a1df5c-78ad-7000-a615-72081227ede0","taskId":"01a1df5c-81f2-7000-bab9-2b00f369829f","kind":"clock.jump","actor":"core","data":{"wallDeltaMs":6119,"monoDeltaMs":6119,"suspendedMs":5119,"wallShiftMs":0}}',
  '{"v":1,"seq":186,"at":1794749465026,"mono":725702.677,"bootId":"01a1df5c-78ad-7000-a615-72081227ede0","taskId":"01a1df5c-81f2-7000-bab9-2b00f369829f","kind":"clock.jump","actor":"core","data":{"wallDeltaMs":12920,"monoDeltaMs":12921,"suspendedMs":11921,"wallShiftMs":-1}}',
  '{"v":1,"seq":179,"at":1794761434048,"mono":626197.845,"bootId":"01a1e014-a943-7000-9335-2f660662b4df","taskId":"01a1e014-b78d-7000-875f-3e3e09e85b22","kind":"clock.jump","actor":"core","data":{"wallDeltaMs":17672,"monoDeltaMs":17672,"suspendedMs":16672,"wallShiftMs":0}}',
].map((l) => JSON.parse(l));
// Сон прогона ts-l-01 (Windows, монотонные шли): 45681303 мс = 12,69 ч, строка той же формы.
const SLEEP_MS = 45_681_303;
const sleepRow = (taskId, seq) => ({
  v: 1,
  seq,
  at: 1794048619000,
  mono: 61_000_000,
  bootId: '01a1c615-02d7-7000-9705-4cd0514e89fc',
  taskId,
  kind: 'clock.jump',
  actor: 'core',
  data: {
    wallDeltaMs: SLEEP_MS + 1000,
    monoDeltaMs: SLEEP_MS + 1000,
    suspendedMs: SLEEP_MS,
    wallShiftMs: 0,
  },
});
const created = (taskId, parentTaskId = null) => ({
  v: 1,
  seq: 1,
  taskId,
  kind: 'task.created',
  data: { ...(parentTaskId ? { parentTaskId } : {}), repos: [] },
});
const jsonl = (lines) => `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`;

describe('proof run evidence: machine sleep from the clock.jump journal rows', () => {
  it('event-loop stalls up to 16.7 s are not sleep; the 12.7 h suspension is; the threshold is one minute', () => {
    assert.equal(SLEEP_MIN_MS, 60_000);
    for (const s of STALLS) assert.equal(rowSleepMs(s), 0, JSON.stringify(s.data));
    assert.equal(rowSleepMs(sleepRow(PARENT, 9)), SLEEP_MS);
    // Граница: ровно минута — сон, на 1 мс меньше — застой.
    const at = (ms) => ({ kind: 'clock.jump', data: { suspendedMs: ms, wallShiftMs: 0 } });
    assert.equal(rowSleepMs(at(60_000)), 60_000);
    assert.equal(rowSleepMs(at(59_999)), 0);
    // Linux/macOS: монотонные спят вместе с машиной, сон — только сдвигом стенных; назад — не сон.
    const shift = (ms) => ({ kind: 'clock.jump', data: { suspendedMs: 0, wallShiftMs: ms } });
    assert.equal(rowSleepMs(shift(3_600_000), SLEEP_MIN_MS, 'linux'), 3_600_000);
    assert.equal(rowSleepMs(shift(3_600_000), SLEEP_MIN_MS, 'darwin'), 3_600_000);
    assert.equal(rowSleepMs(shift(-3_600_000), SLEEP_MIN_MS, 'linux'), 0);
    // F-83: на Windows монотонные идут во сне, так что сдвиг стенных вперёд — перевод часов, не сон.
    assert.equal(rowSleepMs(shift(3_600_000), SLEEP_MIN_MS, 'win32'), 0);
    assert.equal(machineSleepMs([[shift(3_600_000)]], SLEEP_MIN_MS, 'win32'), 0);
    assert.equal(machineSleepMs([[shift(3_600_000)]], SLEEP_MIN_MS, 'linux'), 3_600_000);
    assert.equal(rowSleepMs({ kind: 'step.started', data: { suspendedMs: SLEEP_MS } }), 0);
    // Гибернация S4 на Windows (rr-l-01 real3, 02.12, настоящая строка): разрыв в suspendedMs,
    // отрицательный сдвиг стенных сна не убавляет.
    const s4 = {
      kind: 'clock.jump',
      data: {
        wallDeltaMs: 31_429_629,
        monoDeltaMs: 31_439_759,
        suspendedMs: 31_438_759,
        wallShiftMs: -10_130,
      },
    };
    assert.equal(rowSleepMs(s4, SLEEP_MIN_MS, 'win32'), 31_438_759);
  });

  it('sleep of a run = the largest per-journal sum: the same jump written into the parent and the child counts once', () => {
    const parent = [created(PARENT), ...STALLS, sleepRow(PARENT, 9)];
    const child = [created(CHILD, PARENT), sleepRow(CHILD, 4)];
    assert.equal(machineSleepMs([parent, child]), SLEEP_MS);
    // Два сна одного журнала складываются.
    assert.equal(machineSleepMs([[sleepRow(PARENT, 9), sleepRow(PARENT, 12)]]), 2 * SLEEP_MS);
    assert.equal(machineSleepMs([STALLS]), 0);
    assert.equal(machineSleepMs([]), 0);
  });

  it('stand journals → run.json meta: suspendedMs and awakeMs = wallMs − suspendedMs; the output line names the minutes', () => {
    const home = temp();
    write(
      join(home, 'tasks', PARENT, 'journal.jsonl'),
      jsonl([created(PARENT), ...STALLS, sleepRow(PARENT, 9)]),
    );
    write(join(home, 'tasks', CHILD, 'journal.jsonl'), jsonl([created(CHILD, PARENT)]));
    write(join(home, 'tasks', 'foreign', 'journal.jsonl'), jsonl([created('foreign')]));
    const journals = treeJournals(home, PARENT);
    assert.equal(journals.length, 2);
    const slept = machineSleepMs(journals);
    const { opts } = parseRunFlags(['--task', 'ts-l-01', '--real']);
    const started = 1_000;
    const wallMs = 62_280_000; // 17,3 ч: 4,6 работы + 12,7 сна
    const meta = runMetaOf({
      arm: 'baseline',
      opts,
      road: 'launch',
      minutes: 600,
      started,
      now: started + wallMs,
      provenance: {},
      suspendedMs: slept,
    });
    assert.equal(meta.wallMs, wallMs);
    assert.equal(meta.suspendedMs, SLEEP_MS);
    assert.equal(meta.awakeMs, wallMs - SLEEP_MS);
    assert.equal(sleepLine(meta.suspendedMs), 'сон машины: 761 мин (в wallMs, не в awakeMs)');
    assert.equal(sleepLine(0), null);
    // Без сна поля есть и равны: 0 и весь wallMs; без измерения (старый вызов) — полей нет.
    const awake = runMetaOf({
      arm: 'b',
      opts,
      road: 'launch',
      started,
      now: 5_000,
      suspendedMs: 0,
    });
    assert.deepEqual([awake.suspendedMs, awake.awakeMs], [0, 4_000]);
    const old = runMetaOf({ arm: 'b', opts, road: 'launch', started, now: 5_000 });
    assert.equal('suspendedMs' in old || 'awakeMs' in old, false);
  });

  it('sleepProblem refuses a timeout only when the sleep ate the wait: awake < flags.minutes; enough awake, no field, short sleep or an ended task are not refused', () => {
    // ts-l-01 baseline: 12,7 ч сна, 277 мин бодрствования, срок ожидания 600 мин.
    const AWAKE = 16_598_697;
    const run = (patch = {}) => ({
      policy: { end: 'timeout' },
      suspendedMs: SLEEP_MS,
      awakeMs: AWAKE,
      flags: { minutes: 600 },
      ...patch,
    });
    assert.equal(
      sleepProblem(run()),
      'задача кончилась по сроку (timeout), а машина спала 761 мин и бодрствовала 277 мин из 600 — срок истёк во сне: обрыв стенда, не итог задачи',
    );
    // Граница: на 1 мс меньше срока — обрыв, ровно срок — настоящий тайм-аут задачи.
    assert.notEqual(sleepProblem(run({ awakeMs: 600 * 60_000 - 1 })), null);
    assert.equal(sleepProblem(run({ awakeMs: 600 * 60_000 })), null);
    // Тот же сон при сроке 60 мин: 277 мин бодрствования покрыли срок.
    assert.equal(sleepProblem(run({ flags: { minutes: 60 } })), null);
    assert.equal(sleepProblem(run({ suspendedMs: 59_999 })), null);
    assert.equal(sleepProblem(run({ policy: { end: 'ended' } })), null);
    // Прогон без любого из полей судится как до записи сна.
    for (const gone of [{ suspendedMs: undefined }, { awakeMs: undefined }, { flags: {} }])
      assert.equal(sleepProblem(run(gone)), null, JSON.stringify(gone));
    assert.equal(sleepProblem({ policy: { end: 'timeout' } }), null);
  });

  it('a torn last journal row (no trailing newline) is skipped like the core reader does; a broken complete row still throws', () => {
    const home = temp();
    const file = join(home, 'tasks', PARENT, 'journal.jsonl');
    const full = jsonl([created(PARENT), sleepRow(PARENT, 9)]);
    write(file, `${full}{"v":1,"seq":10,"kind":"clock.ju`);
    assert.equal(readJournalFile(file).length, 2);
    assert.equal(machineSleepMs(treeJournals(home, PARENT)), SLEEP_MS);
    write(file, `${full}{"broken\n`);
    assert.throws(() => readJournalFile(file), SyntaxError);
    assert.deepEqual(readJournalFile(join(home, 'absent.jsonl')), []);
  });

  it('sleepOfTree: the measured sleep, or null plus a printed warning when reading fails (the run is still collected)', () => {
    const home = temp();
    write(
      join(home, 'tasks', PARENT, 'journal.jsonl'),
      jsonl([created(PARENT), sleepRow(PARENT, 9)]),
    );
    const lines = [];
    const log = (l) => lines.push(l);
    assert.equal(sleepOfTree(home, PARENT, { log }), SLEEP_MS);
    assert.deepEqual(lines, []);
    write(join(home, 'tasks', PARENT, 'journal.jsonl'), `${jsonl([created(PARENT)])}{"broken\n`);
    assert.equal(sleepOfTree(home, PARENT, { log }), null);
    assert.match(lines.join('\n'), /сон машины не измерен \(.+\) — suspendedMs не записан/);
    const busy = () => {
      throw new Error('EBUSY: resource busy');
    };
    assert.equal(sleepOfTree(home, PARENT, { log, journals: busy }), null);
    assert.match(lines.at(-1), /не измерен \(EBUSY: resource busy\)/);
  });
});

describe('proof run evidence: core.jsonl through the stand hook beforeRemove', () => {
  it('proofStandOptions keeps every stand option and adds a hook that copies core.jsonl into the run dir; a second call does not wipe the copy', () => {
    const coreHome = join(temp(), 'core-home');
    write(join(coreHome, 'logs', CORE_LOG_FILE), '{"at":1,"event":"perform.failed","why":"x"}\n');
    const runDir = join(temp(), 'never-collected', 'ts-l-01-x');
    const options = { web: false, core: true, coreEnv: { A: '1' } };
    const st = proofStandOptions(options, runDir);
    assert.deepEqual({ ...st, beforeRemove: undefined }, { ...options, beforeRemove: undefined });
    assert.equal(typeof st.beforeRemove, 'function');
    assert.equal('beforeRemove' in options, false);
    assert.equal(st.beforeRemove({ root: 'r', coreHome }), true);
    assert.match(readFileSync(join(runDir, CORE_LOG_FILE), 'utf8'), /perform\.failed/);
    // Второй путь удаления (stop после выхода) видит дом уже снятым — копия цела.
    rmSync(coreHome, { recursive: true, force: true });
    assert.equal(st.beforeRemove({ root: 'r', coreHome }), false);
    assert.match(readFileSync(join(runDir, CORE_LOG_FILE), 'utf8'), /perform\.failed/);
  });

  it('runEvidenceProblems names a missing or empty core.jsonl, run.json, suspendedMs, awakeMs and flags.minutes; a complete run dir has none', () => {
    const dir = temp();
    assert.deepEqual(runEvidenceProblems(dir), [
      `нет ${CORE_LOG_FILE} (журнал ядра стенда) в ${dir}`,
      `нет run.json в ${dir}`,
    ]);
    write(join(dir, CORE_LOG_FILE), '  \n');
    write(join(dir, 'run.json'), JSON.stringify({ flags: {} }));
    assert.deepEqual(runEvidenceProblems(dir), [
      `нет ${CORE_LOG_FILE} (журнал ядра стенда) в ${dir}`,
      'в run.json нет suspendedMs',
      'в run.json нет awakeMs',
      'в run.json нет flags.minutes (срок ожидания)',
    ]);
    write(join(dir, CORE_LOG_FILE), '{"at":1}\n');
    write(
      join(dir, 'run.json'),
      JSON.stringify({ suspendedMs: 0, awakeMs: 5, flags: { minutes: 60 } }),
    );
    assert.deepEqual(runEvidenceProblems(dir), []);
  });

  it('F-85/F-86: a truncated or non-object run.json is a named problem, not a thrown SyntaxError', () => {
    const dir = temp();
    write(join(dir, CORE_LOG_FILE), '{"at":1}\n');
    write(join(dir, 'run.json'), '{"suspendedMs": 0, "awakeMs"');
    const [torn, ...rest] = runEvidenceProblems(dir);
    assert.match(torn, new RegExp(`run\\.json в .+ не читается: `));
    assert.deepEqual(rest, []);
    write(join(dir, 'run.json'), 'null');
    assert.deepEqual(runEvidenceProblems(dir), [`run.json в ${dir} не объект`]);
    // Пустая копия журнала и битый run.json называются оба.
    write(join(dir, CORE_LOG_FILE), '');
    write(join(dir, 'run.json'), '');
    assert.equal(runEvidenceProblems(dir).length, 2);
  });

  it('keepCoreLog: no home or no log → false, nothing written', () => {
    const runDir = join(temp(), 'r');
    assert.equal(keepCoreLog('', runDir), false);
    assert.equal(keepCoreLog(join(temp(), 'gone'), runDir), false);
    assert.equal(existsSync(runDir), false);
  });
});

describe('proof run keep-awake holder (Windows idle sleep)', () => {
  function fakeSpawn() {
    const calls = [];
    const kills = [];
    const spawn = (cmd, args, options) => {
      const child = {
        pid: 4242,
        exitCode: null,
        signalCode: null,
        on: () => {},
        unref: () => calls.push('unref'),
        kill: () => kills.push(4242),
      };
      calls.push({ cmd, args, options });
      return child;
    };
    return { spawn, calls, kills };
  }

  it('hidden PowerShell asks ES_CONTINUOUS|ES_SYSTEM_REQUIRED, waits on the run pid, is stopped by its own handle at exit', () => {
    const f = fakeSpawn();
    const env = {};
    let atExit;
    const held = startKeepAwake({
      pid: 777,
      platform: 'win32',
      env,
      spawn: f.spawn,
      onExit: (fn) => (atExit = fn),
      readyMs: 1,
    });
    assert.equal(held.pid, 4242);
    const call = f.calls[0];
    assert.equal(call.cmd, 'powershell.exe');
    assert.equal(call.options.windowsHide, true);
    assert.deepEqual(call.options.stdio, ['ignore', 'pipe', 'ignore']);
    assert.ok(call.args.includes('Hidden'));
    assert.ok(f.calls.includes('unref'));
    const script = Buffer.from(call.args.at(-1), 'base64').toString('utf16le');
    assert.equal(script, keepAwakeScript(777));
    assert.match(script, new RegExp(`SetThreadExecutionState\\(\\[uint32\\]${0x80000001}\\)`));
    assert.match(script, /Wait-Process -Id 777 /);
    assert.equal(ES_CONTINUOUS_SYSTEM_REQUIRED, (0x80000000 | 0x00000001) >>> 0);
    assert.equal(env[KEEP_AWAKE_HOLDER_ENV], '4242');
    atExit();
    assert.deepEqual(f.kills, [4242]);
  });

  it('skipped off Windows, with AGENTDECK_PROOF_KEEP_AWAKE=0, and under a parent run that already holds one', () => {
    const f = fakeSpawn();
    const base = { pid: 1, spawn: f.spawn, onExit: () => {}, alive: () => true };
    assert.equal(startKeepAwake({ ...base, platform: 'linux', env: {} }).skipped, 'не Windows');
    assert.match(
      startKeepAwake({ ...base, platform: 'win32', env: { AGENTDECK_PROOF_KEEP_AWAKE: '0' } })
        .skipped,
      /AGENTDECK_PROOF_KEEP_AWAKE=0/,
    );
    assert.match(
      startKeepAwake({ ...base, platform: 'win32', env: { [KEEP_AWAKE_HOLDER_ENV]: '9' } }).skipped,
      /держатель уже есть \(pid 9\)/,
    );
    assert.equal(f.calls.length, 0);
    assert.throws(() => keepAwakeArgs(0), /плохой PID/);
  });

  it('F-76: a holder named by the environment that is already dead does not stop the run from starting its own', () => {
    const f = fakeSpawn();
    const env = { [KEEP_AWAKE_HOLDER_ENV]: '9' };
    const held = startKeepAwake({
      pid: 1,
      platform: 'win32',
      env,
      spawn: f.spawn,
      onExit: () => {},
      alive: () => false,
      readyMs: 1,
    });
    assert.equal(held.skipped, undefined);
    assert.equal(held.pid, 4242);
    assert.equal(env[KEEP_AWAKE_HOLDER_ENV], '4242');
    assert.equal(pidAlive(process.pid), true);
    assert.equal(pidAlive(0), false);
  });

  it('F-24/F-77: ready is held only after the holder wrote the confirmation; a holder that exits 3, cannot start, or stays silent is `failed` and leaves no holder in the environment', async () => {
    const run = (script, { readyMs = 30_000, env = {} } = {}) => {
      const held = startKeepAwake({
        pid: 1,
        platform: 'win32',
        env,
        // Настоящий дочерний процесс на месте PowerShell: те же `stdout`, `close`, код выхода.
        spawn: (_cmd, _args, options) =>
          nodeSpawn(process.execPath, ['-e', script], { ...options, windowsHide: true }),
        onExit: () => {},
        alive: () => true,
        readyMs,
      });
      return { held, env };
    };
    const ok = run(`console.log('held'); setTimeout(() => {}, 400)`);
    assert.deepEqual(await ok.held.ready, { held: true });
    assert.equal(ok.env[KEEP_AWAKE_HOLDER_ENV], String(ok.held.pid));
    ok.held.stop();

    const exit3 = run('process.exit(3)');
    const r3 = await exit3.held.ready;
    assert.match(r3.failed, /вышел с кодом 3 без подтверждения/);
    assert.equal(r3.held, undefined);
    assert.equal(exit3.env[KEEP_AWAKE_HOLDER_ENV], undefined);

    const silent = run('setTimeout(() => {}, 5000)', { readyMs: 200 });
    assert.match((await silent.held.ready).failed, /не подтвердил запрос за 0.2 с/);
    silent.held.stop();

    const missing = startKeepAwake({
      pid: 1,
      platform: 'win32',
      env: {},
      spawn: () =>
        nodeSpawn('agentdeck-no-such-binary-xyz', [], { stdio: ['ignore', 'pipe', 'ignore'] }),
      onExit: () => {},
      alive: () => true,
    });
    assert.match((await missing.ready).failed, /держатель не запустился/);
  });

  // Запас на холодный старт PowerShell и `Add-Type` под нагрузкой или антивирусом: срок ожидания и срок
  // теста шире рабочих 15 с держателя — красным тест становится от кода, а не от медленной машины.
  const REAL_POWERSHELL_READY_MS = 90_000;

  it(
    'F-24: the real PowerShell holder confirms with `held` on Windows (SetThreadExecutionState accepted)',
    { skip: process.platform !== 'win32', timeout: REAL_POWERSHELL_READY_MS + 30_000 },
    async () => {
      const held = startKeepAwake({
        env: {},
        onExit: () => {},
        readyMs: REAL_POWERSHELL_READY_MS,
      });
      try {
        assert.deepEqual(await held.ready, { held: true });
      } finally {
        held.stop();
      }
    },
  );

  it(
    'F-26: a holder whose Add-Type does not compile is `failed`, never `held` (real PowerShell)',
    { skip: process.platform !== 'win32', timeout: REAL_POWERSHELL_READY_MS + 30_000 },
    async () => {
      const broken = keepAwakeScript(process.pid).replace(
        'public static extern',
        'public static BROKEN extern',
      );
      assert.notEqual(broken, keepAwakeScript(process.pid));
      const held = startKeepAwake({
        env: {},
        onExit: () => {},
        readyMs: REAL_POWERSHELL_READY_MS,
        // Подменён только текст скрипта: всё остальное — настоящий запуск держателя.
        spawn: (cmd, args, options) =>
          nodeSpawn(
            cmd,
            [...args.slice(0, -1), Buffer.from(broken, 'utf16le').toString('base64')],
            options,
          ),
      });
      try {
        const outcome = await held.ready;
        assert.equal(outcome.held, undefined, JSON.stringify(outcome));
        assert.match(outcome.failed, /вышел с кодом \d+ без подтверждения/);
      } finally {
        held.stop();
      }
    },
  );

  it('F-107: the run line says the sleep is held only after the holder confirmed, and names the reason otherwise', () => {
    assert.equal(
      keepAwakeLine(77, { held: true }),
      'сон по простою запрещён на время прогона (держатель pid 77)',
    );
    assert.equal(
      keepAwakeLine(77, { failed: 'держатель вышел с кодом 1 без подтверждения' }),
      'сон по простою НЕ запрещён: держатель вышел с кодом 1 без подтверждения',
    );
    assert.match(keepAwakeLine(77, {}), /^сон по простою НЕ запрещён: /);
  });

  it('F-108/F-109: a holder named by the environment counts only as a live powershell.exe with that pid', () => {
    const csv = (image, pid) => ({
      status: 0,
      stdout: `"${image}","${pid}","Console","1","54 321 K"\r\n`,
    });
    const pid = process.pid;
    // tasklist отдаёт образ, второй вызов (PowerShell) — командную строку процесса.
    const holderLine = `"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" ${keepAwakeArgs(4242).join(' ')}\r\n`;
    const procs =
      (image, commandLine = holderLine) =>
      (cmd) =>
        cmd === 'tasklist' ? csv(image, pid) : { status: 0, stdout: commandLine };
    assert.equal(holderAlive(pid, procs('powershell.exe')), true);
    // Тот же pid занят чужим процессом: прежний держатель кончился, pid переиспользован.
    assert.equal(holderAlive(pid, procs('chrome.exe')), false);
    // Чужой PowerShell с тем же pid: образ тот же, скрипт не держателя.
    assert.equal(
      holderAlive(
        pid,
        procs('powershell.exe', '"powershell.exe" -NoProfile -Command Start-Sleep 600\r\n'),
      ),
      false,
    );
    const foreignScript = Buffer.from('Start-Sleep 600', 'utf16le').toString('base64');
    assert.equal(
      holderAlive(
        pid,
        procs('powershell.exe', `"powershell.exe" -NoProfile -EncodedCommand ${foreignScript}\r\n`),
      ),
      false,
      'чужой PowerShell со своим -EncodedCommand',
    );
    assert.equal(
      holderAlive(pid, (cmd) =>
        cmd === 'tasklist' ? csv('powershell.exe', pid) : { status: 1, stdout: '' },
      ),
      false,
      'командную строку не прочитали — не держатель',
    );
    assert.equal(
      holderAlive(pid, () => ({ status: 0, stdout: 'INFO: No tasks are running.\r\n' })),
      false,
    );
    assert.equal(
      holderAlive(pid, () => ({ status: 1, stdout: '' })),
      false,
    );
    assert.equal(
      holderAlive(pid, () => ({ status: null, stdout: null })),
      false,
    );
    let asked = 0;
    assert.equal(
      holderAlive(0, () => {
        asked += 1;
        return csv('powershell.exe', 0);
      }),
      false,
    );
    assert.equal(asked, 0, 'мёртвый pid проверяется без tasklist');
    // Без подмены: процесс теста — node, а не PowerShell.
    assert.equal(holderAlive(process.pid), false);
    // Путь по умолчанию: живой чужой pid в окружении не отнимает у прогона его держатель.
    assert.equal(
      keepAwakeSkip({ platform: 'win32', env: { [KEEP_AWAKE_HOLDER_ENV]: String(process.pid) } }),
      null,
    );
  });

  it('F-110: a holder that did not confirm within readyMs is killed by its own handle, not left to confirm later', async () => {
    let child;
    const held = startKeepAwake({
      pid: 1,
      platform: 'win32',
      env: {},
      spawn: (_cmd, _args, options) => {
        child = nodeSpawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
          ...options,
          windowsHide: true,
        });
        return child;
      },
      onExit: () => {},
      alive: () => true,
      readyMs: 200,
    });
    assert.match((await held.ready).failed, /не подтвердил запрос/);
    // Процесс держателя не держит цикл событий (`unref`): ждём его конца таймером теста.
    for (let i = 0; i < 100 && child.exitCode === null && child.signalCode === null; i += 1)
      await new Promise((done) => setTimeout(done, 50));
    assert.ok(child.exitCode !== null || child.signalCode !== null, 'держатель снят');
  });
});
