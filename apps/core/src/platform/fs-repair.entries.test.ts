import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Каждый процесс ядра обязан поставить починку `fs.rmSync` ПЕРВЫМ импортом (platform/fs-repair.ts):
 * починка живёт в процессе, дочерний процесс её не наследует. Точка входа процесса ядра — это
 * `index.ts` и каждый `.ts`, путь к которому код ядра собирает как `new URL('<…>.ts',
 * import.meta.url)` для запуска (хост сессии, сторож, хост звеньев, мост MCP, заглушка модели).
 * Новая точка входа без починки — красный тест, а не брошенные файлы у человека с кириллицей.
 */
const SRC = fileURLToPath(new URL('..', import.meta.url));
const REPAIR = join(SRC, 'platform', 'fs-repair.ts');
const ENTRY_URL = /new URL\(\s*'(\.{1,2}\/[^']+\.ts)',\s*import\.meta\.url\s*\)/g;

function sources(): string[] {
  return readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .filter((rel) => rel.endsWith('.ts') && !rel.endsWith('.test.ts'))
    .filter((rel) => !rel.split(sep).includes('__fixtures__'))
    .map((rel) => join(SRC, rel));
}

function launchedEntries(): string[] {
  const found = new Set<string>([join(SRC, 'index.ts')]);
  for (const file of sources()) {
    for (const [, spec] of readFileSync(file, 'utf8').matchAll(ENTRY_URL)) {
      const target = resolve(dirname(file), spec ?? '');
      if (target.startsWith(SRC)) found.add(target);
    }
  }
  return [...found].sort();
}

function firstImport(file: string): string | undefined {
  return readFileSync(file, 'utf8')
    .split('\n')
    .find((line) => line.startsWith('import '));
}

describe('core process entries install the rmSync repair first', () => {
  it('discovers every launched entry (index, keeper, session host, hop host, MCP bridge, stub model)', () => {
    const rel = launchedEntries().map((file) => relative(SRC, file).split(sep).join('/'));
    expect(rel).toEqual(
      expect.arrayContaining([
        'index.ts',
        'platform/keeper-main.ts',
        'session-host/main.ts',
        'hop-host/main.ts',
        'mcp/run.ts',
        'routes/stub/stub-server.ts',
      ]),
    );
  });

  it.each(launchedEntries().map((file) => [relative(SRC, file), file]))(
    '%s: the first import is platform/fs-repair.ts',
    (_rel, file) => {
      const line = firstImport(file);
      const spec = /^import '([^']+)';$/.exec(line ?? '')?.[1];
      expect(spec, `${file}: first import «${line}»`).toBeDefined();
      expect(resolve(dirname(file), spec ?? '')).toBe(REPAIR);
    },
  );
});
