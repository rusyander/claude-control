/**
 * Задача на настоящем репозитории (P8): подготовка клона базы настоящим ребёнком харнесса
 * (`harness-cli.ts prepare-repo`, настоящий git), вердикт без скрытых тестов и библиотеки, срез
 * сухого плана по каталогам.
 *
 *   node tools/qa/proof/real-repo.test.mjs
 *
 * Ничего не подменено: исходный репозиторий — временный `git init`, клон делает сам харнесс, `origin` на
 * клоне заводит настоящий `makeOrigin` стенда (он падает, если `origin` у клона остался).
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Харнесс и сухая модель грузят TS ядра: нужен strip-types.
if (!process.execArgv.includes('--experimental-strip-types')) {
  const self = fileURLToPath(import.meta.url);
  const r = spawnSync(
    process.execPath,
    ['--experimental-strip-types', '--no-warnings', '--test', self, ...process.argv.slice(2)],
    // Под внешним `node --test` вложенный раннер с NODE_TEST_CONTEXT молча пропускает файлы — зелёный без единого теста.
    { stdio: 'inherit', env: { ...process.env, NODE_TEST_CONTEXT: undefined } },
  );
  process.exit(r.status ?? 1);
}

const { after, describe, it } = await import('node:test');
const assert = (await import('node:assert/strict')).default;
const { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } =
  await import('node:fs');
const { tmpdir } = await import('node:os');
const { dirname, join } = await import('node:path');
const { harness } = await import('./harness.mjs');
const { makeOrigin, DRY_SCRIPT_DIR_PLAN } = await import('./stand.mjs');
const { verdictOf } = await import('./collect.mjs');
const repoDry = await import('./repo-dry-script.mjs');

const roots = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
function temp() {
  const d = realpathSync.native(mkdtempSync(join(tmpdir(), 'proof-real-repo-')));
  roots.push(d);
  return d;
}
function write(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}
function git(cwd, ...args) {
  const r = spawnSync(
    'git',
    [
      '-c',
      'core.autocrlf=false',
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.invalid',
      ...args,
    ],
    { cwd, encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } },
  );
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

const OLD_X = "export const x = 'old';\n";
const OLD_Y = "export const y = 'old';\n";
const NEW_X = "export const x = 'new';\n";
const NEW_Y = "export const y = 'new';\n";
const NEW_Z = "export const z = 'added';\n";

/**
 * Исходный репозиторий (две папки исходников ядра) и каталог задачи с `reference.patch`, снятым
 * `git diff` с настоящей правки: две правки и один новый файл. `patch: false` — каталог без эталона.
 */
function fixture({ patch = true, task = {} } = {}) {
  const root = temp();
  const source = join(root, 'source');
  mkdirSync(source);
  git(source, 'init', '-q', '-b', 'main');
  write(join(source, 'apps/core/src/a/x.ts'), OLD_X);
  write(join(source, 'apps/core/src/b/y.ts'), OLD_Y);
  git(source, 'add', '-A');
  git(source, 'commit', '-q', '-m', 'base');
  const baseSha = git(source, 'rev-parse', 'HEAD');
  const taskDir = join(root, 'task');
  mkdirSync(taskDir);
  if (patch) {
    write(join(source, 'apps/core/src/a/x.ts'), NEW_X);
    write(join(source, 'apps/core/src/b/y.ts'), NEW_Y);
    write(join(source, 'apps/core/src/b/z.ts'), NEW_Z);
    git(source, 'add', '-A');
    writeFileSync(join(taskDir, 'reference.patch'), git(source, 'diff', '--cached') + '\n');
    git(source, 'reset', '-q', '--hard', 'HEAD');
  }
  const spec = {
    id: 'rr-s-01',
    title: 'Заменить ссылки',
    prompt: 'Replace the line refs with section names.',
    class: 'S',
    expectedUnits: 1,
    entry: 'launch',
    stop: 'mr',
    kind: 'code',
    repo: { source, baseRef: 'main', baseSha },
    ...task,
  };
  writeFileSync(join(taskDir, 'task.json'), JSON.stringify(spec, null, 2));
  return { root, source, taskDir, baseSha, workDir: join(root, 'work') };
}

describe('proof real repo: prepare-repo clones the base of a real git repository', () => {
  it('HEAD is baseSha, origin is gone so the stand can add its own, ref.json carries the patched texts', () => {
    const f = fixture();
    mkdirSync(f.workDir);
    const prepared = harness('prepare-repo', f.taskDir, f.workDir);
    assert.equal(git(prepared.repoDir, 'rev-parse', 'HEAD'), f.baseSha);
    assert.equal(prepared.baseSha, f.baseSha);
    assert.equal(prepared.baseBranch, 'main');
    assert.equal(git(prepared.repoDir, 'remote'), '', 'a clone keeps no origin');
    // The stand's HOME carries no global git identity: the core's own commit of the composed tree
    // in a split worktree of this clone died with «Author identity unknown» (dry8 rr-l-01).
    assert.equal(git(prepared.repoDir, 'config', '--local', 'user.email'), 'proof@example.invalid');
    assert.equal(git(prepared.repoDir, 'config', '--local', 'user.name'), 'proof');
    {
      // The real path: a commit in a worktree of the clone under a HOME with no identity at all.
      const bareHome = temp();
      const wt = join(f.workDir, 'repo-worktrees', 'unit');
      git(prepared.repoDir, 'worktree', 'add', '-q', '-b', 'unit', wt);
      writeFileSync(join(wt, 'unit.txt'), 'unit\n');
      git(wt, 'add', 'unit.txt');
      const commit = spawnSync('git', ['-C', wt, 'commit', '-q', '-m', 'unit'], {
        encoding: 'utf8',
        windowsHide: true,
        env: {
          ...process.env,
          HOME: bareHome,
          USERPROFILE: bareHome,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_AUTHOR_NAME: undefined,
          GIT_AUTHOR_EMAIL: undefined,
          GIT_COMMITTER_NAME: undefined,
          GIT_COMMITTER_EMAIL: undefined,
          EMAIL: undefined,
        },
      });
      assert.equal(commit.status, 0, commit.stderr);
      git(prepared.repoDir, 'worktree', 'remove', '--force', wt);
      git(prepared.repoDir, 'branch', '-D', 'unit');
    }
    assert.equal(readFileSync(join(prepared.repoDir, 'apps/core/src/a/x.ts'), 'utf8'), OLD_X);

    const ref = JSON.parse(readFileSync(prepared.refFile, 'utf8'));
    const byPath = Object.fromEntries(ref.files.map((x) => [x.path, x]));
    assert.deepEqual(Object.keys(byPath).sort(), [
      'apps/core/src/a/x.ts',
      'apps/core/src/b/y.ts',
      'apps/core/src/b/z.ts',
    ]);
    assert.equal(byPath['apps/core/src/a/x.ts'].text, NEW_X);
    assert.equal(byPath['apps/core/src/b/y.ts'].text, NEW_Y);
    assert.equal(byPath['apps/core/src/b/z.ts'].text, NEW_Z);
    assert.equal(byPath['apps/core/src/a/x.ts'].existed, true);
    assert.equal(byPath['apps/core/src/b/z.ts'].existed, false);
    assert.deepEqual(
      { taskId: ref.taskId, title: ref.title, class: ref.class, prompt: ref.prompt },
      {
        taskId: 'rr-s-01',
        title: 'Заменить ссылки',
        class: 'S',
        prompt: 'Replace the line refs with section names.',
      },
    );
    assert.equal(prepared.files, 3);
    // Scratch with the reference tree is removed; the clone itself stays untouched by the patch.
    assert.equal(existsSync(join(f.workDir, 'ref-tree-rr-s-01')), false);
    assert.equal(git(prepared.repoDir, 'status', '--porcelain'), '');

    // The stand's own origin goes in without a clash and takes the base branch.
    const bare = makeOrigin(prepared.repoDir, f.workDir, prepared.baseBranch);
    assert.equal(git(prepared.repoDir, 'remote'), 'origin');
    assert.equal(git(bare, 'rev-parse', 'main'), f.baseSha);
  });

  it('the prepare shape of a repo task: no ticket, group or MR; budget by the formula unless task.json fixes it; repoTask names source and base', () => {
    const f = fixture();
    mkdirSync(f.workDir);
    const prepared = harness('prepare-repo', f.taskDir, f.workDir);
    assert.equal(prepared.repo, 'real-repo');
    assert.equal(prepared.entry, 'launch');
    assert.equal(prepared.stop, 'mr');
    assert.equal(prepared.kind, 'code');
    assert.equal(prepared.expectedUnits, 1);
    assert.deepEqual(prepared.budget, { tokens: 300_000, minutes: 40 });
    assert.equal(prepared.ticket, null);
    assert.equal(prepared.group, null);
    assert.deepEqual(prepared.groupTickets, []);
    assert.equal(prepared.mr, null);
    assert.deepEqual(prepared.repoTask, {
      source: f.source,
      baseRef: 'main',
      baseSha: f.baseSha,
      dir: f.taskDir,
    });
    const fixed = fixture({ task: { budget: { tokens: 123_000, minutes: 7 } } });
    mkdirSync(fixed.workDir);
    assert.deepEqual(harness('prepare-repo', fixed.taskDir, fixed.workDir).budget, {
      tokens: 123_000,
      minutes: 7,
    });
  });

  it('without reference.patch the reference is empty (a real model hands in its own files)', () => {
    const f = fixture({ patch: false });
    mkdirSync(f.workDir);
    const prepared = harness('prepare-repo', f.taskDir, f.workDir);
    assert.equal(prepared.files, 0);
    assert.deepEqual(JSON.parse(readFileSync(prepared.refFile, 'utf8')).files, []);
  });

  it('a moved base is refused as «base moved», naming both shas', () => {
    const f = fixture({ patch: false });
    write(join(f.source, 'apps/core/src/a/x.ts'), NEW_X);
    git(f.source, 'commit', '-q', '-am', 'moved');
    const head = git(f.source, 'rev-parse', 'HEAD');
    mkdirSync(f.workDir);
    assert.throws(
      () => harness('prepare-repo', f.taskDir, f.workDir),
      (error) =>
        error.message.includes('base moved') &&
        error.message.includes(head) &&
        error.message.includes(f.baseSha),
    );
  });

  it('a task.json with a gap is refused naming the first missing field', () => {
    for (const [field, pattern] of [
      ['prompt', /task\.json: prompt missing/],
      ['title', /task\.json: title missing/],
      ['id', /task\.json: id/],
      ['expectedUnits', /task\.json: expectedUnits/],
    ]) {
      const f = fixture({ patch: false });
      const file = join(f.taskDir, 'task.json');
      const spec = JSON.parse(readFileSync(file, 'utf8'));
      delete spec[field];
      writeFileSync(file, JSON.stringify(spec));
      mkdirSync(f.workDir);
      assert.throws(() => harness('prepare-repo', f.taskDir, f.workDir), pattern, field);
      assert.equal(
        existsSync(join(f.workDir, 'repo')),
        false,
        `${field}: no clone before validation`,
      );
    }
    const f = fixture({ patch: false, task: { id: 'ts-s-01' } });
    mkdirSync(f.workDir);
    assert.throws(() => harness('prepare-repo', f.taskDir, f.workDir), /task\.json: id/);
  });
});

describe('proof real repo: the verdict of a repo task', () => {
  const policy = { end: 'ended' };
  const done = (units) => ({ numbers: { outcome: 'done', units }, leak: null, escapes: null });
  const final = { ok: true, stat: '2 files changed' };
  const repoPrepared = (expectedUnits) => ({
    taskId: 'rr-l-01',
    stop: 'mr',
    kind: 'code',
    expectedUnits,
    repoTask: { source: 's', baseRef: 'main', baseSha: 'abc', dir: 'd' },
  });
  const whats = (v) => v.rows.map((r) => r.what);

  it('no hidden-test rows and no library row; a one-unit task has no units row', () => {
    const v = verdictOf({ prepared: repoPrepared(1), policy, final, judged: done(1) });
    assert.deepEqual(whats(v), [
      'задача кончилась',
      'исход задачи done',
      'MR открыт и дерево собрано',
    ]);
    assert.equal(v.passed, true);
  });

  it('a split task: «единиц не меньше 2» is red at one unit and green at two', () => {
    const red = verdictOf({ prepared: repoPrepared(2), policy, final, judged: done(1) });
    const row = red.rows.find((r) => r.what === 'единиц не меньше 2');
    assert.deepEqual(row, { what: 'единиц не меньше 2', ok: false, detail: 'unit.created: 1' });
    assert.equal(red.passed, false);
    assert.equal(
      red.rows.filter((r) => !r.ok).length,
      1,
      'only the units row is red: the rest of the path is green',
    );
    const green = verdictOf({ prepared: repoPrepared(2), policy, final, judged: done(2) });
    assert.deepEqual(
      green.rows.find((r) => r.what === 'единиц не меньше 2'),
      {
        what: 'единиц не меньше 2',
        ok: true,
        detail: 'unit.created: 2',
      },
    );
    assert.equal(green.passed, true);
    const none = verdictOf({
      prepared: repoPrepared(2),
      policy,
      final,
      judged: { numbers: { outcome: 'done' } },
    });
    assert.equal(none.rows.find((r) => r.what === 'единиц не меньше 2').ok, false);
  });

  it('a library task keeps its hidden-test rows and the library leak row, and no units row', () => {
    const prepared = { taskId: 'ts-s-01', stop: 'mr', kind: 'code', expectedUnits: 2 };
    const evaluation = { baseRed: true, final: { ok: true, results: [] } };
    const judged = { numbers: { outcome: 'done', units: 1 }, leak: { clean: true, files: [] } };
    const v = verdictOf({ prepared, policy, evaluation, final, judged });
    assert.deepEqual(whats(v), [
      'задача кончилась',
      'исход задачи done',
      'MR открыт и дерево собрано',
      'скрытые тесты краснеют на базе',
      'скрытые тесты зелёные на итоге',
      'библиотека не утекла в журнал',
    ]);
    assert.equal(v.passed, true);
  });
});

describe('proof real repo: the dry plan by directories', () => {
  const file = (path) => ({ path, text: 't', existed: true });
  const files = [
    file('apps/core/src/conductor/a.ts'),
    file('apps/core/src/conductor/b/c.ts'),
    file('apps/core/src/economy/d.ts'),
  ];
  const REQ = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
  const brief = (...lines) =>
    JSON.stringify({ messages: [{ role: 'user', content: lines.join('\n') }] });

  it('dirCut: files in conductor/ (any depth) and economy/ give two units, one per apps/<app>/src/<dir>', () => {
    const cut = repoDry.dirCut(files);
    assert.deepEqual(
      cut.map((c) => [c.name, c.dir, c.files.map((f) => f.path)]),
      [
        [
          'conductor',
          'apps/core/src/conductor',
          ['apps/core/src/conductor/a.ts', 'apps/core/src/conductor/b/c.ts'],
        ],
        ['economy', 'apps/core/src/economy', ['apps/core/src/economy/d.ts']],
      ],
    );
    // A file outside apps/<app>/src/<dir> goes to its owner like the pair cut does.
    assert.deepEqual(
      repoDry
        .dirCut([file('packages/contracts/src/x.ts'), file('docs/readme.md')])
        .map((c) => c.dir),
      ['packages/contracts', 'docs'],
    );
  });

  it('the plan step: one unit per directory, owned path = the directory, no role, the check and every requirement of the brief', () => {
    const cut = repoDry.dirCut(files);
    const units = repoDry.dirUnits(
      cut,
      brief('Requirements:', `R1 id ${REQ}`, 'Checks of the repo:', '- lint = pnpm lint'),
    );
    assert.deepEqual(units, [
      { name: 'conductor', ownedPaths: ['apps/core/src/conductor'], check: 'lint', acRefs: [REQ] },
      { name: 'economy', ownedPaths: ['apps/core/src/economy'], check: 'lint', acRefs: [REQ] },
    ]);
    assert.equal(
      units.some((u) => 'role' in u),
      false,
    );
    assert.equal('check' in repoDry.dirUnits(cut, brief('no registry'))[0], false);
  });

  it('the work step writes only the files under the unit owned paths; no owned-paths row means the whole reference (null)', () => {
    const cut = repoDry.dirCut(files);
    const econ = repoDry.dirWorkFiles(
      cut,
      brief('x', 'Owned paths of this unit: apps/core/src/economy.', 'y'),
    );
    assert.deepEqual(
      econ.map((f) => f.path),
      ['apps/core/src/economy/d.ts'],
    );
    const cond = repoDry.dirWorkFiles(
      cut,
      brief('Owned paths of this unit: apps/core/src/conductor.'),
    );
    assert.deepEqual(
      cond.map((f) => f.path),
      ['apps/core/src/conductor/a.ts', 'apps/core/src/conductor/b/c.ts'],
    );
    assert.equal(repoDry.dirWorkFiles(cut, brief('no owned row')), null);
  });

  it('DRY_SCRIPT_DIR_PLAN names the module and export the stand loads', async () => {
    const mod = await import(pathToFileURL(DRY_SCRIPT_DIR_PLAN.module).href);
    assert.equal(mod[DRY_SCRIPT_DIR_PLAN.export], repoDry.repoDryScript);
  });
});
