/**
 * Замер риска в тени (N4) на настоящих данных:
 *
 *   node --test tools/qa/proof/risk-replay.test.mjs
 *
 * Библиотека — все 22 задачи v1 через тот же мост, что у CLI (`harness risk-library`): у каждого
 * куска есть ступень, и ни один кусок M/L/XL со своими путями не остался `unknown`. Прогон — журнал
 * настоящим писателем ядра (`arms-fixture.ts`) через `harness risk-run`. Проверка нарушений краснеет
 * на подложенной строке: проверка, не умеющая покраснеть, ничего не доказывает.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PROOF_DIR } from './harness.mjs';
import { latestRunDirs, libraryRisk, replayProblems, runRisk } from './risk-replay.mjs';

test('run choice: the latest by startedAt wins, a renamed old copy sorting last by name does not', () => {
  const root = mkdtempSync(join(tmpdir(), 'proof-risk-pick-'));
  try {
    const put = (name, run) => {
      mkdirSync(join(root, name));
      writeFileSync(join(root, name, 'run.json'), JSON.stringify(run));
    };
    put('ts-s-01-2026-11-16T10-00-00', { libraryTask: 'ts-s-01', startedAt: 2000 });
    // Копия старого прогона под именем, которое по алфавиту стоит последним.
    put('ts-s-01-zz-copy', { libraryTask: 'ts-s-01', startedAt: 1000 });
    // Без времени начала у одного из прогонов — порядок задачи по имени.
    put('ts-m-01-a', { libraryTask: 'ts-m-01', startedAt: 5000 });
    put('ts-m-01-b', { libraryTask: 'ts-m-01' });
    const picked = latestRunDirs(root)
      .map((d) => d.slice(root.length + 1))
      .sort();
    assert.deepEqual(picked, ['ts-m-01-b', 'ts-s-01-2026-11-16T10-00-00']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('library: every unit of the 22 tasks gets a tier, none of M/L/XL with owned paths is unknown', () => {
  const rows = libraryRisk();
  assert.equal(new Set(rows.map((r) => r.task)).size, 22);
  assert.deepEqual(replayProblems(rows), []);
  const at = (task, unit) => rows.find((r) => r.task === task && r.unit === unit)?.decision;
  // Миграция в своих путях — R3; задача про миграцию поднимает и соседний кусок.
  assert.equal(at('be-m-01', 'migrations').tier, 'R3');
  assert.equal(at('be-m-01', 'internal').tier, 'R3');
  // Маршрут API в тексте — публичный контракт: R2, даже под проверкой.
  assert.equal(at('ts-m-02', 'packages/api').tier, 'R2');
  // Механика под тестами без признаков риска — R1.
  assert.deepEqual(
    { tier: at('py-s-01', 'tools/report').tier, kind: at('py-s-01', 'tools/report').workKind },
    { tier: 'R1', kind: 'code-mechanical' },
  );
  // Документ рядом с кодом — вид docs, ступень поднял текст задачи.
  assert.equal(at('ts-l-01', 'CONTRIBUTING.md').workKind, 'docs');
});

test('run: units come from unit.created of the frozen journal, with owned paths and role', () => {
  const root = mkdtempSync(join(tmpdir(), 'proof-risk-run-'));
  try {
    const runDir = join(root, 'run');
    const w = spawnSync(
      process.execPath,
      ['--experimental-strip-types', '--no-warnings', join(PROOF_DIR, 'arms-fixture.ts'), runDir],
      { encoding: 'utf8' },
    );
    assert.equal(w.status, 0, w.stderr);
    const coreTaskId = w.stdout.trim().split('\n').at(-1);
    writeFileSync(join(runDir, 'run.json'), JSON.stringify({ coreTaskId, libraryTask: 'ts-s-01' }));
    const rows = runRisk(runDir);
    assert.equal(rows.length, 2);
    for (const r of rows) {
      assert.deepEqual(r.ownedPaths, ['src/a.ts']);
      assert.equal(r.source, 'run');
      assert.equal(r.decision.unknown, false);
      assert.equal(r.decision.workKind, 'code-mechanical');
      // Решения класса в журнале нет: покрытие не прочитано — R2, а не R1.
      assert.equal(r.decision.tier, 'R2');
    }
    assert.deepEqual(replayProblems(rows), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the problem check turns red on a planted unknown M unit and on a row without a tier', () => {
  const row = (over) => ({
    source: 'run',
    task: 'ts-m-01',
    class: 'M',
    unit: 'api',
    ownedPaths: ['packages/api'],
    decision: { tier: 'R2', unknown: false },
    ...over,
  });
  assert.deepEqual(replayProblems([row({})]), []);
  assert.equal(replayProblems([row({ decision: { tier: 'R2', unknown: true } })]).length, 1);
  assert.equal(replayProblems([row({ decision: { unknown: false } })]).length, 1);
  // Без своих путей неизвестность честна: это не нарушение замера.
  assert.deepEqual(
    replayProblems([row({ ownedPaths: [], decision: { tier: 'R2', unknown: true } })]),
    [],
  );
});
