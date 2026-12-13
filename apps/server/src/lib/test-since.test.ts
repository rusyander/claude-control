import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { main, plan, workspacePackages } from '../../../../tools/test-since.mjs';

/**
 * `pnpm test:since` (tools/test-since.mjs): какие пакеты гонять `--since-last-run`. Пакет без
 * записей зависимостей гонять нельзя — первый вызов прогнал бы весь его набор (ядро ~38 минут):
 * названный явно — отказ с кодом 1, из «всех» — пропуск. Запуск vitest подменён на границе
 * процесса; сам механизм записей проверяет vitest-record-deps.test.ts на настоящем vitest.
 */
const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Рабочее пространство: web и keys с записями, core без, mobile и docs-tool вне набора. */
function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'test-since-'));
  roots.push(root);
  const pkg = (dir: string, { config = true, records = false } = {}) => {
    mkdirSync(join(root, dir), { recursive: true });
    if (config) writeFileSync(join(root, dir, 'vitest.config.ts'), '');
    if (records) {
      const cache = join(root, dir, 'node_modules', '.vite', 'vitest', 'da39a3ee');
      mkdirSync(cache, { recursive: true });
      writeFileSync(join(cache, 'dependencies.json'), '{}');
    }
  };
  pkg('apps/web', { records: true });
  pkg('apps/core');
  pkg('apps/mobile', { records: true });
  pkg('apps/docs-tool', { config: false });
  pkg('packages/keys', { records: true });
  // Каталог кэша есть, файла записей нет — записей нет.
  pkg('packages/dlp');
  mkdirSync(join(root, 'packages/dlp/node_modules/.vite/vitest/da39a3ee'), { recursive: true });
  return root;
}

function call(root: string, argv: string[], code = 0) {
  const runs: { dir: string; extra: string[] }[] = [];
  const lines: string[] = [];
  const exit = main(argv, {
    root,
    run: (_root, dir, extra) => (runs.push({ dir, extra }), code),
    log: (line) => lines.push(line),
  });
  return { exit, runs, lines };
}

describe('pnpm test:since package choice (tools/test-since.mjs)', () => {
  it('packages = apps/* and packages/* with vitest.config.ts, never apps/mobile', () => {
    expect(workspacePackages(workspace())).toEqual([
      'apps/core',
      'apps/web',
      'packages/dlp',
      'packages/keys',
    ]);
  });

  it('no names: seeded packages run, the rest are skipped with the --changed hint; exit 0', () => {
    const root = workspace();
    expect(plan(root, [])).toEqual([
      { dir: 'apps/core', action: 'skip' },
      { dir: 'apps/web', action: 'run' },
      { dir: 'packages/dlp', action: 'skip' },
      { dir: 'packages/keys', action: 'run' },
    ]);
    const { exit, runs, lines } = call(root, []);
    expect(exit).toBe(0);
    expect(runs.map((r) => r.dir)).toEqual(['apps/web', 'packages/keys']);
    expect(
      lines.filter((l) => l.includes('pnpm -C apps/core exec vitest run --changed')),
    ).toHaveLength(1);
  });

  it('a named package without records is refused (exit 1) and never run', () => {
    const { exit, runs, lines } = call(workspace(), ['core']);
    expect(exit).toBe(1);
    expect(runs).toEqual([]);
    expect(lines[0]).toMatch(/^apps\/core: записей зависимостей нет/);
  });

  it('an unknown name fails (exit 1) naming the packages; a typo never checks nothing silently', () => {
    const { exit, runs, lines } = call(workspace(), ['wbe']);
    expect(exit).toBe(1);
    expect(runs).toEqual([]);
    expect(lines[0]).toBe(
      'wbe: такого пакета нет; пакеты: apps/core, apps/web, packages/dlp, packages/keys',
    );
  });

  it('short name, path and a Windows path with a trailing slash name the same package; flags after -- reach vitest', () => {
    const { exit, runs } = call(workspace(), [
      'web',
      'packages/keys',
      'apps\\web\\',
      '--',
      '--reporter=dot',
    ]);
    expect(exit).toBe(0);
    expect(runs).toEqual([
      { dir: 'apps/web', extra: ['--reporter=dot'] },
      { dir: 'packages/keys', extra: ['--reporter=dot'] },
      { dir: 'apps/web', extra: ['--reporter=dot'] },
    ]);
  });

  it('a red vitest run makes the call red', () => {
    expect(call(workspace(), ['web'], 1).exit).toBe(1);
  });
});
