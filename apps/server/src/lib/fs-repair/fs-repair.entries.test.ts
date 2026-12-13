import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Каждый процесс сервера обязан поставить починку `fs.rmSync` ПЕРВЫМ импортом: починка живёт
 * в процессе, дочерний её не наследует. Точка входа — `index.ts`, `lib/dev-watch.mjs` (`pnpm dev`)
 * и каждый `.ts`/`.mjs` под `src/`, путь к которому код сервера собирает как
 * `new URL('<…>', import.meta.url)`. `.ts` берёт `lib/fs-repair.ts`, `.mjs` (без strip-types) —
 * пакет напрямую. Новая точка входа без починки — красный тест.
 */
const SRC = fileURLToPath(new URL('../..', import.meta.url));
const REPAIR_TS = join(SRC, 'lib', 'fs-repair.ts');
const REPAIR_PKG = '@agentdeck/fs-repair/install';
const ENTRY_URL = /new URL\(\s*'(\.{1,2}\/[^']+\.(?:ts|mjs))',\s*import\.meta\.url\s*\)/g;
/** Файлы, на которые указывает `new URL`, но которые этот репозиторий процессом не запускает. */
const NOT_PROCESSES = new Map<string, string>([
  ['domains/prompt-gate/gate-core.mjs', 'read as text into a generated hook script'],
  ['lib/dev-boot-probe.mjs', "loads index.ts's import graph, whose first import is the repair"],
]);

const relOf = (file: string): string => relative(SRC, file).split(sep).join('/');

function sources(): string[] {
  return readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .filter((rel) => /\.(ts|mjs)$/.test(rel) && !rel.endsWith('.test.ts'))
    .filter((rel) => !rel.split(sep).includes('__fixtures__'))
    .map((rel) => join(SRC, rel));
}

function launchedEntries(): string[] {
  const found = new Set<string>([join(SRC, 'index.ts'), join(SRC, 'lib', 'dev-watch.mjs')]);
  for (const file of sources()) {
    for (const [, spec] of readFileSync(file, 'utf8').matchAll(ENTRY_URL)) {
      const target = resolve(dirname(file), spec ?? '');
      if (target.startsWith(SRC) && !NOT_PROCESSES.has(relOf(target))) found.add(target);
    }
  }
  return [...found].sort();
}

function firstImport(file: string): string | undefined {
  return readFileSync(file, 'utf8')
    .split('\n')
    .find((line) => line.startsWith('import '));
}

describe('server process entries install the rmSync repair first', () => {
  it('discovers index, dev watch, the global-layer side runner, the APK runner and the analytics workers', () => {
    expect(launchedEntries().map(relOf)).toEqual([
      'domains/analytics/scanner/memo-worker.ts',
      'domains/analytics/scanner/scan-worker.ts',
      'domains/global-layer/run-side.ts',
      'domains/mobile-apk/apk-build-runner.mjs',
      'index.ts',
      'lib/dev-watch.mjs',
    ]);
  });

  it.each(launchedEntries().map((file) => [relOf(file), file]))(
    '%s: the first import is the repair',
    (_rel, file) => {
      const line = firstImport(file);
      const spec = /^import '([^']+)';$/.exec(line ?? '')?.[1];
      expect(spec, `${file}: first import «${line}»`).toBeDefined();
      if (file.endsWith('.mjs')) expect(spec).toBe(REPAIR_PKG);
      else expect(resolve(dirname(file), spec ?? '')).toBe(REPAIR_TS);
    },
  );
});
