import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { linkDirEntries, unlinkDirLink, unlinkDirLinks } from './copy-fs.ts';

/**
 * F6: `node_modules` базы — настоящий каталог со ссылками на записи копии. Настоящий диск, настоящие
 * junction (на POSIX — dir-ссылки); подменять нечего — вопрос и есть поведение ФС.
 */

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const kind = process.platform === 'win32' ? 'junction' : 'dir';

function layout(): { copy: string; base: string } {
  const root = mkdtempSync(join(tmpdir(), 'link-entries-'));
  roots.push(root);
  const copy = join(root, 'copy');
  const base = join(root, 'base');
  const mods = join(copy, 'node_modules');
  mkdirSync(join(mods, '.pnpm', 'dep@1', 'node_modules', 'dep'), { recursive: true });
  writeFileSync(join(mods, '.pnpm', 'dep@1', 'node_modules', 'dep', 'index.js'), 'dep');
  symlinkSync(join(mods, '.pnpm', 'dep@1', 'node_modules', 'dep'), join(mods, 'dep'), kind);
  writeFileSync(join(mods, '.modules.yaml'), 'layout');
  mkdirSync(join(mods, '.pnpm-task-run-state-v1'));
  // Член воркспейса: ссылка копии ведёт в дерево копии вне node_modules.
  mkdirSync(join(copy, 'packages', 'b'), { recursive: true });
  writeFileSync(join(copy, 'packages', 'b', 'i.js'), 'FINAL');
  symlinkSync(join(copy, 'packages', 'b'), join(mods, 'b'), kind);
  mkdirSync(join(copy, 'gone'));
  symlinkSync(join(copy, 'gone'), join(mods, 'dangling'), kind);
  rmSync(join(copy, 'gone'), { recursive: true });
  mkdirSync(join(base, 'packages', 'b'), { recursive: true });
  writeFileSync(join(base, 'packages', 'b', 'i.js'), 'BASE');
  return { copy, base };
}

describe('platform/copy-fs linkDirEntries / unlinkDirLinks (F6)', () => {
  it('F6 the base dir is real: dirs linked, files copied, skipped and dangling entries left out, members remapped to the base', () => {
    const { copy, base } = layout();
    const at = join(base, 'node_modules');
    const got = linkDirEntries(join(copy, 'node_modules'), at, (n) => n.startsWith('.pnpm-task'), {
      copy,
      base,
    });
    expect(got.why).toBeUndefined();
    expect(lstatSync(at).isSymbolicLink()).toBe(false);
    expect(lstatSync(join(at, '.pnpm')).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(at, 'dep', 'index.js'), 'utf8')).toBe('dep');
    expect(lstatSync(join(at, '.modules.yaml')).isFile()).toBe(true);
    expect(existsSync(join(at, '.pnpm-task-run-state-v1'))).toBe(false);
    expect(lstatSync(join(at, 'dangling'), { throwIfNoEntry: false })).toBeUndefined();
    // Член воркспейса — из базы, не с финала копии.
    expect(readFileSync(join(at, 'b', 'i.js'), 'utf8')).toBe('BASE');
    expect(got.links.sort()).toEqual([join(at, '.pnpm'), join(at, 'b'), join(at, 'dep')].sort());
  });

  it('F6 unlinkDirLinks removes the links themselves, never their targets', () => {
    const { copy, base } = layout();
    const at = join(base, 'node_modules');
    const got = linkDirEntries(join(copy, 'node_modules'), at, () => false, { copy, base });
    expect(unlinkDirLinks(got.links)).toBe(true);
    for (const link of got.links)
      expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined();
    expect(readFileSync(join(copy, 'node_modules', 'dep', 'index.js'), 'utf8')).toBe('dep');
    expect(existsSync(join(copy, 'node_modules', '.pnpm', 'dep@1', 'node_modules', 'dep'))).toBe(
      true,
    );
  });

  it('F6 unlinkDirLink leaves a real directory alone', () => {
    const { copy } = layout();
    expect(unlinkDirLink(join(copy, 'node_modules', '.pnpm'))).toBe(false);
    expect(existsSync(join(copy, 'node_modules', '.pnpm'))).toBe(true);
  });
});
