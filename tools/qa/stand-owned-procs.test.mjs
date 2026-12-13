/**
 * Страховка снятия стенда (`stand-owned-procs.mjs`): сирота, называющая каталог стенда в строке запуска,
 * снимается; чужие процессы — нет; не снятое называется.
 *
 *   node --test tools/qa/stand-owned-procs.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  encodedMarks,
  mentions,
  namesStand,
  readEnvOwned,
  readOwned,
  reapStandOwned,
  tempValuesOf,
} from './stand-owned-procs.mjs';

const scratch = [];
const spawned = new Set();
after(async () => {
  for (const pid of spawned) kill(pid);
  // Каталог удаляется, когда процесс уже ушёл: рабочий каталог живого его держит.
  for (let i = 0; i < 50 && [...spawned].some(alive); i += 1) await sleepMs(100);
  // Дескриптор рабочего каталога ушедшего процесса Windows отпускает с запозданием.
  for (const d of scratch) {
    for (let i = 0; i < 40; i += 1) {
      try {
        rmSync(d, { recursive: true, force: true });
        break;
      } catch {
        await sleepMs(250);
      }
    }
  }
});

function kill(pid) {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Уже вышел.
  }
}
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
const temp = (prefix) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(d);
  return d;
};
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
async function pidIn(file) {
  for (let i = 0; i < 200; i += 1) {
    try {
      const n = Number(readFileSync(file, 'utf8').trim());
      if (Number.isInteger(n) && n > 0) return n;
    } catch {
      // Ещё не записан.
    }
    await sleepMs(100);
  }
  throw new Error(`no pid in ${file}`);
}

const WORKER = (pidFile) =>
  `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetInterval(() => {}, 1000);\n`;
const LAUNCH =
  "const { spawn } = require('node:child_process');" +
  "spawn(process.execPath, [process.argv[1]], { detached: true, stdio: 'ignore', windowsHide: true, cwd: require('node:path').dirname(process.argv[1]) }).unref();";

/** Процесс, чей родитель уже вышел: запускатель рождает отвязанного и выходит. */
async function orphanOf(script, pidFile) {
  const run = spawnSync(process.execPath, ['-e', LAUNCH, script], { windowsHide: true });
  assert.equal(run.status, 0);
  const pid = await pidIn(pidFile);
  spawned.add(pid);
  return pid;
}

describe('mentions: имя каталога стенда — целый компонент пути', () => {
  it('находит путь в любом виде разделителей и регистра (Windows), не находит чужое слово', () => {
    const leaf = 'cc-proof-rr-s-01-dFVKDg';
    assert.ok(mentions(`node C:\\Temp\\${leaf}\\core-home\\server.mjs`, leaf, true));
    assert.ok(mentions(`node c:/tmp/${leaf.toUpperCase()}/x.mjs`, leaf, true));
    assert.ok(mentions(`node "--home=${leaf}"`.replace('--home=', '/a/'), leaf, true));
    assert.ok(!mentions(`node C:\\Temp\\${leaf}-other\\x.mjs`, leaf, true));
    assert.ok(!mentions(`node C:\\Temp\\x${leaf}\\x.mjs`, leaf, true));
    assert.ok(!mentions('node server.mjs', leaf, true));
    // Регистр на POSIX различается.
    assert.ok(!mentions(`node /tmp/${leaf.toUpperCase()}/x.mjs`, leaf, false));
    // Короткое или пустое имя не доказывает ничего.
    assert.ok(!mentions('node /tmp/stand/x.mjs', 'stand', false));
    assert.ok(!mentions('node /tmp/x.mjs', '', false));
  });
  it('закодированное имя (хост звеньев получает настройку base64url-аргументом) узнаётся при любом сдвиге; чужое имя — нет', () => {
    const leaf = 'cc-orphan-reap-LMhNMX';
    // Сдвиг имени в тексте — 0, 1 и 2 по модулю 3: длина пути перед ним перебирается.
    for (let pad = 0; pad < 6; pad += 1) {
      const config = JSON.stringify({ home: `${'x'.repeat(pad)}/${leaf}\\core-home`, mode: 1 });
      const arg = Buffer.from(config).toString('base64url');
      assert.ok(
        namesStand(`node main.ts ${arg}`, leaf, true),
        `not recognised: ${config.slice(0, 40)}`,
      );
      const other = Buffer.from(config.replace(leaf, 'cc-orphan-reap-ZZZZZZ')).toString(
        'base64url',
      );
      assert.ok(!namesStand(`node main.ts ${other}`, leaf, true));
      // Целый компонент и внутри настройки: `<имя>-other`, `<имя>.log`, `x<имя>y` — не стенд.
      for (const lookalike of [`${leaf}-other`, `${leaf}.log`, `x${leaf}y`]) {
        const near = Buffer.from(config.replace(leaf, lookalike)).toString('base64url');
        assert.ok(
          !namesStand(`node main.ts ${near}`, leaf, true),
          `taken for the stand: ${lookalike} at pad ${pad}`,
        );
      }
    }
    // Короткое имя кодировать бессмысленно: ни одного отпечатка.
    assert.deepEqual(encodedMarks('stand'), []);
    assert.ok(!namesStand('node main.ts eyJob21lIjoiQzovdCJ9', leaf, true));
  });
  it('tempValuesOf читает только TMPDIR/TMP/TEMP из окружения', () => {
    const env = ['PATH=/bin', 'TEMP=/t/a', 'tmpdir=/t/b', 'OTHER=/t/c', 'TMP=/t/d'].join('\0');
    assert.deepEqual(tempValuesOf(env), ['/t/a', '/t/b', '/t/d']);
  });
});

describe('readEnvOwned: окружение процесса называет каталог стенда (Linux, /proc подменён)', () => {
  const leaf = 'cc-proof-rr-s-01-dFVKDg';
  const env = (...pairs) => pairs.join('\0') + '\0';
  const io = (table) => ({
    listPids: () => Object.keys(table),
    readEnviron: (pid) => {
      const value = table[pid];
      if (value instanceof Error) throw value;
      return value;
    },
  });

  it('находит процесс по TMPDIR/TMP/TEMP под каталогом стенда и называет, чем доказано', () => {
    const found = readEnvOwned(
      leaf,
      io({
        101: env('PATH=/bin', `TMPDIR=/tmp/${leaf}/run-1`),
        102: env(`TEMP=/tmp/${leaf}`),
        103: env(`tmp=/var/${leaf}/x`),
      }),
    );
    assert.deepEqual([...found.keys()].sort(), [101, 102, 103]);
    assert.match(found.get(101).why, /environment temp dir: \/tmp\/cc-proof-rr-s-01-dFVKDg\/run-1/);
  });

  it('не находит чужое: другой каталог, имя частью чужого слова, иная переменная, регистр, нечитаемое окружение', () => {
    const found = readEnvOwned(
      leaf,
      io({
        201: env('TMPDIR=/tmp/other-stand-dir'),
        202: env(`TMPDIR=/tmp/${leaf}-copy/x`),
        203: env(`HOME=/tmp/${leaf}`, `CWD=/tmp/${leaf}`),
        204: env(`TMPDIR=/tmp/${leaf.toUpperCase()}`),
        205: Object.assign(new Error('EACCES'), { code: 'EACCES' }),
        206: env(),
      }),
    );
    assert.deepEqual([...found.keys()], []);
  });

  it('список процессов не читается — пусто, без исключения', () => {
    const broken = {
      listPids: () => {
        throw new Error('no /proc');
      },
      readEnviron: () => '',
    };
    assert.deepEqual([...readEnvOwned(leaf, broken)], []);
  });
});

describe('readOwned (ветка Windows сама, внешняя команда подменена): целый компонент пути, личность из одного снимка', () => {
  const leaf = 'cc-orphan-reap-Ab12Cd';
  const row = (pid, ppid, created, command) => `${pid}\t${ppid}\t${created}\t${command}`;
  const spawnOut = (...rows) => ({
    status: 0,
    stdout: ['шум PowerShell без табуляции', ...rows, ''].join('\r\n'),
  });
  const read = (...rows) => readOwned(leaf, 'win32', { spawn: () => spawnOut(...rows) });

  it('свой путь в любом виде разделителей и регистра — совпадение; `<имя>.log`, `<имя>-other`, `x<имя>y` — нет', () => {
    const found = read(
      row(1, 10, 111, `node C:\\Temp\\${leaf}\\core-home\\server.mjs`),
      row(2, 10, 222, `node c:/temp/${leaf.toUpperCase()}/x.mjs --flag`),
      row(3, 10, 333, `cmd /c "type C:\\Temp\\${leaf}"`),
      row(4, 10, 444, `node C:\\other\\${leaf}-other\\x.mjs`),
      row(5, 10, 555, `notepad C:\\logs\\${leaf}.log`),
      row(6, 10, 666, `node C:\\logs\\x${leaf}y\\x.mjs`),
      row(7, 10, 777, 'node server.mjs'),
    );
    assert.deepEqual([...found.keys()], [1, 2, 3]);
  });

  it('родитель и время создания приходят вместе с совпадением', () => {
    const found = read(row(1, 10, 133_000_000_000_000_000, `node C:\\Temp\\${leaf}\\a.mjs`));
    assert.deepEqual(found.get(1), {
      why: `command line: node C:\\Temp\\${leaf}\\a.mjs`,
      ppid: 10,
      created: 133_000_000_000_000_000n,
      command: `node C:\\Temp\\${leaf}\\a.mjs`,
      tree: false,
    });
  });

  it('команда не ответила — `undefined`, а не «никого нет»', () => {
    assert.equal(readOwned(leaf, 'win32', { spawn: () => ({ status: 1, stdout: '' }) }), undefined);
    assert.equal(readOwned(leaf, 'win32', { spawn: () => ({ error: new Error('x') }) }), undefined);
  });
});

describe('reapStandOwned: сирота или нет, и та ли это личность (таблица процессов задана)', () => {
  const T = (seconds) => BigInt(seconds) * 10_000_000n;
  const hit = (ppid, created) => ({ why: 'command line: node x', ppid, created });
  const row = (pid, ppid, created) => ({ pid, ppid, created });
  const run = (owned, table, extra = {}) => {
    const signalled = [];
    const result = reapStandOwned('/tmp/cc-orphan-reap-Ab12Cd', {
      platform: 'linux',
      selfPid: 999,
      wait: () => undefined,
      readOwned: () => owned,
      readTable: () => table,
      kill: (pid) => signalled.push(pid),
      ...extra,
    });
    return { result, signalled };
  };
  const leaf = 'cc-orphan-reap-Ab12Cd';
  const viewerHit = (command, extra = {}) => ({
    why: `command line: ${command}`,
    ppid: 77,
    created: T(20),
    command,
    tree: false,
    ...extra,
  });
  const orphanTable = [row(1, 0, T(1)), row(60, 77, T(20))];

  it('N1: живой родитель без имени каталога — стендовый, если он сирота, созданный после каталога стенда (cmd /c), или это снимающий процесс', () => {
    // 50 — `cmd /c`: родитель-запускатель (77) вышел, создан после каталога стенда (T(50)).
    const table = [row(1, 0, T(1)), row(50, 77, T(100)), row(60, 50, T(110))];
    const child = new Map([[60, hit(50, T(110))]]);
    assert.deepEqual(run(child, table, { rootCreated: T(50) }).signalled, [60]);
    // Сирота старше каталога стенда (оболочка оператора) — родитель не стендовый.
    const older = run(child, table, { rootCreated: T(200) });
    assert.deepEqual(older.signalled, []);
    assert.match(older.result.spared[0].reason, /live parent pid 50/);
    // Время создания каталога неизвестно — доказать нечем.
    assert.deepEqual(run(child, table, { rootCreated: undefined }).signalled, []);
    // Цепочка длиннее одного звена: 60 → 55 (живой) → 50 (сирота после стенда).
    const deep = [...table.slice(0, 2), row(55, 50, T(105)), row(60, 55, T(110))];
    assert.deepEqual(
      run(new Map([[60, hit(55, T(110))]]), deep, { rootCreated: T(50) }).signalled,
      [60],
    );
    // Прямой потомок снимающего процесса — стендовый, даже через промежуточный процесс без имени.
    const underSelf = [row(1, 0, T(1)), row(999, 1, T(5)), row(50, 999, T(30)), row(60, 50, T(40))];
    assert.deepEqual(
      run(new Map([[60, hit(50, T(40))]]), underSelf, { rootCreated: T(20) }).signalled,
      [60],
    );
    const direct = [row(1, 0, T(1)), row(999, 1, T(5)), row(60, 999, T(40))];
    assert.deepEqual(
      run(new Map([[60, hit(999, T(40))]]), direct, { rootCreated: T(20) }).signalled,
      [60],
    );
  });

  it('N2: сирота чужого образа, называющий только файл в корне стенда (просмотрщик), цел; рантайм стенда, путь в рабочих деревьях, TMPDIR под стендом, образ внутри стенда или под node_modules — снимаются', () => {
    const verdict = (command, extra) =>
      run(new Map([[60, viewerHit(command, extra)]]), orphanTable, { rootCreated: T(1) });
    const root = `C:\\Temp\\${leaf}`;
    for (const command of [
      `notepad ${root}\\core.log`,
      `"C:\\Windows\\System32\\notepad.exe" "${root}\\core.log"`,
      `tail -f /tmp/${leaf}/core.log`,
      `less /tmp/${leaf}/core.log`,
    ]) {
      const { result, signalled } = verdict(command);
      assert.deepEqual(signalled, [], command);
      assert.match(result.spared[0].reason, /detached viewer/, command);
    }
    for (const command of [
      `node ${root}\\server.mjs`,
      `"C:\\Program Files\\nodejs\\node.exe" ${root}\\core.log`,
      `pnpm exec vitest ${root}\\core.log`,
      `viewer ${root}\\core-home\\tmp\\x.log`,
      `viewer /tmp/${leaf}/checks/run-1/out.log`,
      `${root}\\bin\\tool.exe ${root}\\core.log`,
      `C:\\r\\node_modules\\@esbuild\\win32-x64\\esbuild-like.exe ${root}\\core.log`,
    ]) {
      assert.deepEqual(verdict(command).signalled, [60], command);
    }
    // Окружение (TMPDIR под стендом) и закодированная настройка — дерево стенда, образ не важен.
    assert.deepEqual(verdict(`viewer ${root}\\core.log`, { tree: true }).signalled, [60]);
    // Без строки запуска (тест без неё) прежнее правило: сирота снимается.
    assert.deepEqual(
      run(new Map([[60, { ...viewerHit('x'), command: undefined }]]), orphanTable).signalled,
      [60],
    );
    // Потомок просмотрщика, называющий стенд, — тоже цел: родитель из совпавших и не снимается.
    const chain = new Map([
      [60, viewerHit(`notepad ${root}\\core.log`)],
      [61, { ...viewerHit(`node ${root}\\x.mjs`), ppid: 60, created: T(30) }],
    ]);
    const table = [...orphanTable, row(61, 60, T(30))];
    assert.deepEqual(run(chain, table, { rootCreated: T(1) }).signalled, []);
  });

  it('N4: личность на Windows сверяется с допуском в миллисекунду — расхождение в единицы микросекунд (CIM и таблица) то же, 5 мс — уже другой процесс', () => {
    const win = (tableCreated) =>
      run(new Map([[60, hit(77, T(20))]]), [row(1, 0, T(1)), row(60, 77, tableCreated)], {
        platform: 'win32',
      }).signalled;
    assert.deepEqual(
      win(T(20) + 20n),
      [60],
      'drift of 2 microseconds must still be the same process',
    );
    assert.deepEqual(win(T(20) - 9n), [60]);
    assert.deepEqual(win(T(20) + 50_000n), [], '5 ms apart is another process (pid reused)');
    assert.deepEqual(win(T(20) + 600_000_000n), []);
  });

  it('сирота — родителя нет в снимке — снимается', () => {
    const { result, signalled } = run(new Map([[60, hit(77, T(20))]]), [
      row(1, 0, T(1)),
      row(60, 77, T(20)),
    ]);
    assert.deepEqual(signalled, [60]);
    assert.deepEqual(result.spared, []);
  });

  it('POSIX: осиротевшего усыновил init (родитель — номер 1) или усыновитель (systemd --user, tini) — это сирота, снимается', () => {
    const init = run(new Map([[60, hit(1, T(20))]]), [row(1, 0, T(1)), row(60, 1, T(20))]);
    assert.deepEqual(init.signalled, [60]);
    const subreaper = run(new Map([[61, { ...hit(40, T(20)), reaper: true }]]), [
      row(1, 0, T(1)),
      row(40, 1, T(5)),
      row(61, 40, T(20)),
    ]);
    assert.deepEqual(subreaper.signalled, [61]);
  });

  it('POSIX: readOwned помечает усыновителя по строке запуска родителя, обычного родителя — нет', () => {
    const leaf = 'cc-orphan-reap-Ab12Cd';
    const ps = [
      '    1     0 05:00:00 /sbin/init splash',
      '   40     1 04:00:00 /usr/lib/systemd/systemd --user',
      '   41     1 04:00:00 bash -l',
      `   60    40 00:10:00 node /tmp/${leaf}/a.mjs`,
      `   61    41 00:10:00 node /tmp/${leaf}/b.mjs`,
      `   62     1 00:10:00 node /tmp/${leaf}/c.mjs`,
    ].join('\n');
    const found = readOwned(leaf, 'darwin', {
      spawn: () => ({ status: 0, stdout: ps }),
      now: 1_000_000_000_000,
    });
    assert.equal(found.get(60).reaper, true);
    assert.equal(found.get(61).reaper, false);
    // Родитель — сам init (`/sbin/init`): усыновитель.
    assert.equal(found.get(62).reaper, true);
    assert.equal(found.get(62).ppid, 1);
  });

  it('совпавший с ЖИВЫМ родителем, чья строка запуска каталог не называет (оболочка наблюдателя, tail, ls), не снимается и называется', () => {
    const { result, signalled } = run(new Map([[60, hit(50, T(20))]]), [
      row(1, 0, T(1)),
      row(50, 1, T(10)),
      row(60, 50, T(20)),
    ]);
    assert.deepEqual(signalled, []);
    assert.deepEqual(result.killed, []);
    assert.equal(result.spared.length, 1);
    assert.equal(result.spared[0].pid, 60);
    assert.equal(result.spared[0].ppid, 50);
    assert.match(result.spared[0].why, /command line/);
    assert.match(result.spared[0].reason, /live parent pid 50/);
  });

  it('номер родителя занят заново (родитель создан позже ребёнка) — это сирота, снимается', () => {
    const { signalled } = run(new Map([[60, hit(50, T(20))]]), [
      row(1, 0, T(1)),
      row(50, 1, T(500)),
      row(60, 50, T(20)),
    ]);
    assert.deepEqual(signalled, [60]);
  });

  it('родитель сам из совпавших и сам сирота — снимаются оба; родитель-совпавший с живым чужим родителем — оба целы', () => {
    const orphans = run(
      new Map([
        [60, hit(61, T(30))],
        [61, hit(77, T(20))],
      ]),
      [row(1, 0, T(1)), row(61, 77, T(20)), row(60, 61, T(30))],
    );
    assert.deepEqual([...orphans.signalled].sort(), [60, 61]);
    const sheltered = run(
      new Map([
        [60, hit(61, T(30))],
        [61, hit(50, T(20))],
      ]),
      [row(1, 0, T(1)), row(50, 1, T(10)), row(61, 50, T(20)), row(60, 61, T(30))],
    );
    assert.deepEqual(sheltered.signalled, []);
    assert.deepEqual(sheltered.result.spared.map((s) => s.pid).sort(), [60, 61]);
  });

  it('номер освободился и достался чужому (время создания в снимке не то, что при совпадении) — не снимается', () => {
    const { result, signalled } = run(new Map([[60, hit(77, T(20))]]), [
      row(1, 0, T(1)),
      row(60, 77, T(900)),
    ]);
    assert.deepEqual(signalled, []);
    assert.deepEqual(result.killed, []);
  });

  it('предки самого снимающего не снимаются, даже сироты по виду', () => {
    const { signalled } = run(new Map([[500, hit(77, T(20))]]), [
      row(1, 0, T(1)),
      row(500, 77, T(20)),
      row(999, 500, T(30)),
    ]);
    assert.deepEqual(signalled, []);
  });
});

describe('reapStandOwned: настоящий живой родитель', () => {
  it('процесс, называющий каталог стенда, но с живым родителем-не-стендом, цел и назван; сирота рядом снята', async () => {
    // Оболочка оператора старше стенда. Здесь её предок — сам тест (в контейнере его усыновляет init, и он
    // «сирота»): он должен быть старше каталога стенда дольше допуска на дрожание времени создания.
    if (process.uptime() < 5) await sleepMs((5 - process.uptime()) * 1000);
    const root = temp('adk-parent-');
    const work = join(root, 'work');
    mkdirSync(work);
    writeFileSync(join(work, 'child.mjs'), WORKER(join(root, 'child.pid')));
    writeFileSync(join(work, 'orphan.mjs'), WORKER(join(root, 'orphan.pid')));
    // Родитель — `node -e` без каталога стенда в строке запуска (путь придёт через окружение).
    const parent = spawn(
      process.execPath,
      [
        '-e',
        "require('node:child_process').spawn(process.execPath,[process.env.CHILD_SCRIPT],{stdio:'ignore',windowsHide:true,cwd:process.env.CHILD_CWD});setInterval(()=>{},1000)",
      ],
      {
        stdio: 'ignore',
        windowsHide: true,
        env: { ...process.env, CHILD_SCRIPT: join(work, 'child.mjs'), CHILD_CWD: tmpdir() },
      },
    );
    spawned.add(parent.pid);
    const child = await pidIn(join(root, 'child.pid'));
    spawned.add(child);
    const orphan = await orphanOf(join(work, 'orphan.mjs'), join(root, 'orphan.pid'));

    // Родитель здесь — «оболочка оператора», а не потомок снимающего: снимающий — вымышленный номер
    // (иначе этот тест, будучи сам потомком теста, был бы потомком снимающего).
    const result = reapStandOwned(root, { selfPid: 2_000_000_000 });

    assert.ok(
      result.spared.some((s) => s.pid === child),
      JSON.stringify(result),
    );
    assert.ok(result.killed.includes(orphan), JSON.stringify(result));
    for (let i = 0; i < 40 && alive(orphan); i += 1) await sleepMs(100);
    assert.equal(alive(orphan), false, 'the orphan survived');
    assert.equal(alive(child), true, 'a match with a live non-stand parent was killed');
    assert.equal(alive(parent.pid), true, 'the live parent was killed');
  });
});

describe('reapStandOwned: запускатель без имени, потомок снимающего и просмотрщик (настоящие процессы)', () => {
  // `cmd /c` (Windows) или `sh -c` (POSIX): строка запуска каталога не называет, запустивший вышел.
  const LAUNCH_VIA_SHELL =
    "const { spawn } = require('node:child_process');" +
    "const win = process.platform === 'win32';" +
    "spawn(win ? 'cmd.exe' : 'sh', win ? ['/d', '/c', 'node %CHILD_SCRIPT%'] : ['-c', 'node \"$CHILD_SCRIPT\"; true'], " +
    "{ detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true }).unref();";
  // Процесс с заданным именем образа в строке запуска (`argv0`) — «просмотрщик» без чужого бинарника.
  const LAUNCH_NAMED =
    "const { spawn } = require('node:child_process');" +
    'const cfg = JSON.parse(process.env.CFG);' +
    'const code = "require(\'node:fs\').writeFileSync(process.env.PIDFILE, String(process.pid));setInterval(() => {}, 1000)";' +
    "spawn(process.execPath, ['-e', code, cfg.target], { argv0: cfg.argv0, detached: true, stdio: 'ignore', windowsHide: true, cwd: cfg.cwd, env: { ...process.env, PIDFILE: cfg.pidFile } }).unref();";

  async function viewerOrphan(argv0, target, pidFile) {
    const run = spawnSync(process.execPath, ['-e', LAUNCH_NAMED], {
      windowsHide: true,
      env: { ...process.env, CFG: JSON.stringify({ argv0, target, pidFile, cwd: tmpdir() }) },
    });
    assert.equal(run.status, 0);
    const pid = await pidIn(pidFile);
    spawned.add(pid);
    return pid;
  }

  it('N1: процесс под запускателем `cmd /c` (строка без каталога стенда, запустивший вышел) снимается', async () => {
    const root = temp('adk-chain-');
    const work = join(root, 'work');
    mkdirSync(work);
    writeFileSync(join(work, 'chain.mjs'), WORKER(join(root, 'chain.pid')));
    const run = spawnSync(process.execPath, ['-e', LAUNCH_VIA_SHELL], {
      windowsHide: true,
      env: { ...process.env, CHILD_SCRIPT: join(work, 'chain.mjs') },
    });
    assert.equal(run.status, 0);
    const child = await pidIn(join(root, 'chain.pid'));
    spawned.add(child);

    const result = reapStandOwned(root);

    assert.ok(result.killed.includes(child), JSON.stringify(result));
    for (let i = 0; i < 40 && alive(child); i += 1) await sleepMs(100);
    assert.equal(alive(child), false, 'the stand process under the orphaned launcher survived');
  });

  it('N1: прямой потомок снимающего процесса, называющий каталог стенда, снимается', async () => {
    const root = temp('adk-direct-');
    const work = join(root, 'work');
    mkdirSync(work);
    writeFileSync(join(work, 'direct.mjs'), WORKER(join(root, 'direct.pid')));
    const child = spawn(process.execPath, [join(work, 'direct.mjs')], {
      stdio: 'ignore',
      windowsHide: true,
      cwd: tmpdir(),
    });
    spawned.add(child.pid);
    await pidIn(join(root, 'direct.pid'));

    const result = reapStandOwned(root);

    assert.ok(result.killed.includes(child.pid), JSON.stringify(result));
    for (let i = 0; i < 40 && alive(child.pid); i += 1) await sleepMs(100);
    assert.equal(
      alive(child.pid),
      false,
      'a direct child of the harness naming the stand survived',
    );
  });

  it('N2: открытый оператором просмотрщик файла в корне стенда (запустивший вышел) цел и назван; такой же процесс на файле в рабочем дереве стенда снят', async () => {
    const root = temp('adk-viewer-');
    mkdirSync(join(root, 'core-home', 'tmp'), { recursive: true });
    const viewer = await viewerOrphan('log-viewer', join(root, 'core.log'), join(root, 'v.pid'));
    const inTree = await viewerOrphan(
      'log-viewer',
      join(root, 'core-home', 'tmp', 'x.log'),
      join(root, 't.pid'),
    );
    assert.ok(alive(viewer) && alive(inTree));

    const result = reapStandOwned(root);

    assert.ok(
      result.spared.some((s) => s.pid === viewer && /detached viewer/.test(s.reason)),
      JSON.stringify(result),
    );
    assert.ok(result.killed.includes(inTree), JSON.stringify(result));
    assert.ok(!result.killed.includes(viewer), JSON.stringify(result));
    for (let i = 0; i < 40 && alive(inTree); i += 1) await sleepMs(100);
    assert.equal(alive(inTree), false, 'the process on a file in the stand tree survived');
    assert.equal(alive(viewer), true, "the operator's viewer was killed");
  });
});

describe('reapStandOwned: настоящие процессы', () => {
  it('сирота под каталогом стенда (родитель вышел, обход дерева её не видит) снимается; чужие процессы целы', async () => {
    const root = temp('adk-own-');
    const other = temp('adk-foreign-');
    const work = join(root, 'work');
    mkdirSync(work);
    writeFileSync(join(work, 'orphan.mjs'), WORKER(join(root, 'orphan.pid')));
    const orphan = await orphanOf(join(work, 'orphan.mjs'), join(root, 'orphan.pid'));
    // Чужие: скрипт под другим каталогом и процесс вовсе без пути.
    writeFileSync(join(other, 'bystander.mjs'), WORKER(join(other, 'bystander.pid')));
    const bystander = await orphanOf(join(other, 'bystander.mjs'), join(other, 'bystander.pid'));
    const bare = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    spawned.add(bare.pid);
    // Похожие на каталог стенда, но не он: `<имя>-other` и `x<имя>y` (путь с ними — не стенд).
    const lookalikes = [];
    for (const dirName of [`${basename(root)}-other`, `x${basename(root)}y`]) {
      const dir = join(tmpdir(), dirName);
      mkdirSync(dir);
      scratch.push(dir);
      writeFileSync(join(dir, 'look.mjs'), WORKER(join(dir, 'look.pid')));
      lookalikes.push(await orphanOf(join(dir, 'look.mjs'), join(dir, 'look.pid')));
    }
    assert.ok(alive(orphan) && alive(bystander) && alive(bare.pid) && lookalikes.every(alive));

    const result = reapStandOwned(root);

    assert.ok(
      result.found.some((f) => f.pid === orphan),
      JSON.stringify(result),
    );
    assert.ok(result.killed.includes(orphan), JSON.stringify(result));
    assert.deepEqual(result.left, []);
    assert.equal(result.unknown, undefined);
    for (let i = 0; i < 40 && alive(orphan); i += 1) await sleepMs(100);
    assert.equal(alive(orphan), false, 'orphan of the stand survived');
    assert.equal(alive(bystander), true, 'a process of another directory was killed');
    assert.equal(alive(bare.pid), true, 'a process without any path was killed');
    for (const pid of lookalikes)
      assert.equal(
        alive(pid),
        true,
        'a process whose path only resembles the stand dir was killed',
      );
    assert.ok(
      result.found.every((f) => !lookalikes.includes(f.pid)),
      JSON.stringify(result),
    );
    // Каталог теперь удаляется: рабочий каталог сироты его больше не держит.
    rmSync(root, { recursive: true, force: false, maxRetries: 5, retryDelay: 200 });
  });

  it(
    'Linux: сирота, чьё имя запуска каталога не называет, но чей TMPDIR лежит под ним, снимается по окружению; чужой TMPDIR цел',
    { skip: process.platform !== 'linux' && 'нужен /proc/<pid>/environ' },
    async () => {
      const root = temp('adk-envown-');
      const other = temp('adk-envforeign-');
      const elsewhere = temp('adk-envscripts-');
      mkdirSync(join(root, 'tmp'));
      const launch = async (name, tmpdir) => {
        const script = join(elsewhere, `${name}.mjs`);
        writeFileSync(script, WORKER(join(elsewhere, `${name}.pid`)));
        const run = spawnSync(process.execPath, ['-e', LAUNCH, script], {
          windowsHide: true,
          env: { ...process.env, TMPDIR: tmpdir },
        });
        assert.equal(run.status, 0);
        const pid = await pidIn(join(elsewhere, `${name}.pid`));
        spawned.add(pid);
        return pid;
      };
      const owned = await launch('owned', join(root, 'tmp'));
      const foreign = await launch('foreign', other);

      const result = reapStandOwned(root);

      const hit = result.found.find((f) => f.pid === owned);
      assert.ok(hit, JSON.stringify(result));
      assert.match(hit.why, /^environment temp dir: /);
      assert.ok(result.killed.includes(owned), JSON.stringify(result));
      assert.deepEqual(result.left, []);
      for (let i = 0; i < 40 && alive(owned); i += 1) await sleepMs(100);
      assert.equal(alive(owned), false, 'the orphan marked only by TMPDIR survived');
      assert.equal(alive(foreign), true, 'a process with a TMPDIR of another directory was killed');
    },
  );

  it('без процессов под каталогом — пусто и без ошибки', () => {
    const root = temp('adk-empty-');
    assert.deepEqual(reapStandOwned(root), { found: [], killed: [], left: [], spared: [] });
  });

  it('процесс, который снять не вышло, остаётся в `left` с причиной, а не тихо пропадает', async () => {
    const root = temp('adk-stuck-');
    writeFileSync(join(root, 'stuck.mjs'), WORKER(join(root, 'stuck.pid')));
    const stuck = await orphanOf(join(root, 'stuck.mjs'), join(root, 'stuck.pid'));
    // Сигнал не доходит (подмена внешней границы): процесс жив после снятия.
    const result = reapStandOwned(root, { kill: () => undefined, wait: () => undefined });
    assert.deepEqual(
      result.left.map((l) => l.pid),
      [stuck],
    );
    assert.match(result.left[0].why, /command line/);
    kill(stuck);
  });

  it('поиск не ответил — это называется, а не «никого нет»', () => {
    const root = temp('adk-unknown-');
    const result = reapStandOwned(root, { readOwned: () => undefined });
    assert.match(result.unknown ?? '', /не ответил/);
  });

  it('сам процесс и его предки не снимаются, даже если называют каталог', async () => {
    const root = temp('adk-self-');
    const result = reapStandOwned(root, {
      readOwned: () => new Map([[process.pid, { why: 'self', ppid: 1, created: 1n }]]),
      kill: () => assert.fail('own pid must not be signalled'),
    });
    assert.deepEqual(result.killed, []);
    assert.deepEqual(result.left, []);
  });
});
