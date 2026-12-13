// Именованный импорт — ровно так `rmSync` берёт почти весь код сервера и ядра: обёртка обязана
// дойти и до этой привязки, а не только до `fs.rmSync` (syncBuiltinESMExports).
import fs, { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { installRmSyncRepair, REPAIRED, rmSyncVerdict } from './rm-sync.mjs';
import { nodeExpectation } from './node-range.ts';

const root = mkdtempSync(join(tmpdir(), 'fs-repair ü named-'));
afterAll(() => fs.promises.rm(root, { recursive: true, force: true }));

describe('rmSync repair — named import of node:fs under the running Node', () => {
  it('a non-ASCII file and a non-ASCII tree (recursive) are gone after rmSync', () => {
    const file = join(root, 'файл-ü.txt');
    writeFileSync(file, 'x');
    rmSync(file);
    expect(existsSync(file)).toBe(false);

    const tree = join(root, 'каталог-ü');
    mkdirSync(join(tree, 'вложенный'), { recursive: true });
    writeFileSync(join(tree, 'вложенный', 'f.txt'), 'x');
    rmSync(tree, { recursive: true, force: true });
    expect(existsSync(tree)).toBe(false);
  });

  it('the named binding is the same function as fs.rmSync; patched exactly when the probe says broken', () => {
    const verdict = rmSyncVerdict();
    expect(verdict).toBeDefined();
    if (!verdict) return;
    expect(rmSync).toBe(fs.rmSync);
    expect(verdict.patched).toBe(verdict.state === 'broken');
    expect((rmSync as unknown as Record<symbol, unknown>)[REPAIRED] !== undefined).toBe(
      verdict.patched,
    );
    expect(verdict.node).toBe(process.version);
    // Повторная установка (следующий setupFiles в том же потоке) — тот же вердикт, без пробы.
    expect(installRmSyncRepair()).toBe(verdict);
    expect(rmSync).toBe(fs.rmSync);
  });

  it('known Node ranges: 22 LTS → healthy and untouched; Windows 23.0–24.13.0 → broken and patched', () => {
    const verdict = rmSyncVerdict();
    const expected = nodeExpectation(process.version, process.platform);
    if (expected === 'healthy') {
      expect(verdict).toMatchObject({ state: 'healthy', faults: [], patched: false });
      expect((fs.rmSync as unknown as Record<symbol, unknown>)[REPAIRED]).toBeUndefined();
    } else if (expected === 'broken') {
      expect(verdict).toMatchObject({ state: 'broken', patched: true });
      expect(verdict?.faults).toContain('non-ascii');
    } else {
      // Вне известных диапазонов решает проба; здесь только согласованность вердикта.
      expect(verdict?.state === 'broken' || verdict?.state === 'healthy').toBe(true);
    }
  });
});
