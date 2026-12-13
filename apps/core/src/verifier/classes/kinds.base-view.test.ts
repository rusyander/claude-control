import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { baseViewOf, copyKindInput, docsCheck } from './kinds.ts';
import { BASE_MARKDOWN_MAX } from './kinds/base-view.ts';

/**
 * Основа правки с настоящего git (F-70, F-71): класс «документы» судит то, что правка внесла;
 * находка, что была уже в основе, шаг не краснит.
 */

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'kinds-base-'));
  made.push(dir);
  const git = (...args: string[]) =>
    // `core.autocrlf=false`: блоб хранит переводы строк файла как есть, на Windows тоже.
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

describe('verifier/classes docs against the base on real git', () => {
  it('F-70 a link that was already broken in the base does not redden a step that edited another line', async () => {
    const dir = repo({
      'docs/guide.md': '# Guide\n\nSee [old](gone.md).\n',
      'docs/other.md': '# Other\n\n## Part\n',
    });
    put(dir, 'docs/guide.md', '# Guide\n\nSee [old](gone.md).\n\nA new sentence.\n');
    const base = await baseViewOf(dir, 'HEAD', ['docs/guide.md']);
    expect(base).toBeDefined();
    const withBase = docsCheck.run(copyKindInput(dir, ['docs/guide.md'], undefined, base));
    expect(withBase.verdict).toBe('pass');
    // Без основы тот же файл краснеет: проверка основы — то, что её снимает.
    const without = docsCheck.run(copyKindInput(dir, ['docs/guide.md']));
    expect(without.findings.map((f) => f.rule)).toEqual(['link-broken']);
  });

  it('F-70/F-71 a link the step broke, an anchor lost in another file and a new broken link are still found', async () => {
    const dir = repo({
      'docs/guide.md': '# Guide\n\nSee [part](other.md#part) and [x](gone.md).\n',
      'docs/other.md': '# Other\n\n## Part\n',
    });
    put(dir, 'docs/other.md', '# Other\n\n## Renamed\n');
    put(
      dir,
      'docs/guide.md',
      '# Guide\n\nSee [part](other.md#part) and [x](gone.md) [n](nope.md).\n',
    );
    const base = await baseViewOf(dir, 'HEAD', ['docs/guide.md', 'docs/other.md']);
    const got = docsCheck.run(
      copyKindInput(dir, ['docs/guide.md', 'docs/other.md'], undefined, base),
    );
    expect(got.verdict).toBe('fail');
    expect(got.findings.map((f) => `${f.rule} ${f.file}`).sort()).toEqual([
      'anchor-broken docs/guide.md',
      'link-broken docs/guide.md',
    ]);
    const details = got.findings.map((f) => f.detail).join(' | ');
    expect(details).toContain('other.md#part');
    expect(details).toContain('nope.md');
  });

  it('F-71 a link to a directory of the base is existing; a base that cannot be read gives no base', async () => {
    const dir = repo({ 'docs/guide.md': '# G\n', 'docs/sub/a.md': '# A\n' });
    const base = await baseViewOf(dir, 'HEAD', []);
    expect(base?.exists('docs/sub')).toBe(true);
    expect(base?.exists('docs/sub/')).toBe(true);
    expect(base?.exists('docs/none')).toBe(false);
    expect(base?.read('docs/sub/a.md')).toBe('# A\n');
    expect(await baseViewOf(dir, 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', [])).toBeUndefined();
  });

  it('a broken anchor in a file past BASE_MARKDOWN_MAX files is known to the base and does not redden the step', async () => {
    // Больше файлов, чем брала выборка по числу: цель ссылки — последняя по порядку, вне выборки.
    const files: Record<string, string> = {
      'docs/guide.md': '# Guide\n\nSee [z](zz/last.md#gone).\n',
      'zz/last.md': '# Last\n\n## Kept\n',
    };
    for (let i = 0; i < BASE_MARKDOWN_MAX + 5; i++)
      files[`notes/n${String(i).padStart(3, '0')}.md`] = `# N${i}\n`;
    const dir = repo(files);
    put(dir, 'docs/guide.md', '# Guide\n\nSee [z](zz/last.md#gone).\n\nA new sentence.\n');
    const base = await baseViewOf(dir, 'HEAD', ['docs/guide.md']);
    expect(base?.read('zz/last.md')).toBe('# Last\n\n## Kept\n');
    const got = docsCheck.run(copyKindInput(dir, ['docs/guide.md'], undefined, base));
    expect(got.findings.map((f) => f.rule)).toEqual([]);
    expect(got.verdict).toBe('pass');
  }, 60_000);

  it('base texts keep non-ASCII lines and CRLF as they are; an empty file reads as empty text', async () => {
    const dir = repo({
      'docs/ru.md': '# Привет\r\n\r\nмир — ёж\r\n',
      'docs/empty.md': '',
      'README.MD': '# Upper\n',
    });
    const base = await baseViewOf(dir, 'HEAD', []);
    expect(base?.read('docs/ru.md')).toBe('# Привет\r\n\r\nмир — ёж\r\n');
    expect(base?.read('docs/empty.md')).toBe('');
    expect(base?.read('README.MD')).toBe('# Upper\n');
    expect(base?.read('docs/none.md')).toBeNull();
  });
});
