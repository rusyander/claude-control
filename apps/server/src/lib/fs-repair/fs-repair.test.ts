// Именованный импорт — ровно так `rmSync` берёт код сервера (safe-io, копии, чаты, тесты):
// обёртка обязана дойти до этой привязки, а не только до `fs.rmSync`.
import fs, { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { REPAIRED, rmSyncVerdict } from '@agentdeck/fs-repair';

const root = mkdtempSync(join(tmpdir(), 'server fs-repair ü '));
afterAll(() => fs.promises.rm(root, { recursive: true, force: true }));

describe('server rmSync repair (setupFiles lib/fs-repair.ts)', () => {
  it('named import: a non-ASCII file and a non-ASCII tree are gone after rmSync', () => {
    const file = join(root, 'проект-ü.json.tmp');
    writeFileSync(file, '{}');
    rmSync(file, { force: true });
    expect(existsSync(file)).toBe(false);

    const tree = join(root, 'копия-ü');
    mkdirSync(join(tree, '.claude', 'rules'), { recursive: true });
    writeFileSync(join(tree, '.claude', 'rules', 'правило.md'), '#');
    rmSync(tree, { recursive: true, force: true });
    expect(existsSync(tree)).toBe(false);
  });

  it('the verdict is held; patched exactly when broken, and then the named binding is the wrapper', () => {
    const verdict = rmSyncVerdict();
    expect(verdict?.node).toBe(process.version);
    expect(verdict?.patched).toBe(verdict?.state === 'broken');
    expect(rmSync).toBe(fs.rmSync);
    expect((rmSync as unknown as Record<symbol, unknown>)[REPAIRED] !== undefined).toBe(
      verdict?.state === 'broken',
    );
  });
});
