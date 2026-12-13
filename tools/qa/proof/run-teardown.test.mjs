// Уборка прогона не меняет его вердикт: EBUSY на рабочем каталоге и сбой шага — строки протокола.
// Запуск: node --test tools/qa/proof/run-teardown.test.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { dropRunDir, settle } from './run-teardown.mjs';

const busy = () => {
  const error = new Error('resource busy or locked');
  error.code = 'EBUSY';
  throw error;
};

test('dropRunDir: a busy work dir never throws, the verdict stays and a line is logged', () => {
  const lines = [];
  const calls = [];
  const ok = dropRunDir('C:/x/p10live-a', {
    log: (l) => lines.push(l),
    impl: {
      remove: (...a) => {
        calls.push(a);
        busy();
      },
      reap: () => ({ found: [{ pid: 4242, why: 'cwd' }] }),
    },
  });
  assert.equal(ok, false);
  assert.ok(calls.length >= 2, 'a second, patient attempt follows the reap');
  assert.ok(
    lines.some((l) => l.includes('4242')),
    'the holder is named',
  );
  assert.ok(lines.some((l) => l.includes('не снят') && l.includes('EBUSY')));
});

test('dropRunDir: a throwing drop is swallowed into a log line', () => {
  const lines = [];
  const ok = dropRunDir('C:/x/y', {
    log: (l) => lines.push(l),
    drop: () => busy(),
  });
  assert.equal(ok, false);
  assert.match(lines.join('\n'), /не снят.*EBUSY/);
});

test('dropRunDir: an idle dir is really removed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'run-teardown-'));
  assert.equal(dropRunDir(dir, { log: () => undefined }), true);
  assert.equal(existsSync(dir), false);
});

test('settle: a failing step is logged, the next one still runs', async () => {
  const lines = [];
  const order = [];
  const log = (l) => lines.push(l);
  assert.equal(await settle('снятие стенда', () => busy(), log), false);
  assert.equal(await settle('закрытие хранилища', async () => order.push('closed'), log), true);
  assert.deepEqual(order, ['closed']);
  assert.match(lines[0], /снятие стенда.*EBUSY/);
});

test('proof-run.mjs: the finally block has no bare rmSync of the work dir', () => {
  const src = readFileSync(new URL('../proof-run.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /\brmSync\(workDir/);
  assert.doesNotMatch(src, /^\s*await st\.close\(\);/m);
});
