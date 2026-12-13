import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * Запуск pnpm прокладкой одноразового стенда (`pnpmEntry`, tools/qa/throwaway-stand.mjs):
 * `launch: 'pnpm-start'` зовёт pnpm по абсолютному пути, найденному в PATH. pnpm до 11 — JS
 * (`node_modules/pnpm/bin/pnpm.cjs`, через node), pnpm 12 — нативный файл
 * (`node_modules/pnpm/pnpm.exe` рядом с обёрткой npm): прежний поиск искал только `pnpm.cjs`, и с
 * глобальным pnpm 12 проверка стенда сдавалась «pnpm не найден». Раскладки — как у npm
 * (сверено с установленным pnpm 12.21.0). `STAND_SRC` — модуль под проверкой (для «красного до»).
 */

const REPO = resolve(import.meta.dirname, '..', '..', '..', '..');
const STAND = process.env.STAND_SRC
  ? pathToFileURL(resolve(process.env.STAND_SRC)).href
  : pathToFileURL(join(REPO, 'tools', 'qa', 'throwaway-stand.mjs')).href;

type PnpmEntry = (lines: string[]) => string[] | undefined;
const load = async (): Promise<PnpmEntry> =>
  ((await import(STAND)) as { pnpmEntry: PnpmEntry }).pnpmEntry;

const IS_WIN = process.platform === 'win32';
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** Каталог глобальных пакетов npm: обёртка `pnpm(.cmd)` и пакет `node_modules/pnpm` с файлами. */
function npmPrefix(files: string[]): { shim: string; at: (rel: string) => string } {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'stand-pnpm-')));
  roots.push(root);
  const shim = join(root, IS_WIN ? 'pnpm.cmd' : 'pnpm');
  writeFileSync(shim, '');
  for (const rel of files) {
    const file = join(root, 'node_modules', 'pnpm', rel);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, '');
  }
  return { shim, at: (rel) => join(root, 'node_modules', 'pnpm', rel) };
}

describe('throwaway stand finds the pnpm it launches', () => {
  it('pnpm 12 installed by npm: the native binary beside the shim, run directly', async () => {
    const pnpmEntry = await load();
    const native = IS_WIN ? 'pnpm.exe' : 'pnpm';
    const prefix = npmPrefix([native, 'bin/pnpm.mjs']);
    expect(pnpmEntry([prefix.shim])).toEqual([prefix.at(native)]);
  });

  it('pnpm 10 installed by npm: the JS entry beside the shim, run through this node', async () => {
    const pnpmEntry = await load();
    const prefix = npmPrefix(['bin/pnpm.cjs']);
    expect(pnpmEntry([prefix.shim])).toEqual([process.execPath, prefix.at('bin/pnpm.cjs')]);
  });

  it('a PATH entry that is the JS entry itself runs through node; a missing one is skipped', async () => {
    const pnpmEntry = await load();
    const prefix = npmPrefix(['bin/pnpm.cjs']);
    const missing = join(tmpdir(), 'no-such-dir-for-pnpm', 'pnpm.cmd');
    expect(pnpmEntry([missing, prefix.at('bin/pnpm.cjs')])).toEqual([
      process.execPath,
      prefix.at('bin/pnpm.cjs'),
    ]);
    expect(pnpmEntry([missing])).toBeUndefined();
  });
});
