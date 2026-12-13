/**
 * Снятие дерева стенда не ждёт «поднимающуюся сессию», которой нет: `token` в корне дома ядра — токен
 * самого ядра, а не признак хоста сессии. Принятый за него дом держал `reapStandTree` все `settleMs`
 * у любого стенда моложе 30 с (`stop()` у проверки `throwaway-stand-removal` — 20 с без нагрузки,
 * 256 с под нагрузкой). Настоящая сессия с `token` без `host.json` по-прежнему ждётся.
 *
 *   node --test tools/qa/throwaway-stand-reap.test.mjs
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { reapStandTree } from './throwaway-stand.mjs';

const scratch = [];
after(() => {
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});
/** Снимка процессов нет и убивать нечего: тест видит только ожидание, не процессы. */
const impl = { readTable: () => [] };

function standRoot() {
  const root = mkdtempSync(join(tmpdir(), 'stand-reap-'));
  scratch.push(root);
  return root;
}

describe('reapStandTree: ожидание поднимающегося хоста', () => {
  it('дом ядра со своим токеном и без процессов: снятие кончается сразу, а не по сроку settleMs', () => {
    const root = standRoot();
    const home = join(root, 'core-home');
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'procs.json'), '{}\n');
    writeFileSync(join(home, 'token'), 'core-own-token');
    const started = Date.now();
    const result = reapStandTree(root, { settleMs: 6_000, impl });
    const took = Date.now() - started;
    assert.deepEqual(result.launching, []);
    assert.ok(took < 3_000, `снятие ждало ${took} мс при пустом доме ядра`);
  });

  it('сессия с `token` без `host.json` и свежей записью ждётся до срока и называется поднимающейся', () => {
    const root = standRoot();
    const home = join(root, 'core-home');
    const session = join(home, 'tasks', 't1', 'sessions', 's1');
    mkdirSync(session, { recursive: true });
    writeFileSync(join(home, 'procs.json'), '{}\n');
    writeFileSync(join(home, 'token'), 'core-own-token');
    writeFileSync(join(session, 'token'), 'session-token');
    const started = Date.now();
    const result = reapStandTree(root, { settleMs: 1_000, impl });
    const took = Date.now() - started;
    assert.deepEqual(result.launching, [session]);
    assert.ok(took >= 1_000, `снятие не дождалось хоста: ${took} мс`);
  });

  /** Дом ядра и сессия `s1` под ним; `mark` дописывает файлы сессии, `age` — возраст токена в секундах. */
  function standWithSession(files, ageSeconds = 0) {
    const root = standRoot();
    const home = join(root, 'core-home');
    const session = join(home, 'tasks', 't1', 'sessions', 's1');
    mkdirSync(session, { recursive: true });
    writeFileSync(join(home, 'procs.json'), '{}\n');
    writeFileSync(join(home, 'token'), 'core-own-token');
    for (const name of files) writeFileSync(join(session, name), 'x');
    if (ageSeconds > 0) {
      const past = new Date(Date.now() - ageSeconds * 1000);
      for (const name of files) utimesSync(join(session, name), past, past);
    }
    return { root, session };
  }

  it('F-113: a session token older than the launch window (30 s) is not awaited — the host is gone or never came', () => {
    const { root } = standWithSession(['token'], 60);
    const started = Date.now();
    const result = reapStandTree(root, { settleMs: 6_000, impl });
    assert.deepEqual(result.launching, []);
    assert.ok(Date.now() - started < 3_000, 'старая запись удержала снятие');
  });

  it('F-113: the `spec.json` marker alone (a fresh one) also names a launching session', () => {
    const { root, session } = standWithSession(['spec.json']);
    const result = reapStandTree(root, { settleMs: 800, impl });
    assert.deepEqual(result.launching, [session]);
  });

  for (const record of ['host.json', 'exit.json', 'host.err']) {
    it(`F-113: a session with \`${record}\` next to a fresh token is not launching (the host has written itself)`, () => {
      const { root } = standWithSession(['token', record]);
      const started = Date.now();
      const result = reapStandTree(root, { settleMs: 6_000, impl });
      assert.deepEqual(result.launching, []);
      assert.ok(Date.now() - started < 3_000, `${record} не снял ожидание хоста`);
    });
  }

  it('a fresh `token` in `sessions/<id>/base-probe` (the base-probe host) is awaited like a session one', () => {
    const root = standRoot();
    const home = join(root, 'core-home');
    const probe = join(home, 'tasks', 't1', 'sessions', 's1', 'base-probe');
    mkdirSync(probe, { recursive: true });
    writeFileSync(join(home, 'procs.json'), '{}\n');
    writeFileSync(join(home, 'token'), 'core-own-token');
    writeFileSync(join(probe, 'token'), 'probe-token');
    const started = Date.now();
    const result = reapStandTree(root, { settleMs: 1_000, impl });
    assert.deepEqual(result.launching, [probe]);
    assert.ok(Date.now() - started >= 1_000, 'снятие не дождалось хоста замера базы');
  });

  it('F-115: a core home that crashed after `token` and before `procs.json` is not taken for a launching session', () => {
    const root = standRoot();
    const home = join(root, 'core-home');
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'token'), 'core-own-token');
    const started = Date.now();
    const result = reapStandTree(root, { settleMs: 6_000, impl });
    assert.deepEqual(result.launching, []);
    assert.ok(
      Date.now() - started < 3_000,
      `снятие ждало упавший дом ядра ${Date.now() - started} мс`,
    );
  });
});
