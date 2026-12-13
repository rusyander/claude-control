/**
 * Записи проверок задачи в каталог прогона (этап 13, судья строки «верификатор нашёл заложенное»):
 *
 *   node --test tools/qa/proof/collect-records.test.mjs
 *
 * git — настоящий (временный репозиторий и его копия-worktree): хранилище лежит в общем каталоге
 * git, и копия должна находить то же хранилище, что и основной репозиторий.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { armRowsOf, copyTaskRecords } from './collect.mjs';
import { harness, PROOF_DIR } from './harness.mjs';

function git(cwd, ...args) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

function repoWithRecords() {
  const root = mkdtempSync(join(tmpdir(), 'proof-records-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(
    repo,
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@t',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'base',
  );
  const shard = join(repo, '.git', 'agentdeck-verify', 'v2', 'records', 'ab');
  mkdirSync(shard, { recursive: true });
  const put = (name, body) => writeFileSync(join(shard, name), body);
  put('ab1.json', JSON.stringify({ id: 'ab1', taskId: 'parent' }));
  put('ab2.json', JSON.stringify({ id: 'ab2', taskId: 'child' }));
  put('ab3.json', JSON.stringify({ id: 'ab3', taskId: 'other-task' }));
  put('ab4.json', '{"taskId": "parent"');
  put('ab5.log', JSON.stringify({ taskId: 'parent' }));
  writeFileSync(join(repo, '.git', 'agentdeck-verify', 'v2', 'records', 'stray.json'), '{}');
  const logs = join(repo, '.git', 'agentdeck-verify', 'v2', 'logs', 'ab');
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, 'ab1.log.gz'), 'log of ab1');
  writeFileSync(join(logs, 'ab3.log.gz'), 'log of ab3');
  return { root, repo };
}

test('records of the task and its children are copied, others and garbage are not', () => {
  const { root, repo } = repoWithRecords();
  try {
    const runDir = join(root, 'run');
    assert.equal(copyTaskRecords(repo, ['parent', 'child'], runDir), 2);
    assert.deepEqual(readdirSync(join(runDir, 'records')).sort(), ['ab1.json', 'ab2.json', 'logs']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the output log of a copied record travels beside it, a foreign record log does not', () => {
  const { root, repo } = repoWithRecords();
  try {
    const runDir = join(root, 'run');
    copyTaskRecords(repo, ['parent', 'child'], runDir);
    const logs = join(runDir, 'records', 'logs');
    assert.deepEqual(readdirSync(logs), ['ab1.log.gz']);
    assert.equal(readFileSync(join(logs, 'ab1.log.gz'), 'utf8'), 'log of ab1');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a worktree copy finds the store of the common git dir', () => {
  const { root, repo } = repoWithRecords();
  try {
    const copy = join(root, 'copy');
    git(repo, 'worktree', 'add', '-q', '-b', 'unit', copy);
    const runDir = join(root, 'run');
    assert.equal(copyTaskRecords(copy, ['parent'], runDir), 1);
    assert.deepEqual(readdirSync(join(runDir, 'records')).sort(), ['ab1.json', 'logs']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('no store, no git and no matching task leave no records dir', () => {
  const root = mkdtempSync(join(tmpdir(), 'proof-records-'));
  try {
    const runDir = join(root, 'run');
    assert.equal(copyTaskRecords(join(root, 'nowhere'), ['parent'], runDir), 0);
    const { root: r2, repo } = repoWithRecords();
    try {
      assert.equal(copyTaskRecords(repo, ['absent'], runDir), 0);
      assert.equal(existsSync(join(runDir, 'records')), false);
    } finally {
      rmSync(r2, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * Руки выбора модели (N2) через тот же мост, каким их берёт `collect` (`harness judge`): журнал
 * пишет настоящий писатель ядра (`proof/arms-fixture.ts`), суд ступени — настоящий `decideTier`.
 */
test('arm rows: one lowered and one ceiling unit, counted through the harness judge, weight 6/2 and 12/3', () => {
  const root = mkdtempSync(join(tmpdir(), 'proof-arms-'));
  try {
    const runDir = join(root, 'run');
    const w = spawnSync(
      process.execPath,
      ['--experimental-strip-types', '--no-warnings', join(PROOF_DIR, 'arms-fixture.ts'), runDir],
      { encoding: 'utf8' },
    );
    assert.equal(w.status, 0, w.stderr);
    const taskId = w.stdout.trim().split('\n').at(-1);
    const judged = harness('judge', 'ts-l-01', runDir, taskId);
    const rows = armRowsOf(judged);
    assert.deepEqual(
      rows.map(({ arm, units, firstPass, reviewBlocking, reviewMajor, models }) => ({
        arm,
        units,
        firstPass,
        reviewBlocking,
        reviewMajor,
        models,
      })),
      [
        {
          arm: 'lowered',
          units: 1,
          firstPass: '1/1',
          reviewBlocking: 1,
          reviewMajor: 1,
          models: ['claude-sonnet-5-5'],
        },
        {
          arm: 'ceiling',
          units: 1,
          firstPass: '0/1',
          reviewBlocking: 0,
          reviewMajor: 1,
          models: ['claude-opus-5-5'],
        },
      ],
    );
    // Одинаковые токены на каждом шаге: понижённая рука — Sonnet 5.5 + Opus 5.5 (2 + 4), потолочная —
    // три шага Opus 5.5 (12); без веса модели — 2 : 3.
    const [lowered, ceiling] = judged.arms;
    assert.ok(Math.abs(lowered.relCostW / lowered.relCost - 3) < 1e-9, 'lowered weight 6/2');
    assert.ok(Math.abs(ceiling.relCostW / ceiling.relCost - 4) < 1e-9, 'ceiling weight 12/3');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
