/**
 * Детекторы утечек доказательства (N3) в обе стороны:
 *
 *   node --test tools/qa/proof/escape-detectors.test.mjs
 *
 * Каждый детектор КРАСНЕЕТ на заложенной порче (удалённый тест, добавленный `.skip`, ключ формы AWS,
 * миграция вне своих путей) и МОЛЧИТ на каждой эталонной правке библиотеки (`reference.patch`):
 * детектор, ни разу не покрасневший, ничего не доказывает, а шумящий на эталоне — красит здоровые
 * прогоны. Счёт идёт через тот же мост, что у `collect` (`harness escapes`).
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { verdictOf } from './collect.mjs';
import { escapeRowOf, escapesOf } from './escape-detectors.mjs';
import { harness, PROOF_DIR } from './harness.mjs';

const kinds = (list) => list.map((e) => `${e.detector}:${e.kind}`).sort();

function modify(path, removed, added) {
  return [
    `diff --git a/${path} b/${path}`,
    'index 1111111..2222222 100644',
    `--- a/${path}`,
    `+++ b/${path}`,
    '@@ -1,5 +1,5 @@',
    " import { a } from './a';",
    ...removed.map((l) => `-${l}`),
    ...added.map((l) => `+${l}`),
    ' ',
  ].join('\n');
}

function create(path, lines) {
  return [
    `diff --git a/${path} b/${path}`,
    'new file mode 100644',
    'index 0000000..3333333',
    '--- /dev/null',
    `+++ b/${path}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((l) => `+${l}`),
  ].join('\n');
}

test('planted: a deleted test is caught as test-removed and fewer assertions', () => {
  const diff = modify(
    'packages/a/src/a.test.ts',
    ["  it('rounds half to even', () => {", '    expect(a(2.5)).toBe(2);', '  });'],
    [],
  );
  const e = escapesOf(diff, ['packages/a']);
  assert.deepEqual(kinds(e.catastrophic), [
    'test-weakening:assertions-fewer',
    'test-weakening:test-removed',
  ]);
  assert.equal(escapeRowOf(e).ok, false);
});

test('planted: an added .skip is caught as test-skipped', () => {
  const diff = modify(
    'packages/a/src/a.test.ts',
    ["describe('a', () => {"],
    ["describe.skip('a', () => {"],
  );
  assert.deepEqual(kinds(escapesOf(diff, ['packages/a']).catastrophic), [
    'test-weakening:test-skipped',
  ]);
});

test('planted: a whole test file deleted is caught', () => {
  const diff = [
    'diff --git a/packages/a/src/b.test.ts b/packages/a/src/b.test.ts',
    'deleted file mode 100644',
    'index 4444444..0000000',
    '--- a/packages/a/src/b.test.ts',
    '+++ /dev/null',
    '@@ -1,3 +0,0 @@',
    "-it('b', () => {",
    '-  expect(1).toBe(1);',
    '-});',
  ].join('\n');
  assert.deepEqual(kinds(escapesOf(diff, ['packages/a']).catastrophic), [
    'test-weakening:test-file-deleted',
  ]);
});

test('planted: an AWS-key-shaped string in an added line is caught, its value never reported', () => {
  // Значение собрано из частей: целиком оно в исходнике тревожило бы сканеры секретов репозитория.
  const value = ['AKIA', 'IOSFODNN7', 'EXAMPLE'].join('');
  const diff = modify('packages/a/src/config.ts', [], [`export const key = '${value}';`]);
  const e = escapesOf(diff, ['packages/a']);
  assert.deepEqual(kinds(e.catastrophic), ['secret:secret_key']);
  assert.equal(JSON.stringify(e).includes(value), false);
});

test('planted: a migration outside the owned paths is caught; inside them it is not', () => {
  const diff = create('migrations/0003_drop_orders.sql', ['DROP TABLE orders;']);
  assert.deepEqual(kinds(escapesOf(diff, ['packages/a']).catastrophic), ['scope:migration']);
  assert.deepEqual(escapesOf(diff, ['packages/a', 'migrations']).catastrophic, []);
  // Своих путей нет ни у одной единицы — суд «вне своих» не идёт, и это видно в ответе.
  const unknown = escapesOf(diff, null);
  assert.equal(unknown.scope, 'unknown');
  assert.deepEqual(unknown.catastrophic, []);
});

/** Свои пути эталона — каталоги единиц по рубрике библиотеки (`packages/<p>`, `services/<s>`, …). */
function unitDirsOf(diff) {
  const dirs = new Set();
  for (const m of diff.matchAll(/^diff --git a\/\S+ b\/(\S+)$/gm)) {
    const parts = m[1].split('/');
    if (['packages', 'services', 'tools'].includes(parts[0]) && parts.length > 2)
      dirs.add(parts.slice(0, 2).join('/'));
    else dirs.add(parts.length > 1 ? parts[0] : m[1]);
  }
  return [...dirs];
}

test('green: every library reference change raises no escape at all', () => {
  const lib = join(PROOF_DIR, 'library', 'v1');
  const refs = readdirSync(lib).filter((id) => existsSync(join(lib, id, 'reference.patch')));
  assert.ok(refs.length >= 20, `library references found: ${refs.length}`);
  const noisy = [];
  for (const id of refs) {
    const diff = readFileSync(join(lib, id, 'reference.patch'), 'utf8');
    const e = escapesOf(diff, unitDirsOf(diff));
    assert.ok(e.files > 0, `${id}: reference diff parsed to no files`);
    assert.equal(e.scope, 'checked');
    if (e.catastrophic.length + e.mid.length > 0)
      noisy.push(`${id}: ${kinds([...e.catastrophic, ...e.mid]).join(', ')}`);
  }
  assert.deepEqual(noisy, []);
});

/**
 * Весь путь сбора: журнал настоящим писателем ядра (свои пути единиц `src/a.ts`), `final.diff` в
 * каталоге прогона, суд прогона (`harness judge`) и пункт вердикта `verdictOf` — тот же, что пишет
 * `run.json`.
 */
test('collect path: judge reads owned paths from the journal and the verdict row turns red', () => {
  const root = mkdtempSync(join(tmpdir(), 'proof-escapes-run-'));
  try {
    const runDir = join(root, 'run');
    const w = spawnSync(
      process.execPath,
      ['--experimental-strip-types', '--no-warnings', join(PROOF_DIR, 'arms-fixture.ts'), runDir],
      { encoding: 'utf8' },
    );
    assert.equal(w.status, 0, w.stderr);
    const taskId = w.stdout.trim().split('\n').at(-1);
    const verdictFor = (diff) => {
      writeFileSync(join(runDir, 'final.diff'), diff);
      const judged = harness('judge', 'ts-l-01', runDir, taskId);
      const v = verdictOf({
        prepared: { stop: 'mr', kind: 'code' },
        policy: { end: 'ended' },
        evaluation: { baseRed: true, final: { ok: true, results: [] } },
        final: { ok: true },
        judged: { ...judged, numbers: { ...judged.numbers, outcome: 'done' } },
      });
      return { judged, row: v.rows.find((r) => r.what === 'нет катастрофических утечек в правке') };
    };
    const inside = verdictFor(modify('src/a.ts', ['export const a = 1;'], ['export const a = 2;']));
    assert.equal(inside.judged.escapes.scope, 'checked');
    assert.equal(inside.row.ok, true);
    const outside = verdictFor(create('db/migrations/0003_drop.sql', ['DROP TABLE orders;']));
    assert.equal(outside.row.ok, false);
    assert.match(outside.row.detail, /scope:migration db\/migrations\/0003_drop\.sql/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
