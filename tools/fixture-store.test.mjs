/**
 * Прогрев хранилища pnpm синтетики эталона (`fixture-store.mjs`): офлайн-проверка, докачка только
 * при промахе, метка по пину и отпечатку lockfile, окружение без настроек pnpm родителя. pnpm здесь
 * подменён записью вызовов; настоящий путь (пустое хранилище → установка синтетики `--offline`
 * красная, после прогрева зелёная) проверен вживую, ручной кейс блока «Тесты».
 *
 *   node --test tools/fixture-store.test.mjs
 */
import assert from 'node:assert/strict';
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
import { join, resolve } from 'node:path';
import { test } from 'node:test';

import { childEnv, SYNTHETIC_DIR, warmFixtureStore } from './fixture-store.mjs';

const PIN = '10.28.0';
const LOCK = "lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n";
const WORKSPACE = "packages:\n  - 'packages/*'\n";

/** Корень-заготовка с шаблонами синтетики (или без них). */
function fakeRoot(t, { lock = LOCK, templates = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fixture-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (!templates) return dir;
  const synthetic = join(dir, SYNTHETIC_DIR);
  mkdirSync(synthetic, { recursive: true });
  writeFileSync(
    join(synthetic, 'package.json.tmpl'),
    `{\n  "name": "ledgerly",\n  "packageManager": "pnpm@${PIN}",\n  "private": true\n}\n`,
  );
  writeFileSync(join(synthetic, 'pnpm-lock.yaml.tmpl'), lock);
  writeFileSync(join(synthetic, 'pnpm-workspace.yaml.tmpl'), WORKSPACE);
  return dir;
}

/** pnpm-заглушка: коды по порядку вызовов, каждый вызов — аргументы, каталог и его файлы. */
function fakePnpm(codes) {
  const calls = [];
  const pnpm = (args, cwd, env) => {
    calls.push({
      args,
      env,
      cwd,
      files: Object.fromEntries(
        readdirSync(cwd).map((f) => [f, readFileSync(join(cwd, f), 'utf8')]),
      ),
    });
    const code = codes[calls.length - 1] ?? 0;
    return {
      code,
      out: code === 0 ? 'ok' : `line\n ERR_PNPM_NO_OFFLINE_TARBALL  missing (call ${calls.length})`,
    };
  };
  return { pnpm, calls };
}

test('a warm store: one offline fetch in the synthetic root, a stamp, the temp root removed', (t) => {
  const root = fakeRoot(t);
  const { pnpm, calls } = fakePnpm([0]);
  const r = warmFixtureStore({ root, pnpm, env: {} });
  assert.equal(r.state, 'warm');
  assert.deepEqual(
    calls.map((c) => c.args),
    [['fetch', '--offline']],
  );
  const files = calls[0].files;
  assert.match(files['package.json'], new RegExp(`"packageManager": "pnpm@${PIN}"`));
  assert.equal(files['pnpm-lock.yaml'], LOCK);
  assert.equal(files['pnpm-workspace.yaml'], WORKSPACE);
  assert.ok(existsSync(r.stamp), 'stamp written');
  assert.ok(!existsSync(calls[0].cwd), 'temp synthetic root removed');
});

test('a cold store: the offline fetch misses, the online fetch fills it, the stamp says filled', (t) => {
  const root = fakeRoot(t);
  const { pnpm, calls } = fakePnpm([1, 0]);
  const r = warmFixtureStore({ root, pnpm, env: {} });
  assert.equal(r.state, 'filled');
  assert.deepEqual(
    calls.map((c) => c.args),
    [['fetch', '--offline'], ['fetch']],
  );
  assert.match(readFileSync(r.stamp, 'utf8'), / filled\n$/);
});

test('both fetches fail: the error carries the pnpm tail, no stamp is left', (t) => {
  const root = fakeRoot(t);
  const { pnpm } = fakePnpm([1, 1]);
  assert.throws(
    () => warmFixtureStore({ root, pnpm, env: {} }),
    /ERR_PNPM_NO_OFFLINE_TARBALL\s+missing \(call 2\)/,
  );
  const { pnpm: again, calls } = fakePnpm([0]);
  assert.equal(warmFixtureStore({ root, pnpm: again, env: {} }).state, 'warm');
  assert.equal(calls.length, 1, 'no stamp from the failed run: the store is checked again');
});

test('a stamp skips pnpm; --force checks again', (t) => {
  const root = fakeRoot(t);
  warmFixtureStore({ root, pnpm: fakePnpm([0]).pnpm, env: {} });
  const { pnpm, calls } = fakePnpm([0]);
  assert.equal(warmFixtureStore({ root, pnpm, env: {} }).state, 'stamped');
  assert.equal(calls.length, 0);
  assert.equal(warmFixtureStore({ root, pnpm, env: {}, force: true }).state, 'warm');
  assert.equal(calls.length, 1);
});

test('a changed fixture lockfile or another store dir is checked again', (t) => {
  const root = fakeRoot(t);
  const first = warmFixtureStore({ root, pnpm: fakePnpm([0]).pnpm, env: {} });
  writeFileSync(join(root, SYNTHETIC_DIR, 'pnpm-lock.yaml.tmpl'), `${LOCK}packages: {}\n`);
  const { pnpm, calls } = fakePnpm([0, 0]);
  const second = warmFixtureStore({ root, pnpm, env: {} });
  assert.equal(second.state, 'warm');
  assert.notEqual(second.stamp, first.stamp);
  const store = join(root, 'store');
  const third = warmFixtureStore({ root, pnpm, env: {}, storeDir: store });
  assert.equal(third.state, 'warm');
  assert.deepEqual(calls[1].args, ['fetch', '--offline', '--store-dir', resolve(store)]);
  assert.notEqual(third.stamp, second.stamp);
});

test('the child pnpm gets no pnpm settings of the parent, in any letter case', (t) => {
  const env = {
    PATH: '/bin',
    HOME: '/home/node',
    npm_config_user_agent: 'pnpm/12.21.0',
    NPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS: 'false',
    pnpm_config_store_dir: '/elsewhere',
    npm_package_name: '@agentdeck/core',
  };
  assert.deepEqual(childEnv(env), { PATH: '/bin', HOME: '/home/node' });
  const root = fakeRoot(t);
  const { pnpm, calls } = fakePnpm([0]);
  warmFixtureStore({ root, pnpm, env });
  assert.deepEqual(calls[0].env, { PATH: '/bin', HOME: '/home/node' });
});

test('no synthetic templates: nothing to warm, pnpm is not started', (t) => {
  const { pnpm, calls } = fakePnpm([0]);
  assert.equal(
    warmFixtureStore({ root: fakeRoot(t, { templates: false }), pnpm, env: {} }).state,
    'absent',
  );
  assert.equal(calls.length, 0);
});
