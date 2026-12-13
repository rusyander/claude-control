import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { baseViewOf, copyKindInput, docsCheck } from '../kinds.ts';

/**
 * Основа шага передачи (F-232): файл, который родитель правил до передачи, читается из снимка
 * передачи, а не из основы единицы, — класс вида судит только правку самого куска.
 */

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'kinds-snap-'));
  made.push(dir);
  const git = (...args: string[]) =>
    spawnSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...args],
      { cwd: dir },
    );
  expect(git('init', '-q').status).toBe(0);
  for (const [file, body] of Object.entries(files)) put(dir, file, body);
  expect(git('add', '-A').status).toBe(0);
  expect(git('commit', '-q', '-m', 'base').status).toBe(0);
  return dir;
}
function put(dir: string, file: string, body: string): void {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), body);
}

const GUIDE = 'docs/guide.md';
const BASE = '# Guide\n\nSee [old](gone.md).\n';
/** Родитель до передачи добавил ссылку в пустоту. */
const PARENT = `${BASE}\nParent: [n](nope.md).\n`;
/** Делегат дописал чистое предложение. */
const CHILD = `${PARENT}\nA clean sentence.\n`;

describe('baseViewOf with the hand-off snapshot (F-232)', () => {
  it('a link the parent broke before the hand-off is not the delegate finding; the delegate own broken link is', async () => {
    const dir = repo({ [GUIDE]: BASE, 'docs/other.md': '# Other\n' });
    put(dir, GUIDE, CHILD);
    const snapshot = new Map<string, Buffer | null>([[GUIDE, Buffer.from(PARENT)]]);

    const fromUnit = await baseViewOf(dir, 'HEAD', [GUIDE]);
    const blamed = docsCheck.run(copyKindInput(dir, [GUIDE], undefined, fromUnit));
    // Без снимка правка родителя идёт в находки делегата.
    expect(blamed.findings.map((f) => f.detail).join(' | ')).toContain('nope.md');

    const fromHandOff = await baseViewOf(dir, 'HEAD', [GUIDE], snapshot);
    const clean = docsCheck.run(copyKindInput(dir, [GUIDE], undefined, fromHandOff));
    expect(clean.verdict).toBe('pass');

    put(dir, GUIDE, `${CHILD}\nOwn: [m](missing.md).\n`);
    const own = docsCheck.run(copyKindInput(dir, [GUIDE], undefined, fromHandOff));
    expect(own.verdict).toBe('fail');
    expect(own.findings.map((f) => f.detail).join(' | ')).toContain('missing.md');
    expect(own.findings.map((f) => f.detail).join(' | ')).not.toContain('nope.md');
  });

  it('a file the parent created before the hand-off exists in the snapshot base; one it deleted does not', async () => {
    const dir = repo({ [GUIDE]: BASE, 'docs/gone.md': '# Gone\n' });
    const snapshot = new Map<string, Buffer | null>([
      ['docs/made.md', Buffer.from('# Made\n')],
      ['docs/gone.md', null],
    ]);
    const base = await baseViewOf(dir, 'HEAD', [GUIDE], snapshot);
    expect(base?.exists('docs/made.md')).toBe(true);
    expect(base?.read('docs/made.md')).toBe('# Made\n');
    expect(base?.exists('docs/gone.md')).toBe(false);
    expect(base?.read('docs/gone.md')).toBeNull();
    // Путь вне снимка читается из основы единицы, как без снимка.
    expect(base?.exists(GUIDE)).toBe(true);
    expect(base?.read(GUIDE)).toBe(BASE);
  });

  it('no snapshot or an empty one reads the unit base unchanged', async () => {
    const dir = repo({ [GUIDE]: BASE });
    const plain = await baseViewOf(dir, 'HEAD', [GUIDE]);
    const empty = await baseViewOf(dir, 'HEAD', [GUIDE], new Map());
    expect(empty?.read(GUIDE)).toBe(plain?.read(GUIDE));
    expect(empty?.exists('docs')).toBe(true);
    expect(plain?.exists('docs')).toBe(true);
  });
});
