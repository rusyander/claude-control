import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { CheckEntry } from '@agentdeck/contracts/core/records';
import { afterAll, describe, expect, it } from 'vitest';
import { baseEnvRoots, withBaseTree } from './base-tree.ts';

/**
 * Подпроект со своим npm вне воркспейса (как `apps/mobile`): единицей реестра он не является, его
 * проверка идёт в своём каталоге. Дерево базы обязано получить ссылку на `node_modules` копии и
 * там — иначе раннер базы падает на загрузке своего конфига, до первого теста.
 */

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd });

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** Копия: корень без зависимостей, подпроект `apps/sub` с установленным (неотслеживаемым) пакетом. */
function copyWithSubproject(): { copy: string; root: string } {
  const root = mkdtempSync(join(tmpdir(), 'base-npm-sub-'));
  roots.push(root);
  const copy = join(root, 'copy');
  mkdirSync(copy);
  git(copy, ['init', '-q', '-b', 'main']);
  write(join(copy, 'package.json'), '{"name":"root","private":true}\n');
  write(join(copy, '.gitignore'), 'node_modules/\n');
  write(join(copy, 'apps/sub/package.json'), '{"name":"sub","private":true}\n');
  write(join(copy, 'apps/sub/run.cjs'), "process.stdout.write(require('cfg-lib'));\n");
  git(copy, ['add', '-A']);
  git(copy, ['commit', '-q', '-m', 'base']);
  write(join(copy, 'apps/sub/node_modules/cfg-lib/package.json'), '{"name":"cfg-lib"}\n');
  write(join(copy, 'apps/sub/node_modules/cfg-lib/index.js'), "module.exports = 'deps-of-copy';\n");
  return { copy, root };
}

const subCheck = { id: 'js:test@apps/sub', cwd: 'apps/sub' } as CheckEntry;
const registry = { units: { root: { paths: [''], consumes: [] } }, checks: [subCheck] };

describe('дерево базы — окружение подпроекта вне воркспейса', () => {
  it('cwd проверки входит в каталоги окружения рядом с корнем и единицами, без повторов', () => {
    expect(
      baseEnvRoots({
        units: { a: { paths: ['packages/a'], consumes: [] } },
        checks: [subCheck, { ...subCheck, id: 'js:type-check@apps/sub' }, { ...subCheck, cwd: '' }],
      }),
    ).toEqual(['', 'packages/a', 'apps/sub']);
  });

  it('проверка подпроекта в дереве базы грузит пакет из его node_modules копии', async () => {
    const { copy, root } = copyWithSubproject();
    const dir = join(root, 'base');
    const ran = await withBaseTree(
      { copyDir: copy, baseRef: 'HEAD', dir, carry: [], envRoots: baseEnvRoots(registry) },
      async (at) => {
        const run = spawnSync(process.execPath, ['run.cjs'], {
          cwd: join(at, 'apps/sub'),
          encoding: 'utf8',
        });
        return { value: { status: run.status, out: `${run.stdout}${run.stderr}` } };
      },
    );
    if (!('value' in ran)) throw new Error(JSON.stringify(ran));
    expect(ran.value.out).toBe('deps-of-copy');
    expect(ran.value.status).toBe(0);
    // Дерево снято, зависимости подпроекта у копии на месте.
    expect(existsSync(dir)).toBe(false);
    expect(readdirSync(join(copy, 'apps/sub/node_modules/cfg-lib')).sort()).toEqual([
      'index.js',
      'package.json',
    ]);
  }, 60_000);
});
