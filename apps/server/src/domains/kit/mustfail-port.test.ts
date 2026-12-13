import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { builtinKitDir } from './service.ts';

/**
 * `tools/mustfail.mjs` набора: подбор тестов {tests}-раннером не из vitest/jest, Python-граф импортов (src-раскладка,
 * относительные импорты, conftest.py), правка только комментариев вне выборки, красная база не живёт в памяти,
 * зависший откат режется по времени (пол — MUSTFAIL_HANG_FLOOR_MS), ошибка сборки — RED·symbol, а таймаут
 * добивает осиротевший хвост раннера целиком. Доказательство — CLI над одноразовым репозиторием, без моков.
 */

// AGENTDECK_KIT_UNDER_TEST — копия набора для прогона «красный до» против старого кода; без неё — встроенный.
const MUSTFAIL = join(
  process.env.AGENTDECK_KIT_UNDER_TEST || builtinKitDir(),
  'tools',
  'mustfail.mjs',
);
const repos: string[] = [];
/** Процессы, которые тест мог оставить живыми: добиваются в afterAll, даже если проверка упала. */
const spawned: number[] = [];
const alive = (pid: number) => {
  try {
    return pid > 0 && process.kill(pid, 0);
  } catch {
    return false;
  }
};
afterAll(() => {
  for (const pid of spawned)
    if (alive(pid))
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* уже нет */
      }
  for (const d of repos) rmSync(d, { recursive: true, force: true });
});

// {tests}-раннер: пишет каждый вызов в runs.log, тест-файл — модуль, возвращающий true.
const SEL_RUNNER = `const fs = require('fs');
const files = process.argv.slice(2);
fs.appendFileSync(__dirname + '/runs.log', files.join(' ') + '\\n');
if (!files.length) { console.log('No test files found'); process.exit(1); }
let failed = false;
for (const f of files) {
  let ok = false;
  try { ok = require('./' + f)() === true; } catch (e) { console.log(String(e)); }
  console.log((ok ? 'PASS ' : 'FAIL ') + f);
  if (!ok) failed = true;
}
process.exit(failed ? 1 : 0);
`;
// Тело раннера, гоняющего тест-файлы как SEL_RUNNER, но без журнала вызовов.
const RUN_ALL =
  "let bad = false;\nfor (const f of process.argv.slice(2)) { let ok = false; try { ok = require('./' + f)() === true; } catch {} " +
  "console.log((ok ? 'PASS ' : 'FAIL ') + f); if (!ok) bad = true; }\nprocess.exit(bad ? 1 : 0);\n";
const TRACKED = [
  'src/calc.js',
  'src/money/fmt.js',
  'src/lone/orphan.js',
  'src/deep/widget.js',
  'src/index.js',
  'src/constants.js',
];

function selRepo(extra: Record<string, string> = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kit-mustfail-port-')));
  repos.push(dir);
  const git = (...a: string[]) =>
    execFileSync(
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
  const write = (rel: string, text: string) => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  };
  const read = (rel: string) => readFileSync(join(dir, rel), 'utf8');
  git('init', '-q');
  write('.gitignore', 'runs.log\n*.pid\n');
  write('run.cjs', SEL_RUNNER);
  write('src/calc.js', "require('./deep/widget.js');\nmodule.exports = (a) => a + 1;\n");
  write('src/calc.test.js', "module.exports = () => require('./calc.js')(1) === 3;\n");
  write('src/other.test.js', 'module.exports = () => true;\n');
  write('src/money/fmt.js', 'module.exports = (n) => String(n);\n');
  write(
    'tests/fmt.test.js',
    "/**\n * @covers money/fmt.js\n */\nmodule.exports = () => require('../src/money/fmt.js')(1) === '1.00';\n",
  );
  write('src/lone/orphan.js', 'module.exports = () => 1;\n');
  write('src/deep/widget.js', 'module.exports = () => 1;\n');
  write('tests/w2.test.js', "module.exports = () => require('../src/deep/widget.js')() === 5;\n");
  write('src/index.js', "export * from './calc.js';\n");
  write('src/constants.js', 'export const A = 1;\n');
  for (const [rel, text] of Object.entries(extra)) write(rel, text);
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  write('src/calc.js', "require('./deep/widget.js');\nmodule.exports = (a) => a + 2;\n");
  write('src/money/fmt.js', 'module.exports = (n) => n.toFixed(2);\n');
  write('src/lone/orphan.js', 'module.exports = () => 2;\n');
  write('src/deep/widget.js', 'module.exports = () => 5;\n');
  write('src/index.js', "export * from './calc.js';\nexport * from './money/fmt.js';\n");
  write('src/constants.js', 'export const A = 2;\n');
  const snap = () => TRACKED.map(read).join('|');
  const before = snap();
  return { dir, write, read, intact: () => snap() === before };
}
type Repo = ReturnType<typeof selRepo>;

const run = (r: Repo, args: string[], env: Record<string, string> = {}) => {
  const p = spawnSync(process.execPath, [MUSTFAIL, '--cwd', r.dir, '--base', 'HEAD', ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      AGENTDECK_VERIFY_LEDGER: 'off',
      AGENTDECK_VERIFY_LEDGER_LOCK: '',
      ...env,
    },
  });
  return { status: p.status, out: `${p.stdout}${p.stderr}` };
};
const row = (out: string, file: string) =>
  out.split('\n').find((l) => l.startsWith(`| ${file}`)) ?? '';
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

describe('mustfail набора: подбор тестов и Python-граф', () => {
  it('{tests}-раннер не из vitest/jest гоняет каждый названный путь — файл, не напечатанный раннером, не «молчит»', () => {
    const r = selRepo();
    r.write(
      'quiet.cjs',
      // Печатает только первый файл: остальные идут молча, как у node --test.
      "const files = process.argv.slice(2);\nconsole.log('ran ' + files[0]);\nlet bad = false;\n" +
        "for (const f of files) { let ok = false; try { ok = require('./' + f)() === true; } catch {} if (!ok) bad = true; }\n" +
        'process.exit(bad ? 1 : 0);\n',
    );
    const v = run(r, [
      '--cmd',
      'node quiet.cjs {tests}',
      '--files',
      'src/calc.js,src/money/fmt.js',
    ]);
    expect(v.out).not.toMatch(/the runner (?:does|did) not run/);
    expect(row(v.out, 'src/calc.js'), v.out).toMatch(/\| RED /);
    expect(row(v.out, 'src/money/fmt.js'), v.out).toMatch(/\| RED /);
    expect(r.intact()).toBe(true);
  }, 120_000);

  it('Python src-раскладка: свой тест в tests/ корня, относительный импорт, conftest.py, честное «тестов нет»', () => {
    const r = selRepo({
      'svc/pyproject.toml': '[project]\nname = "svc"\n',
      'svc/src/pkg/__init__.py': '',
      'svc/src/pkg/core/__init__.py': '',
      'svc/src/pkg/core/own.py': 'def f():\n    return 1\n',
      'svc/tests/test_own.py': '# expect: svc/src/pkg/core/own.py NEW\n',
      'svc/src/pkg/core/used.py': 'def g():\n    return 1\n',
      'svc/src/pkg/api.py': 'from .core.used import g\n',
      'svc/tests/unit/test_api.py':
        'from pkg.api import g\n# expect: svc/src/pkg/core/used.py NEW\n',
      'svc/src/pkg/core/sub.py': 'def s():\n    return 1\n',
      'svc/src/pkg/agg.py': 'from .core import sub\n',
      'svc/tests/unit/test_agg.py':
        'from pkg.agg import sub\n# expect: svc/src/pkg/core/sub.py NEW\n',
      'svc/src/pkg/core/fixt.py': 'def k():\n    return 1\n',
      'svc/tests/conftest.py': 'from pkg.core.fixt import k\n',
      'svc/src/pkg/core/lonely.py': 'def z():\n    return 1\n',
    });
    r.write(
      'py.cjs',
      `const fs = require('fs');
let bad = false;
for (const f of process.argv.slice(2)) {
  const m = /expect: (\\S+) (\\S+)/.exec(fs.readFileSync(f, 'utf8'));
  const ok = !m || fs.readFileSync(m[1], 'utf8').includes(m[2]);
  console.log((ok ? 'PASS ' : 'FAIL ') + f);
  if (!ok) bad = true;
}
process.exit(bad ? 1 : 0);
`,
    );
    const names = ['own', 'used', 'sub', 'fixt', 'lonely'];
    const py = (f: string) => `svc/src/pkg/core/${f}.py`;
    const def = { own: 'f', used: 'g', sub: 's', fixt: 'k', lonely: 'z' } as Record<string, string>;
    for (const n of names) r.write(py(n), `def ${def[n]}():\n    return 2  # NEW\n`);
    const v = run(r, ['--cmd', 'node py.cjs {tests}', '--files', names.map(py).join(',')]);
    expect(row(v.out, py('own')), v.out).toMatch(/\| RED .*own test/);
    expect(row(v.out, py('used')), v.out).toMatch(/\| RED .*import graph/);
    // `from .core import sub` — имя из списка импорта — это модуль core/sub.py.
    expect(row(v.out, py('sub')), v.out).toMatch(/\| RED .*import graph/);
    expect(v.out).toMatch(/fixt\.py ← import graph/);
    expect(row(v.out, py('lonely')), v.out).toMatch(/GREEN.*no tests/);
    expect(r.intact()).toBe(true);
  }, 120_000);

  it('правка только комментариев или пробелов — вне выборки и названа; правка строки или отступа Python — в выборке', () => {
    const r = selRepo({
      'src/cmt.js': 'module.exports = () => { if (1) return 1; };\n',
      'src/gof.go': 'package x\n\nfunc F() int {\n  if true {\n    return 1\n  }\n  return 0\n}\n',
      'src/doc.py': 'def f():\n    """old"""\n    if 1:\n        return 1\n',
      'src/str.js': 'module.exports = () => { if (1) return "a // b"; };\n',
      'src/sql.py': 'Q = """select 1"""\ndef f():\n    if Q:\n        return Q\n',
      'src/ind.py': 'def f(x):\n    if x:\n        x = 1\n    return x\n',
    });
    r.write(
      'src/cmt.js',
      '// a new comment\nmodule.exports = () => {\n  if (1) return 1; /* note */\n};\n',
    );
    r.write(
      'src/gof.go',
      'package x\n\nfunc F() int {\n\tif true {\n\t\treturn 1\n\t}\n\treturn 0 // why\n}\n',
    );
    r.write('src/doc.py', 'def f():\n    """new"""\n    if 1:  # why\n        return 1\n');
    r.write('src/str.js', 'module.exports = () => { if (1) return "a // c"; };\n');
    r.write('src/sql.py', 'Q = """select 2"""\ndef f():\n    if Q:\n        return Q\n');
    r.write('src/ind.py', 'def f(x):\n    if x:\n        x = 1\n        return x\n');
    const v = run(r, ['--cmd', 'node run.cjs {tests}', '--max', '40']);
    for (const f of ['src/cmt.js', 'src/gof.go', 'src/doc.py']) {
      expect(v.out, f).toMatch(new RegExp(`comments or whitespace only[^\\n]*${esc(f)}`));
      expect(row(v.out, f), f).toBe('');
    }
    for (const f of ['src/str.js', 'src/sql.py', 'src/ind.py'])
      expect(v.out, f).toMatch(new RegExp(`${esc(f)} ←`));
    expect(r.intact()).toBe(true);
  }, 120_000);
});

describe('mustfail набора: красная база', () => {
  it('база красная от сломанного окружения — вердикт не запоминается; окружение починили — меряется заново → RED', () => {
    const r = selRepo();
    r.write(
      'envrun.cjs',
      "const fs = require('fs');\n" +
        "if (fs.existsSync('.git/broken')) { console.log('FAIL src/calc.test.js > env is broken'); process.exit(1); }\n" +
        RUN_ALL,
    );
    writeFileSync(join(r.dir, '.git', 'broken'), '');
    const broken = run(r, ['--cmd', 'node envrun.cjs {tests}', '--files', 'src/calc.js']);
    expect(row(broken.out, 'src/calc.js'), broken.out).toMatch(
      /GREEN.*beyond those failing before it/,
    );
    rmSync(join(r.dir, '.git', 'broken'));
    const healed = run(r, ['--cmd', 'node envrun.cjs {tests}', '--files', 'src/calc.js']);
    expect(row(healed.out, 'src/calc.js'), healed.out).toMatch(/\| RED /);
    expect(healed.out).not.toMatch(/baseline from the memo/);
    expect(r.intact()).toBe(true);
  }, 120_000);

  it('красная база дороже трети бюджета остаётся в памяти для продолжения и так и названа', () => {
    const r = selRepo();
    r.write(
      'slow.cjs',
      "setTimeout(() => { console.log('FAIL src/calc.test.js > needs a remote'); process.exit(1); }, 1000);\n",
    );
    const args = ['--cmd', 'node slow.cjs {tests}', '--files', 'src/calc.js', '--budget', '0.02'];
    run(r, args);
    const again = run(r, args);
    expect(again.out).toMatch(/baseline from the memo RED \(.*--fresh\)/);
    expect(r.intact()).toBe(true);
  }, 120_000);
});

describe('mustfail набора: зависший откат и ошибка сборки', () => {
  it('зависший откат режется по времени и назван UNCHECKED; следующий файл получает вердикт в бюджете', () => {
    const r = selRepo();
    r.write(
      'hang.cjs',
      "const fs = require('fs');\nif (!fs.readFileSync('src/calc.js', 'utf8').includes('a + 2')) setInterval(() => {}, 1000);\n" +
        `else {\n${RUN_ALL}}\n`,
    );
    const v = run(
      r,
      [
        '--cmd',
        'node hang.cjs {tests}',
        '--files',
        'src/calc.js,src/money/fmt.js',
        '--budget',
        '0.5',
      ],
      { MUSTFAIL_HANG_FLOOR_MS: '2000' },
    );
    expect(row(v.out, 'src/calc.js'), v.out).toMatch(
      /UNCHECKED.*cut by time: the revert hangs or runs far longer than the baseline/,
    );
    expect(row(v.out, 'src/money/fmt.js'), v.out).toMatch(/\| RED /);
    expect(r.intact()).toBe(true);
  }, 150_000);

  it('пол MUSTFAIL_HANG_FLOOR_MS: откат, идущий много дольше базы, но в пределах пола, получает вердикт, не UNCHECKED', () => {
    const r = selRepo();
    // Откат идёт ~3 с при базе в доли секунды: без пола срок был бы ≈1,5×база и вердикт пропал бы.
    r.write(
      'slowrev.cjs',
      "const fs = require('fs');\nconst go = () => {\n" +
        RUN_ALL.replace(/^/gm, '  ') +
        "};\nif (!fs.readFileSync('src/calc.js', 'utf8').includes('a + 2')) setTimeout(go, 3000);\nelse go();\n",
    );
    const v = run(r, ['--cmd', 'node slowrev.cjs {tests}', '--files', 'src/calc.js'], {
      MUSTFAIL_HANG_FLOOR_MS: '12000',
    });
    expect(row(v.out, 'src/calc.js'), v.out).toMatch(/\| RED /);
    expect(r.intact()).toBe(true);
  }, 120_000);

  it('откат, на котором не собирается код, — RED·symbol, никогда не «covered»', () => {
    const r = selRepo();
    r.write(
      'build.cjs',
      "const fs = require('fs');\nif (!fs.readFileSync('src/calc.js', 'utf8').includes('a + 2')) {\n" +
        "  console.log('./license.go:191:12: cannot use x (variable of type string) as sql.NullString value in argument to q');\n" +
        "  console.log('FAIL\\tsvc/internal [build failed]');\n  process.exit(1);\n}\nconsole.log('ok');\n",
    );
    const v = run(r, ['--cmd', 'node build.cjs {tests}', '--files', 'src/calc.js']);
    const line = row(v.out, 'src/calc.js');
    expect(line, v.out).toMatch(
      /RED·symbol.*the import or the build failed on the reverted symbol/,
    );
    expect(line).not.toMatch(/— covered/);
    expect(r.intact()).toBe(true);
  }, 120_000);

  it('длинная команда проверки (>9k символов) идёт файлом-скриптом: Git Bash не режет её посреди кавычки', () => {
    // Windows + Git Bash: `bash -c "<cmd>"` длиннее ~9k символов приходит обрезанным — кавычка не
    // закрыта, база красная без единого теста. На POSIX и под cmd.exe команда проходит и так.
    const r = selRepo();
    const pad = 'x'.repeat(12_000);
    const v = run(r, [
      '--cmd',
      `node -e 0 '${pad}' && node run.cjs {tests}`,
      '--files',
      'src/calc.js',
    ]);
    expect(v.out).not.toMatch(/unexpected EOF/);
    expect(row(v.out, 'src/calc.js'), v.out.slice(-2000)).toMatch(/\| RED /);
    expect(r.intact()).toBe(true);
  }, 120_000);

  it('таймаут добивает осиротевший хвост раннера, держащий stdout: прогон возвращается, хвост убит', () => {
    const r = selRepo();
    r.write(
      'orphan.cjs',
      "const fs = require('fs');\nif (!fs.readFileSync('src/calc.js', 'utf8').includes('a + 2')) {\n" +
        "  fs.writeFileSync('tail.pid', String(process.pid));\n" +
        "  const g = require('child_process').spawn(process.execPath, ['-e', 'require(\"fs\").writeFileSync(\"orphan.pid\", String(process.pid)); setTimeout(() => {}, 40000)'], { stdio: 'inherit', windowsHide: true });\n" +
        "  g.on('spawn', () => {\n    try { process.kill(process.ppid); } catch {}\n    setTimeout(() => process.exit(0), 40000);\n  });\n" +
        `} else {\n${RUN_ALL}}\n`,
    );
    // cmd.exe как оболочка на Windows: родитель хвоста — ровно тот корень, что запустил инструмент.
    const shellEnv: Record<string, string> =
      process.platform === 'win32'
        ? { SHELL: join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe') }
        : {};
    const t0 = Date.now();
    const v = run(
      r,
      [
        '--cmd',
        'node orphan.cjs {tests}',
        '--files',
        'src/calc.js',
        '--budget',
        '0.5',
        '--timeout',
        '3000',
      ],
      { MUSTFAIL_HANG_FLOOR_MS: '2000', ...shellEnv },
    );
    const took = Date.now() - t0;
    const pids = ['tail.pid', 'orphan.pid'].map((f) =>
      existsSync(join(r.dir, f)) ? Number(r.read(f)) : 0,
    );
    spawned.push(...pids.filter((p) => p > 0));
    expect(took, v.out).toBeLessThan(30_000);
    expect(row(v.out, 'src/calc.js'), v.out).toMatch(/UNCHECKED.*cut by time/);
    expect(
      pids.every((p) => p > 0),
      `pids ${pids}`,
    ).toBe(true);
    expect(pids.filter(alive), `alive of ${pids}`).toEqual([]);
    expect(r.intact()).toBe(true);
  }, 120_000);
});
