import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import type { CheckEntry } from '@agentdeck/contracts/core/records';
import { afterAll, describe, expect, it } from 'vitest';
import { currentOs } from '../../platform/os-kind.ts';
import { readRepoView } from '../../platform/repo-view.ts';
import { findVitestEntry } from '../mutate/vitest-runner.ts';
import { runCheck } from '../run/run.ts';
import { detectProfile } from './detect.ts';
import { PROFILE_VIEW_SPEC } from './inputs.ts';

/**
 * (d) rr-l-01 на настоящем pnpm 12 и vitest: команда CI `pnpm -r --filter … test` бросает пакеты
 * при первом упавшем, и красный медленного пакета не назван и не сосчитан, а запись выглядела
 * законченной. Проверка `ci:` из профиля гонит её с `--no-bail` (вердикт тот же — красный, но
 * каждый выбранный пакет доходит до итога), а вывод брошенного прогона — незаконченный: итога
 * упавших нет, повтора по имени нет. Профиль читается с диска, прогон — `runCheck` из корня.
 *
 * @covers verifier/profile/ci/generic.ts
 * @covers verifier/run/failing.ts
 */

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function pinned(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of [
    'PATH',
    'Path',
    'PATHEXT',
    'SystemRoot',
    'SYSTEMROOT',
    'windir',
    'ComSpec',
    'APPDATA',
    'LOCALAPPDATA',
    'HOME',
    'USERPROFILE',
    'TEMP',
    'TMP',
  ])
    if (process.env[name] !== undefined) env[name] = process.env[name]!;
  for (const name of ['PATH', 'Path'])
    if (env[name] !== undefined)
      env[name] = env[name]
        .split(delimiter)
        .filter((p) => !/node_modules/.test(p))
        .join(delimiter);
  env.npm_config_offline = 'true';
  return env;
}

function repoPackageManager(): string {
  const manifest = JSON.parse(
    readFileSync(join(import.meta.dirname, '../../../../../package.json'), 'utf8'),
  ) as { packageManager?: string };
  if (!manifest.packageManager) throw new Error('repo package.json declares no packageManager');
  return manifest.packageManager;
}

/** `a` красен сразу, `b` — красный и зелёный через 6 с, `core` вне селектора CI. */
function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'ws-nobail-'));
  roots.push(root);
  const write = (rel: string, text: string): void => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  write(
    'package.json',
    JSON.stringify({ name: 'mono', private: true, packageManager: repoPackageManager() }),
  );
  write('pnpm-workspace.yaml', "packages:\n  - 'packages/*'\n");
  write(
    '.github/workflows/ci.yml',
    "on: push\njobs:\n  ci:\n    steps:\n      - run: pnpm -r --filter '!core' test\n",
  );
  const vitest = findVitestEntry(import.meta.dirname);
  if (!vitest) throw new Error('vitest of the core not found');
  const tests: Record<string, string> = {
    a: "describe('a', () => {\n  it('fast red', () => { throw new Error('a red'); });\n});\n",
    b:
      'const late = () => new Promise((r) => setTimeout(r, 6000));\n' +
      "describe('b', () => {\n  it('late red', async () => { await late(); throw new Error('b red'); }, 20000);\n" +
      "  it('late green', async () => { await late(); }, 20000);\n});\n",
    core: "describe('core', () => {\n  it('own', () => {});\n});\n",
  };
  for (const [name, body] of Object.entries(tests)) {
    write(
      `packages/${name}/package.json`,
      JSON.stringify({ name, scripts: { test: 'vitest run' } }),
    );
    write(
      `packages/${name}/src/${name}.test.ts`,
      `import { describe, it } from 'vitest';\n${body}`,
    );
    mkdirSync(join(root, `packages/${name}/node_modules`), { recursive: true });
    symlinkSync(
      realpathSync(dirname(vitest)),
      join(root, `packages/${name}/node_modules/vitest`),
      'junction',
    );
    write(
      `packages/${name}/node_modules/.bin/vitest.cmd`,
      '@node "%~dp0/../vitest/vitest.mjs" %*\n',
    );
    write(
      `packages/${name}/node_modules/.bin/vitest`,
      '#!/bin/sh\nexec node "$(dirname "$0")/../vitest/vitest.mjs" "$@"\n',
    );
    chmodSync(join(root, `packages/${name}/node_modules/.bin/vitest`), 0o755);
  }
  return root;
}

async function run(root: string, entry: CheckEntry, argv: string[], id: string) {
  return runCheck(
    {
      checkRunId: id,
      taskId: 'task-nobail',
      entry,
      argv,
      cwd: entry.cwd === '' ? root : join(root, entry.cwd),
      env: pinned(),
      tempRoot: join(root, '.run-tmp'),
      deadlineMs: 180_000,
    },
    { leaseId: 'lease-nobail', beatMs: 1_000, heartbeat: () => 'ok' },
    { now: Date.now, standEpoch: () => null },
  );
}

describe('(d) a pnpm -r ci: check runs every selected package to its summary (real pnpm)', () => {
  it('(d) the profile ci: check carries --no-bail: the slow package red is named and counted; the bailed CI form is uncounted', async () => {
    const root = workspace();
    const view = await readRepoView(root, PROFILE_VIEW_SPEC);
    if (!('value' in view)) throw new Error(`view: ${JSON.stringify(view)}`);
    const entry = detectProfile(view.value, { os: currentOs() }).registry.checks.find((c) =>
      c.id.startsWith('ci:'),
    );
    if (!entry) throw new Error('profile built no ci: check');
    expect(entry.argv).toEqual(['pnpm', '--no-bail', '-r', '--filter', '!core', 'test']);
    // Итог упавших пишется только проверке с повтором по пакетам (F10c) — он и сверяется ниже.
    expect(entry.retry?.kind).toBe('vitest');

    const full = await run(root, entry, entry.argv, 'nobail-full');
    expect({ end: full.end, exit: full.exit }, full.log).toEqual({ end: 'exit', exit: 1 });
    expect(full.failing.map((f) => `${f.file} :: ${f.name}`).sort(), full.log).toEqual([
      'packages/a/src/a.test.ts :: a > fast red',
      'packages/b/src/b.test.ts :: b > late red',
    ]);
    expect(full.failedCount, full.log).toBe(2);

    // Форма CI как есть: pnpm бросает b при красном a — записи нечем назвать b, итога нет.
    const bailed = await run(
      root,
      entry,
      entry.argv.filter((a) => a !== '--no-bail'),
      'nobail-bailed',
    );
    expect(bailed.log).toMatch(/ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL/);
    expect(
      bailed.failing.map((f) => f.name),
      bailed.log,
    ).toEqual(['a > fast red']);
    expect(bailed.failedCount, bailed.log).toBeUndefined();
  }, 240_000);
});
