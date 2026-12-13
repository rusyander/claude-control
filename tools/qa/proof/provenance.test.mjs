/**
 * Снимок дерева рабочего каталога (`workTreeSha`) под одновременными прогонами (D8): три прогона за
 * 16 с, и `git write-tree` одного упал «unable to write file .git/objects/… Permission denied» — на
 * Windows git, пишущий тот же объект, что и соседний процесс, получает отказ ОС. Снимок пишет объекты
 * в личный каталог прогона: одновременные снимки не сталкиваются и общее хранилище не растёт; отказ
 * записи назван причиной.
 *
 *   node --test tools/qa/proof/provenance.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { workTreeSha } from './provenance.mjs';

// Дочерний процесс теста: ждёт общего мгновения и снимает дерево — так снимки идут разом, как у
// прогонов, стартовавших вместе.
if (process.env.PROOF_TREE_WORKER) {
  const at = Number(process.env.PROOF_TREE_AT);
  while (Date.now() < at);
  try {
    console.log(`ok ${workTreeSha(process.env.PROOF_TREE_REPO)}`);
  } catch (error) {
    console.log(`ERR ${String(error?.message ?? error).replace(/\s+/g, ' ')}`);
  }
  process.exit(0);
}

const self = fileURLToPath(import.meta.url);
const roots = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
/**
 * Git без личной настройки владельца: подпись коммитов (`commit.gpgsign`), `core.hooksPath` и
 * `init.templateDir` на чужой машине уронили бы или повесили подготовку репозитория.
 */
const emptyConfigDir = mkdtempSync(join(tmpdir(), 'proof-gitcfg-'));
roots.push(emptyConfigDir);
writeFileSync(join(emptyConfigDir, 'gitconfig'), '');
// Пустой файл, а не `os.devNull`: git на Windows не открывает `\\.\nul` как конфиг.
const isolatedGit = {
  GIT_CONFIG_GLOBAL: join(emptyConfigDir, 'gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1',
};
function git(repo, ...args) {
  const r = spawnSync('git', args, {
    cwd: repo,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, ...isolatedGit },
  });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}
/** Репозиторий с коммитом базы; грязь добавляет `dirty`. */
function repoWithBase() {
  const repo = mkdtempSync(join(tmpdir(), 'proof-tree-'));
  roots.push(repo);
  git(repo, 'init', '-q', '--template=');
  git(repo, 'config', 'user.email', 'proof@example.com');
  git(repo, 'config', 'user.name', 'proof');
  for (let i = 0; i < 60; i++) {
    mkdirSync(join(repo, 'base', `d${i % 6}`), { recursive: true });
    writeFileSync(join(repo, 'base', `d${i % 6}`, `f${i}.txt`), `base ${i}\n`);
  }
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'base');
  return repo;
}
/** Грязь раунда: новые файлы, одинаковые для всех снимков, — каждый пишет те же НОВЫЕ объекты. */
function dirty(repo, round, files = 200) {
  for (let i = 0; i < files; i++) {
    const d = join(repo, `round${round}`, `d${i % 20}`);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, `f${i}.txt`), `round ${round} file ${i} ${'x'.repeat(i % 40)}\n`);
  }
}
const looseObjects = (repo) => Number(/^count: (\d+)/m.exec(git(repo, 'count-objects', '-v'))[1]);
/** Дерево по-старому: `add -A` во временном индексе и `write-tree` в общее хранилище. */
function plainTreeSha(repo) {
  const dir = mkdtempSync(join(tmpdir(), 'proof-plain-'));
  roots.push(dir);
  const env = { ...process.env, GIT_INDEX_FILE: join(dir, 'index') };
  assert.equal(spawnSync('git', ['add', '-A'], { cwd: repo, env }).status, 0);
  return spawnSync('git', ['write-tree'], { cwd: repo, env, encoding: 'utf8' }).stdout.trim();
}
/** `workers` снимков одного дерева разом, в отдельных процессах. */
function captureAtOnce(repo, workers) {
  const at = Date.now() + 1500;
  return Promise.all(
    Array.from(
      { length: workers },
      () =>
        new Promise((done) => {
          const child = spawn(process.execPath, [self], {
            env: {
              ...process.env,
              PROOF_TREE_WORKER: '1',
              PROOF_TREE_AT: String(at),
              PROOF_TREE_REPO: repo,
            },
            windowsHide: true,
          });
          let out = '';
          child.stdout.on('data', (b) => (out += b));
          child.stderr.on('data', (b) => (out += b));
          // `close`, а не `exit`: к `exit` потоки stdio ребёнка могут быть ещё не дочитаны.
          child.on('error', (e) => done(`ERR ${e.message}`));
          child.on('close', () => done(out.trim()));
        }),
    ),
  );
}

describe(
  'proof provenance: work tree snapshot under concurrent runs (D8)',
  { timeout: 240_000 },
  () => {
    it('12 runs snapshot the same dirty tree at the same instant: none fails, all get the plain tree sha, the shared object store does not grow', async () => {
      const repo = repoWithBase();
      for (const round of [1, 2]) {
        dirty(repo, round);
        const before = looseObjects(repo);
        const outs = await captureAtOnce(repo, 12);
        const failed = outs.filter((o) => !o.startsWith('ok '));
        assert.deepEqual(failed, [], `раунд ${round}: ${failed.length} из 12 снимков упали`);
        const shas = new Set(outs.map((o) => o.slice(3)));
        assert.equal(shas.size, 1, [...shas].join(' '));
        assert.equal(looseObjects(repo), before, 'снимок не пишет в общее .git/objects');
        assert.equal([...shas][0], plainTreeSha(repo));
      }
    });

    it('the snapshot covers untracked and modified files, skips .gitignore, and leaves the real index and status alone', () => {
      const repo = repoWithBase();
      writeFileSync(join(repo, '.gitignore'), 'ignored.txt\n');
      writeFileSync(join(repo, 'ignored.txt'), 'secret\n');
      writeFileSync(join(repo, 'base', 'd0', 'f0.txt'), 'changed\n');
      writeFileSync(join(repo, 'new.txt'), 'new\n');
      const status = git(repo, 'status', '--porcelain');
      const sha = workTreeSha(repo);
      assert.equal(git(repo, 'status', '--porcelain'), status);
      assert.equal(sha, plainTreeSha(repo));
      assert.notEqual(sha, git(repo, 'rev-parse', 'HEAD^{tree}'));
      assert.doesNotMatch(git(repo, 'ls-tree', '--name-only', sha), /ignored\.txt/);
    });

    it('a write the OS refuses is retried, then named with its cause; any other git failure is not retried', () => {
      const repo = repoWithBase();
      const calls = [];
      const denied = (_repo, args) => {
        calls.push(args[0]);
        if (args[0] === 'rev-parse') return '.git/x';
        throw new Error(
          `git ${args.join(' ')}: error: unable to write file .git/objects/26/b5: Permission denied`,
        );
      };
      assert.throws(
        () => workTreeSha(repo, { git: denied, pauseMs: 1 }),
        /дерево рабочего каталога не снято: ОС отказала git в записи объекта \(3 попытки\).+Permission denied/,
      );
      assert.equal(calls.filter((c) => c === 'add').length, 3);
      // Отказ один раз — повтор снимает дерево.
      let first = true;
      const once = (r, args, env) => {
        if (args[0] === 'add' && first) {
          first = false;
          throw new Error('git add -A: error: unable to write file x: Permission denied');
        }
        return spawnSync('git', args, {
          cwd: r,
          env: { ...process.env, ...env },
          encoding: 'utf8',
        }).stdout.trim();
      };
      assert.equal(workTreeSha(repo, { git: once, pauseMs: 1 }), plainTreeSha(repo));
      const broken = [];
      assert.throws(
        () =>
          workTreeSha(repo, {
            git: (_r, args) => {
              broken.push(args[0]);
              if (args[0] === 'rev-parse') return '.git/x';
              throw new Error('git add -A: fatal: not a git repository');
            },
            pauseMs: 1,
          }),
        /^Error: git add -A: fatal: not a git repository$/,
      );
      assert.equal(broken.filter((c) => c === 'add').length, 1);
    });

    it('attempts below one still snapshot once; the refusal text counts attempts in correct Russian', () => {
      const repo = repoWithBase();
      let adds = 0;
      const denied = (_repo, args) => {
        if (args[0] === 'rev-parse') return '.git/x';
        if (args[0] === 'add') adds += 1;
        throw new Error('git add -A: error: unable to write file x: Permission denied');
      };
      assert.throws(
        () => workTreeSha(repo, { git: denied, attempts: 0, pauseMs: 1 }),
        /\(1 попытка\)/,
      );
      assert.equal(adds, 1);
      assert.throws(
        () => workTreeSha(repo, { git: denied, attempts: 5, pauseMs: 1 }),
        /\(5 попыток\)/,
      );
    });

    it('F-111: attempts that is not a finite number falls back to three instead of retrying forever', () => {
      const repo = repoWithBase();
      for (const attempts of [Number.NaN, Number.POSITIVE_INFINITY, undefined]) {
        let adds = 0;
        const denied = (_repo, args) => {
          if (args[0] === 'rev-parse') return '.git/x';
          if (args[0] === 'add') {
            adds += 1;
            // Без фикса цикл не кончается: обрыв по счётчику делает красный тест, а не зависший.
            if (adds > 10) throw new Error('git add -A: fatal: loop never ended');
          }
          throw new Error('git add -A: error: unable to write file x: Permission denied');
        };
        assert.throws(
          () => workTreeSha(repo, { git: denied, attempts, pauseMs: 1 }),
          /\(3 попытки\)/,
          String(attempts),
        );
        assert.equal(adds, 3, String(attempts));
      }
    });

    it('F-27: an inherited relative GIT_ALTERNATE_OBJECT_DIRECTORIES entry is resolved against the working directory of git (the copy root), the way git itself reads it', () => {
      const repo = repoWithBase();
      const saved = process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
      process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES = '../elsewhere';
      const seen = [];
      try {
        const sha = workTreeSha(repo, {
          git: (r, args, env) => {
            if (args[0] === 'add') seen.push(env.GIT_ALTERNATE_OBJECT_DIRECTORIES);
            return spawnSync('git', args, {
              cwd: r,
              env: { ...process.env, ...env },
              encoding: 'utf8',
            }).stdout.trim();
          },
        });
        assert.equal(sha, plainTreeSha(repo));
      } finally {
        if (saved === undefined) delete process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
        else process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES = saved;
      }
      const shared = resolve(repo, '.git', 'objects');
      // Корень дерева даёт сам git — в длинном написании (temp под `RUSYAN~1` и `rusyander` — один каталог).
      assert.deepEqual(seen, [
        [shared, resolve(realpathSync.native(repo), '../elsewhere')].join(delimiter),
      ]);
    });

    it('F-27: a blob that lives only in an external store named by a relative inherited entry is found — the snapshot equals the tree git writes with the same environment', () => {
      const repo = repoWithBase();
      const ext = mkdtempSync(join(tmpdir(), 'proof-ext-'));
      roots.push(ext);
      mkdirSync(join(ext, 'objects'));
      const file = join(repo, 'f.txt');
      writeFileSync(file, 'only in the external store\n');
      // Запись индекса не «гоночная»: файл старше индекса, `add -A` его не перехеширует.
      const past = new Date(Date.now() - 120_000);
      utimesSync(file, past, past);
      git(repo, 'add', 'f.txt');
      const blob = git(repo, 'hash-object', 'f.txt');
      const expected = plainTreeSha(repo);
      // Объект уходит из хранилища копии во внешнее: индекс на него ссылается, а в копии его нет.
      const loose = join(repo, '.git', 'objects', blob.slice(0, 2), blob.slice(2));
      mkdirSync(join(ext, 'objects', blob.slice(0, 2)));
      renameSync(loose, join(ext, 'objects', blob.slice(0, 2), blob.slice(2)));
      const saved = process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
      // Сосед копии в temp: от корня копии это `../proof-ext-…/objects`.
      process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES = join('..', basename(ext), 'objects');
      try {
        assert.equal(workTreeSha(repo), expected);
      } finally {
        if (saved === undefined) delete process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
        else process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES = saved;
      }
    });

    it('a repo given as a subdirectory: a relative inherited alternate is resolved from the work tree root, where git reads it', () => {
      const repo = repoWithBase();
      mkdirSync(join(repo, 'sub'));
      const ext = mkdtempSync(join(tmpdir(), 'proof-ext-'));
      roots.push(ext);
      mkdirSync(join(ext, 'objects'));
      const file = join(repo, 'f.txt');
      writeFileSync(file, 'only in the external store, sub case\n');
      const past = new Date(Date.now() - 120_000);
      utimesSync(file, past, past);
      git(repo, 'add', 'f.txt');
      const blob = git(repo, 'hash-object', 'f.txt');
      const expected = plainTreeSha(repo);
      const loose = join(repo, '.git', 'objects', blob.slice(0, 2), blob.slice(2));
      mkdirSync(join(ext, 'objects', blob.slice(0, 2)));
      renameSync(loose, join(ext, 'objects', blob.slice(0, 2), blob.slice(2)));
      const saved = process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
      process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES = join('..', basename(ext), 'objects');
      try {
        assert.equal(workTreeSha(join(repo, 'sub')), expected);
      } finally {
        if (saved === undefined) delete process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
        else process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES = saved;
      }
    });

    it('a huge finite attempts count is capped at ten', () => {
      const repo = repoWithBase();
      let adds = 0;
      const denied = (_repo, args) => {
        if (args[0] === 'rev-parse') return '.git/x';
        if (args[0] === 'add') {
          adds += 1;
          // Без рамки цикл идёт 1e9 кругов: обрыв по счётчику делает красный тест, а не зависший.
          if (adds > 50) throw new Error('git add -A: fatal: loop never ended');
        }
        throw new Error('git add -A: error: unable to write file x: Permission denied');
      };
      assert.throws(
        () => workTreeSha(repo, { git: denied, attempts: 1e9, pauseMs: 0 }),
        /\(10 попыток\)/,
      );
      assert.equal(adds, 10);
    });

    it('a pause that is not a finite number does not make the wait endless', () => {
      // `Atomics.wait` блокирует цикл событий, поэтому проверка идёт в дочернем процессе со сроком.
      const script = `
        import { workTreeSha } from ${JSON.stringify(new URL('./provenance.mjs', import.meta.url).href)};
        const denied = (_r, args) => {
          if (args[0] === 'rev-parse') return '.git/x';
          throw new Error('git add -A: error: unable to write file x: Permission denied');
        };
        for (const pauseMs of [Number.NaN, Number.POSITIVE_INFINITY]) {
          try { workTreeSha('.', { git: denied, attempts: 2, pauseMs }); } catch {}
        }
        console.log('done');
      `;
      const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
        encoding: 'utf8',
        timeout: 20_000,
        windowsHide: true,
      });
      assert.equal(r.status, 0, `${r.error ?? ''} ${r.stderr}`);
      assert.match(r.stdout, /done/);
    });
  },
);
