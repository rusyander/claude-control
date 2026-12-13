// node tools/qa/proof/run-dir.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runDirNameOf } from './run-dir.mjs';

const NOW = new Date('2026-12-11T21:07:24.512Z');

test('runDirNameOf: two launches of one task in the same second get different directories', () => {
  const a = runDirNameOf('ts-l-01', { now: NOW, pid: 1111 });
  const b = runDirNameOf('ts-l-01', { now: NOW, pid: 2222 });
  assert.notEqual(a, b);
});

test('runDirNameOf: the same process twice in one second is still unique (random tail)', () => {
  // F-472: тот же процесс, та же секунда — ни одного столкновения (счётчик, а не удача случайных цифр).
  const names = new Set();
  for (let i = 0; i < 20000; i++) names.add(runDirNameOf('ts-l-01', { now: NOW, pid: 1111 }));
  assert.equal(names.size, 20000);
});

test('runDirNameOf: keeps the `<task>-<second>` prefix the freshness lookups filter on', () => {
  const name = runDirNameOf('ts-l-01', { now: NOW, pid: 1111, rand: 'abc' });
  assert.match(name, /^ts-l-01-2026-12-11T21-07-24-[0-9a-z]+abc$/);
  assert.ok(name.startsWith('ts-l-01-'));
});

test('proof-run.mjs builds its run directory through runDirNameOf, not from the bare second', () => {
  const src = readFileSync(new URL('../proof-run.mjs', import.meta.url), 'utf8');
  // F-473: связь проверяется по смыслу (каталог прогона строится через `runDirNameOf`), а не по одной
  // точной строке: перенос строки или смена порядка частей пути её не краснит.
  assert.match(src, /import\(['"]\.\/proof\/run-dir\.mjs['"]\)/);
  assert.match(src, /const runDir\s*=[^;]*runDirNameOf\(\s*opts\.task\s*\)/);
  assert.doesNotMatch(src, /toISOString\(\)\.replace\(\/\[:\.\]\/g, '-'\)\.slice\(0, 19\)/);
});

test('runDirNameOf: names of later seconds sort after earlier ones', () => {
  const early = runDirNameOf('t-1', {
    now: new Date('2026-12-11T21:07:24Z'),
    pid: 99999,
    rand: 'fff',
  });
  const late = runDirNameOf('t-1', { now: new Date('2026-12-11T21:07:25Z'), pid: 1, rand: '000' });
  assert.ok(early < late);
});
