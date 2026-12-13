import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { withBaseTree } from './base-tree.ts';

/**
 * F6 на настоящем pnpm 12: дерево базы рядом с копией получает окружение сборки копии. Корень
 * `node_modules` ссылкой pnpm 12 не принимает — `pnpm -r` падает до первого теста
 * (`ERR_PNPM_UNSAFE_TASK_RUN_STATE_PATH`), и прогон базы ничего не доказывает. Воркспейс из двух
 * пакетов, `a` берёт `b` через `workspace:*`; копия ставится офлайн (зависимостей из сети нет).
 */

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

/** Версия pnpm репозитория (её ставит corepack и на Linux): pnpm 12 и есть проверяемое правило. */
function repoPackageManager(): string {
  const manifest = JSON.parse(
    readFileSync(join(import.meta.dirname, '../../../../../package.json'), 'utf8'),
  ) as { packageManager?: string };
  if (!manifest.packageManager) throw new Error('repo package.json declares no packageManager');
  return manifest.packageManager;
}

const win = process.platform === 'win32';
/**
 * Настройки pnpm запускающего процесса не наследуются: под `pnpm exec` в окружении стоит
 * `pnpm_config_verify_deps_before_run=false`, и прогон вёл бы себя иначе, чем из `npx vitest`.
 */
const ownEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(npm|pnpm)_config_/i.test(key)),
  );
const pnpm = (cwd: string, args: string[], extra: Record<string, string> = {}) =>
  spawnSync('pnpm', args, {
    cwd,
    encoding: 'utf8',
    // pnpm на Windows — `.cmd`: без оболочки его не запустить; аргументы — свои литералы.
    shell: win,
    env: { ...ownEnv(), npm_config_offline: 'true', ...extra },
  });

function installedWorkspace(): { copy: string; root: string } {
  const root = mkdtempSync(join(tmpdir(), 'base-pnpm-'));
  roots.push(root);
  const copy = join(root, 'copy');
  const write = (rel: string, text: string): void => {
    mkdirSync(dirname(join(copy, rel)), { recursive: true });
    writeFileSync(join(copy, rel), text);
  };
  write(
    'package.json',
    JSON.stringify({
      name: 'ws',
      private: true,
      packageManager: repoPackageManager(),
      // Пакет со scope: у копии `node_modules/@s` — каталог, у базы он входит ссылкой-записью.
      dependencies: { '@s/c': 'workspace:*' },
    }),
  );
  write('packages/c/package.json', JSON.stringify({ name: '@s/c', version: '1.0.0' }));
  write('pnpm-workspace.yaml', "packages:\n  - 'packages/*'\n");
  write(
    'packages/a/package.json',
    JSON.stringify({
      name: 'a',
      version: '1.0.0',
      scripts: { test: "node -e \"console.log(require('b') + '-from-base')\"" },
      dependencies: { b: 'workspace:*' },
    }),
  );
  write(
    'packages/b/package.json',
    JSON.stringify({ name: 'b', version: '1.0.0', main: 'i.js', scripts: { test: 'node i.js' } }),
  );
  write('packages/b/i.js', "module.exports = 'B';\n");
  write('.gitignore', 'node_modules\n');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: copy, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base');
  const installed = pnpm(copy, ['install', '--offline']);
  if (installed.status !== 0)
    throw new Error(`pnpm install: ${installed.stdout}${installed.stderr}`);
  // Lock-файл в репозитории, как у настоящего проекта: база и копия сверяются с одним.
  git('add', 'pnpm-lock.yaml');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'lock');
  // Правка задачи в соседнем пакете — только у копии: база обязана видеть свой `b`.
  write('packages/b/i.js', "module.exports = 'FINAL';\n");
  return { copy, root };
}

/** Что осталось от дерева базы (запись, ссылка ли) и что о нём думает git — причина в сообщении. */
function leftovers(dir: string): string {
  if (!existsSync(dir)) return 'removed';
  const walk = (rel: string, depth: number): string[] =>
    readdirSync(join(dir, rel)).flatMap((name) => {
      const path = rel ? `${rel}/${name}` : name;
      const info = lstatSync(join(dir, path));
      const row = `${path}${info.isSymbolicLink() ? ' -> link' : info.isDirectory() ? '/' : ''}`;
      return info.isDirectory() && !info.isSymbolicLink() && depth < 2
        ? [row, ...walk(path, depth + 1)]
        : [row];
    });
  const list = spawnSync('git', ['worktree', 'list', '--porcelain'], {
    cwd: join(dir, '..', 'copy'),
    encoding: 'utf8',
  });
  return `left: ${walk('', 0).join(', ')} | worktrees: ${list.stdout.replace(/\n/g, ' ')}`;
}

describe('F6 base tree with a pnpm 12 workspace (real pnpm, real git worktree)', () => {
  it('F6 copy ran `pnpm -r` first: the base runs with its own task state, the copy state is not shared', async () => {
    const { copy, root } = installedWorkspace();
    // Финал гоняется раньше базы: у копии уже есть своё состояние задач pnpm.
    expect(pnpm(copy, ['-r', 'test']).status).toBe(0);
    expect(readdirSync(join(copy, 'node_modules')).some((n) => n.startsWith('.pnpm-task'))).toBe(
      true,
    );
    // Ядро, запущенное из `pnpm core`, наследует выключенную сверку: ссылки-записи живут до снятия.
    const ran = await baseRunKeepsCopy(copy, join(root, 'base-1'), 'false');
    expect(ran.relaid).toBe(false);
  }, 120_000);

  it('F6 pnpm default verify-deps: pnpm re-lays the base node_modules with its own links; the tree is still removed whole', async () => {
    const { copy, root } = installedWorkspace();
    const ran = await baseRunKeepsCopy(copy, join(root, 'base-2'), 'install');
    // Windows: сверка зависимостей перед `pnpm -r` заменила ссылку-запись `.pnpm` своим каталогом,
    // в нём junction pnpm, которых `git worktree remove` не снимает, — ради этого случая тест и есть.
    // Linux: pnpm принимает `.pnpm` ссылкой и не перекладывает (контейнер ядра, 06.12); снятие
    // дерева проверяется так же.
    expect(ran.relaid).toBe(win);
  }, 120_000);
});

/** Прогон `pnpm -r test` в дереве базы и всё, что после него обязано остаться у копии. */
async function baseRunKeepsCopy(
  copy: string,
  dir: string,
  verify: 'install' | 'false',
): Promise<{ relaid: boolean }> {
  const before = readdirSync(join(copy, 'node_modules')).sort();
  const ran = await withBaseTree(
    { copyDir: copy, baseRef: 'HEAD', dir, carry: [], envRoots: ['', 'packages/a', 'packages/b'] },
    async (at) => {
      const run = pnpm(at, ['-r', 'test'], { pnpm_config_verify_deps_before_run: verify });
      // Корень базы — настоящий каталог: своё состояние задач pnpm пишет в базу, не в копию.
      const state = readdirSync(join(at, 'node_modules')).filter((n) =>
        n.startsWith('.pnpm-task-run-state'),
      );
      const relaid = !lstatSync(join(at, 'node_modules/.pnpm')).isSymbolicLink();
      return { value: { status: run.status, out: `${run.stdout}${run.stderr}`, state, relaid } };
    },
  );
  if (!('value' in ran)) throw new Error(JSON.stringify(ran));
  expect(ran.value.out).not.toMatch(/UNSAFE_TASK_RUN_STATE_PATH/);
  expect(ran.value.status).toBe(0);
  // Член воркспейса — из дерева базы, не с финала копии.
  expect(ran.value.out).toMatch(/B-from-base/);
  expect(ran.value.out).not.toMatch(/FINAL/);
  expect(ran.value.state.length).toBe(1);
  // Дерево снято, зависимости копии на месте и не получили состояния базы.
  expect(existsSync(dir), leftovers(dir)).toBe(false);
  expect(readdirSync(join(copy, 'node_modules')).sort()).toEqual(before);
  expect(lstatSync(join(copy, 'node_modules/.pnpm')).isDirectory()).toBe(true);
  expect(existsSync(join(copy, 'packages/a/node_modules/b/i.js'))).toBe(true);
  // `pnpm -r` в базе перекладывал её `node_modules` (сверка зависимостей перед задачами): ссылка
  // scope копии не переписана на пакет базы.
  expect(realpathSync.native(join(copy, 'node_modules/@s/c'))).toBe(
    realpathSync.native(join(copy, 'packages/c')),
  );
  const after = pnpm(copy, ['-r', 'test']);
  expect([after.status, after.stdout.includes('FINAL-from-base')]).toEqual([0, true]);
  return { relaid: ran.value.relaid };
}
