import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { baseViewOf, copyKindInput } from './kinds.ts';
import { parseCatalog } from './kinds/catalog.ts';
import { stripBom, withoutBom } from './kinds/common.ts';

/**
 * Что вход класса вида работы делает с текстом и путями (F-114): метка порядка байтов снимается и
 * у чтения основы, путь вне копии не читается, текст больше предела основы остаётся без текста.
 * Прежние тесты закрепляли только сам файл правки: откат снятия метки у основы, у входа копии и
 * предела текста основы оставлял набор зелёным.
 */

const BOM = String.fromCharCode(0xfeff);
const made: string[] = [];

afterAll(() => {
  for (const dir of made)
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}

function put(dir: string, file: string, body: string): void {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), body);
}

function repo(files: Record<string, string>): string {
  const dir = tmp('kinds-f114-');
  // `core.autocrlf=false`: блоб хранит переводы строк файла как есть, на Windows тоже.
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

describe('verifier/classes kind input: byte order mark and paths', () => {
  it('stripBom drops one leading mark and nothing else', () => {
    expect(stripBom(`${BOM}# T`)).toBe('# T');
    expect(stripBom(`# T${BOM}`)).toBe(`# T${BOM}`);
    expect(stripBom('')).toBe('');
  });

  it('withoutBom strips the mark from the tree text AND from the base text, and keeps the base answers of exists', () => {
    const input = withoutBom({
      changed: ['a.md'],
      read: (path) => (path === 'a.md' ? `${BOM}now` : null),
      exists: () => true,
      list: () => null,
      base: {
        read: (path) => (path === 'a.md' ? `${BOM}was` : null),
        exists: (path) => path === 'a.md',
      },
    });
    expect(input.read('a.md')).toBe('now');
    expect(input.read('none.md')).toBeNull();
    expect(input.base?.read('a.md')).toBe('was');
    expect(input.base?.read('none.md')).toBeNull();
    expect(input.base?.exists('a.md')).toBe(true);
    expect(input.base?.exists('none.md')).toBe(false);
  });

  it('withoutBom adds no base to an input that has none', () => {
    const input = withoutBom({
      changed: [],
      read: () => null,
      exists: () => false,
      list: () => null,
    });
    expect(input.base).toBeUndefined();
  });

  it('copyKindInput reads a file saved with the mark without it, and never reads outside the copy', () => {
    const root = tmp('kinds-f114-copy-');
    put(root, 'docs/a.md', `${BOM}# A\n`);
    put(`${root}-outside`, 'secret.md', 'outside\n');
    made.push(`${root}-outside`);
    const input = copyKindInput(root, ['docs/a.md']);
    expect(input.read('docs/a.md')).toBe('# A\n');
    // Родитель копии: путь с `..` не читается и «не существует» — ответ класса не рассказывает о соседях.
    const name = root.split(/[\\/]/).pop();
    expect(input.read(`../${name}-outside/secret.md`)).toBeNull();
    expect(input.exists(`../${name}-outside/secret.md`)).toBe(false);
    expect(input.exists('..')).toBe(false);
    expect(input.list('..')).toBeNull();
  });
});

describe('verifier/classes catalog parser: byte order mark', () => {
  it('parseCatalog reads a JSON catalog saved with the mark; the class strips it too, so the parser is checked on its own', () => {
    const read = () => parseCatalog('locales/en/app.json', `${BOM}{"a":"x"}`);
    expect(read).not.toThrow();
    expect([...read().entries]).toEqual([['a', 'x']]);
    expect(read().partial).toBe(false);
  });
});

describe('verifier/classes base view: text past the limit', () => {
  it('a Markdown file longer than the text limit stays without text, while its neighbours keep theirs', async () => {
    const dir = repo({
      // Предел основы — предел судимого документа (1 МБ): между ними старая находка считалась бы новой.
      'docs/huge.md': `${'a'.repeat(1_048_577)}\n`,
      'docs/small.md': '# Small\n',
    });
    const base = await baseViewOf(dir, 'HEAD', []);
    expect(base?.read('docs/small.md')).toBe('# Small\n');
    expect(base?.read('docs/huge.md')).toBeNull();
    // Файл в ревизии есть, хоть текста нет: существование и текст — разные ответы основы.
    expect(base?.exists('docs/huge.md')).toBe(true);
  }, 60_000);
});
