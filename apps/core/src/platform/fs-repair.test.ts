// Именованный импорт — ровно так `rmSync` берёт код ядра (control-channel, keepalive, slot-cache,
// session-host): обёртка обязана дойти до этой привязки, а не только до `fs.rmSync`.
import fs, { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { REPAIRED, rmSyncVerdict } from '@agentdeck/fs-repair';

const root = mkdtempSync(join(tmpdir(), 'core fs-repair ü '));
afterAll(() => fs.promises.rm(root, { recursive: true, force: true }));

describe('core rmSync repair (setupFiles platform/fs-repair.ts)', () => {
  it('named import: a non-ASCII file and a non-ASCII tree are gone after rmSync', () => {
    const file = join(root, 'замок-ü.lock');
    writeFileSync(file, 'x');
    rmSync(file, { force: true });
    expect(existsSync(file)).toBe(false);

    const tree = join(root, 'дом-ü');
    mkdirSync(join(tree, 'tasks', 'задача'), { recursive: true });
    writeFileSync(join(tree, 'tasks', 'задача', 'owner.json'), '{}');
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
