import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parseSchemaDoc } from './contract/run.ts';
import { rules, timed, tree } from './__fixtures__/kind-tree.ts';
import {
  baseViewOf,
  configCheck,
  copyKindInput,
  docsCheck,
  placeholdersOf,
  translationCheck,
} from './kinds.ts';
import { LOCALE, NO_LITERAL, parseCatalog } from './kinds/catalog.ts';
import { parseYaml } from './yaml-lite.ts';

/**
 * Разбор ревью этапа 18, волна 2, виды работы (F-88…F-92, F-119, F-120, F-138, F-337…F-354):
 * красный до правки, зелёный после — на настоящих классах и настоящем git.
 */

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function repo(files: Record<string, string | Buffer>): string {
  const dir = mkdtempSync(join(tmpdir(), 'kinds-w2-'));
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
function put(dir: string, file: string, body: string | Buffer): void {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), body);
}

const docs = (files: Record<string, string>, changed?: readonly string[]) =>
  docsCheck.run(tree(files, changed));

describe('review w2: computed keys, methods and values of a TS catalog (F-88, F-339…F-342)', () => {
  it('F-88 a computed key makes the catalog partial and does not break the rest', () => {
    for (const src of [
      "export const en = { [K]: 'v', a: 'b' };",
      "export const en = { a: 'b', [Keys.x]: 'v' };",
      "export const en = { ['a' + b]: 'v', a: 'b', [m[0]]: 1 };",
      "export const en = { [`k${n}`]: 'v', a: 'b' };",
    ]) {
      const c = parseCatalog('en.ts', src);
      expect(c.partial, src).toBe(true);
      expect(c.entries.get('a'), src).toBe('b');
    }
  });

  it('F-339 a regex literal with a quote and a comment with an apostrophe do not open a string', () => {
    const a = parseCatalog('en.ts', "export const en = { a: /'/.source, b: 'c' };");
    expect([...a.entries]).toEqual([
      ['a', null],
      ['b', 'c'],
    ]);
    const b = parseCatalog('en.ts', "export const en = { a: f(1, // don't\n 2), b: 'c' };");
    expect([...b.entries]).toEqual([
      ['a', null],
      ['b', 'c'],
    ]);
  });

  it('F-340 get/set/async/generator methods are keys with an expression value', () => {
    const c = parseCatalog(
      'en.ts',
      "export const en = { get b() { return 1; }, async f() {}, c: 'x', *g() {}, async *h() {}, set s(v) {} };",
    );
    expect([...c.entries.keys()]).toEqual(['b', 'f', 'c', 'g', 'h', 's']);
    expect(c.entries.get('c')).toBe('x');
    // `get` и `async` как обычные ключи остаются ключами.
    const plain = parseCatalog('en.ts', "export const en = { get: 'A', async: 'B', set, a: 'c' };");
    expect([...plain.entries.keys()]).toEqual(['get', 'async', 'set', 'a']);
  });

  it('F-341 a string followed by a new key without a comma is a build error, not a lost key', () => {
    expect(() => parseCatalog('en.ts', "export const en = { a: 'x'\n b: 'y', c: 'z' };")).toThrow();
    const joined = parseCatalog('en.ts', "export const en = { a: 'x'\n  + 'y', b: 'c' };");
    expect([...joined.entries]).toEqual([
      ['a', null],
      ['b', 'c'],
    ]);
  });

  it('F-342 a module that exports something else has no catalog; a default re-export of a const is one', () => {
    expect(() =>
      parseCatalog('en.ts', 'const X = {a:1}; export function f() { return X; }'),
    ).toThrow(NO_LITERAL);
    for (const tail of ['export default en;', 'export { en };', 'module.exports = en;']) {
      const c = parseCatalog('en.ts', `const en = { a: 'A' };\n${tail}\n`);
      expect([...c.entries], tail).toEqual([['a', 'A']]);
    }
  });
});

describe('review w2: locale names (F-343)', () => {
  it('F-343 a word after a dash is not a region; a cased region is', () => {
    for (const name of ['to-do', 'no-op', 'as-is', 'is-rtl'])
      expect(LOCALE.test(name), name).toBe(false);
    for (const name of ['pt-BR', 'zh_Hant', 'zh-Hant-TW', 'es-419', 'en', 'it']) {
      expect(LOCALE.test(name), name).toBe(true);
    }
  });
});

describe('review w2: translation against the base and dropped catalogs (F-120, F-138, F-353)', () => {
  const en = (v: string) => `export const en = { a: '${v}', x: 'X' };\n`;
  const ruGap = "export const ru = { a: 'А' };\n";

  it('F-120 an old gap in the neighbouring locale does not redden a step that did not add it', () => {
    const files = { 'i18n/en.ts': en('A2'), 'i18n/ru.ts': ruGap };
    const base = { 'i18n/en.ts': en('A'), 'i18n/ru.ts': ruGap };
    expect(translationCheck.run(tree(files, ['i18n/en.ts'])).verdict).toBe('fail');
    const got = translationCheck.run(tree(files, ['i18n/en.ts'], base));
    expect(rules(got)).toEqual([]);
    expect(got.verdict).toBe('pass');
  });

  it('F-120 a gap the step added is still found; a new locale file is judged whole', () => {
    const ruFull = "export const ru = { a: 'А', x: 'Х' };\n";
    const added = translationCheck.run(
      tree({ 'i18n/en.ts': en('A'), 'i18n/ru.ts': ruGap }, ['i18n/ru.ts'], {
        'i18n/en.ts': en('A'),
        'i18n/ru.ts': ruFull,
      }),
    );
    expect(rules(added)).toEqual(['key-missing@i18n/ru.ts']);
    const fresh = translationCheck.run(
      tree({ 'i18n/en.ts': en('A'), 'i18n/ru.ts': ruGap }, ['i18n/ru.ts'], {
        'i18n/en.ts': en('A'),
      }),
    );
    expect(rules(fresh)).toEqual(['key-missing@i18n/ru.ts']);
  });

  it('F-120 a catalog that did not build in the base does not redden the same failure again', () => {
    const broken = "export const ru = { a: 'А', x: 'Х' ;\n";
    const files = { 'i18n/en.ts': en('A2'), 'i18n/ru.ts': broken };
    const base = { 'i18n/en.ts': en('A'), 'i18n/ru.ts': broken };
    expect(translationCheck.run(tree(files, ['i18n/en.ts'])).verdict).toBe('fail');
    expect(translationCheck.run(tree(files, ['i18n/en.ts'], base)).verdict).toBe('pass');
  });

  it('F-120 config: an old schema error stays with the base, a new one is found', () => {
    const pkg = (name: string, type: string) => `{"name":"${name}","type":"${type}"}\n`;
    const old = configCheck.run(
      tree({ 'package.json': pkg('b', 'esm') }, ['package.json'], {
        'package.json': pkg('a', 'esm'),
      }),
    );
    expect(old.findings).toEqual([]);
    expect(old.verdict).toBe('pass');
    const fresh = configCheck.run(
      tree({ 'package.json': pkg('a', 'esm') }, ['package.json'], {
        'package.json': pkg('a', 'module'),
      }),
    );
    expect(rules(fresh)).toEqual(['schema@package.json']);
    const brokenBase = configCheck.run(
      tree({ 'package.json': '{"name":' }, ['package.json'], { 'package.json': '{"name":' }),
    );
    expect(brokenBase.verdict).toBe('pass');
  });

  it('F-138 a catalog rewritten into a non-literal is a parse finding when the base had a literal', () => {
    const ruLit = "export const ru = { a: 'А', x: 'Х' };\n";
    const files = { 'i18n/en.ts': en('A'), 'i18n/ru.ts': 'export const ru = build();\n' };
    const got = translationCheck.run(
      tree(files, ['i18n/ru.ts'], { 'i18n/en.ts': en('A'), 'i18n/ru.ts': ruLit }),
    );
    expect(got.verdict).toBe('fail');
    expect(rules(got)).toEqual(['parse@i18n/ru.ts']);
    expect(got.findings[0]?.detail).toMatch(/no longer|object literal/);
  });

  it('F-138 a dropped catalog is not a judged file and its set says fewer than two, not no file', () => {
    const three = translationCheck.run(
      tree(
        {
          'i18n/en.ts': en('A'),
          'i18n/ru.ts': "export const ru = { a: 'А', x: 'Х' };\n",
          'i18n/de.ts': 'export const de = build();\n',
        },
        ['i18n/de.ts'],
      ),
    );
    expect(three.verdict).toBe('pass');
    expect(three.files).toEqual(['i18n/en.ts', 'i18n/ru.ts']);
    const two = translationCheck.run(
      tree({ 'i18n/en.ts': en('A'), 'i18n/ru.ts': 'export const ru = build();\n' }, ['i18n/ru.ts']),
    );
    expect(two.verdict).toBe('unknown');
    expect(two.files).toEqual([]);
    expect(two.reasons[0]).toMatch(/fewer than two|left out/);
    expect(two.reasons.join('\n')).not.toMatch(/no translation file to judge/);
  });

  it('F-353 a trimmed mustache {{- name}} keeps its name', () => {
    expect(placeholdersOf('Hi {{- name}}').args).toEqual(['name']);
    expect(placeholdersOf('Hi {{ name -}}').args).toEqual(['name']);
    expect(placeholdersOf('Hi {{name}}').args).toEqual(['name']);
  });
});

describe('review w2: linear printf scan (F-92)', () => {
  it('F-92 a "%" with a long run of zeros is read at once', () => {
    const { value, ms } = timed(() => placeholdersOf(`%${'0'.repeat(100_000)}`));
    expect(value.printf).toEqual([]);
    expect(ms).toBeLessThan(300);
    const big = timed(() => placeholdersOf(`%${'0'.repeat(200_000)}`));
    expect(big.ms).toBeLessThan(300);
  }, 60_000);

  it('F-92 formats keep their meaning', () => {
    expect(placeholdersOf('%05d %-10s %1$d %(n)s %10.2f %010d').printf).toEqual(
      ['%d', '%s', '%1$d', '%(n)s', '%f', '%d'].sort(),
    );
    expect(placeholdersOf('50% off').printf).toEqual([]);
  });
});

describe('review w2: docs comments, front matter, fences, setext (F-89, F-347…F-350, F-352)', () => {
  it('F-89 H1 `<!--` in a code span of the target does not hide its headings', () => {
    const o = docs({ 'a.md': '[x](b.md#later)\n', 'b.md': 'Write `<!--` here.\n\n## Later\n' }, [
      'a.md',
    ]);
    expect(o.findings).toEqual([]);
    expect(o.verdict).toBe('pass');
  });

  it('F-89 H2 `<!--` in a code span of the judged file does not hide the next broken link', () => {
    const o = docs({ 'a.md': '# A\n\nWrite `<!--` here.\n\n[n](nope.md)\n' });
    expect(rules(o)).toEqual(['link-broken@a.md']);
    // Суррогатная пара перед строкой кода не сдвигает её позиции.
    const wide = docs({ 'a.md': '# A\n\n😀😀 ``<!-- x`` here.\n\n[n](nope.md)\n' });
    expect(rules(wide)).toEqual(['link-broken@a.md']);
  });

  it('F-89 H3 a bare `<!--` in a paragraph is text; the next paragraph is judged', () => {
    const o = docs({ 'a.md': '# A\n\nbare inline <!-- never closed\n\n[n](nope.md)\n' });
    expect(rules(o)).toEqual(['link-broken@a.md']);
  });

  it('F-89 C3 a real comment block hides its links and ends at the marker', () => {
    const o = docs({ 'a.md': '# A\n\n<!--\nhidden [h](nope1.md)\n-->\n\n[n](nope.md)\n' });
    expect(o.findings.map((f) => f.detail)).toEqual(['line 7: nope.md → nope.md does not exist']);
    const inline = docs({ 'a.md': '# A\n\ntext <!-- [h](nope1.md) --> [n](nope.md)\n' });
    expect(inline.findings.map((f) => f.detail)).toEqual([
      'line 3: nope.md → nope.md does not exist',
    ]);
  });

  it('F-347 a fence line with an info string does not close a block', () => {
    const o = docs({ 'a.md': '# A\n\n```js\nx\n``` text\n[n](nope.md)\n```\n' });
    expect(o.findings).toEqual([]);
    expect(o.verdict).toBe('pass');
    const closed = docs({ 'a.md': '# A\n\n```js\nx\n```\n[n](nope.md)\n' });
    expect(rules(closed)).toEqual(['link-broken@a.md']);
  });

  it('F-348/F-349 a thematic break at the top is not front matter; real front matter still is', () => {
    expect(rules(docs({ 'a.md': '---\n# A\n[x](nope.md)\n---\n' }))).toEqual(['link-broken@a.md']);
    expect(rules(docs({ 'a.md': '---\n\n# A\n\n[x](gone.md)\n\n---\n\ntext\n' }))).toEqual([
      'link-broken@a.md',
    ]);
    const fm = docs({ 'a.md': '---\ntitle: X\n[h](nope.md)\n---\n# A\n' });
    expect(fm.findings).toEqual([]);
    const fmTable = docs({ 'a.md': '---\n"title": X\ntags: [a]\n...\n# A\n[n](nope.md)\n' });
    expect(rules(fmTable)).toEqual(['link-broken@a.md']);
  });

  it('F-350 a multi-line setext heading is one heading with all its lines', () => {
    const o = docs({
      'a.md': 'First line\nsecond line\n---\n\n[x](#first-line-second-line)\n',
    });
    expect(o.findings).toEqual([]);
    expect(o.verdict).toBe('pass');
  });

  it('F-352 a UNC-looking backslash target is a path of the copy, not an external link', () => {
    const o = docs({ 'a.md': '# A\n\n[x](\\\\host\\s\\a.md)\n' });
    expect(rules(o)).toEqual(['link-broken@a.md']);
    expect(docs({ 'a.md': '# A\n\n[x](//example.com/a)\n' }).findings).toEqual([]);
  });

  it('F-351 anchors of a target past the judge limit are not built', () => {
    const big = `# T\n\n${'word '.repeat(230_000)}\n`;
    const o = docs({ 'a.md': '[x](big.md#nope)\n', 'big.md': big }, ['a.md']);
    expect(o.findings).toEqual([]);
  });
});

describe('review w2: docs links are linear (F-90, F-91)', () => {
  const judge = (line: string, withBase: boolean) => {
    const text = `# T\n\n${line}\n`;
    return timed(() =>
      docsCheck.run(tree({ 'a.md': text }, ['a.md'], withBase ? { 'a.md': text } : undefined)),
    );
  };

  it('F-90 an unclosed "<" destination on every "](" is judged in a blink, with and without base', () => {
    const line = '[](<'.repeat(260_000);
    expect(judge(line, false).ms).toBeLessThan(1000);
    expect(judge(line, true).ms).toBeLessThan(1000);
  }, 120_000);

  it('F-91 failed link openings do not rescan the tail; growth stays linear', () => {
    const a = judge('[a](<'.repeat(100_000), false);
    const b = judge('[a](<'.repeat(200_000), false);
    expect(b.ms).toBeLessThan(1000);
    expect(judge('[]('.repeat(333_333), false).ms).toBeLessThan(1000);
    expect(b.ms).toBeLessThan(a.ms * 8 + 200);
  }, 120_000);

  it('F-91 ordinary links still resolve and a valid one after failed openings is found', () => {
    const o = docs({ 'a.md': '# A\n\n[a](<x [b](nope.md) [c](<d e>) \n' });
    expect(o.findings.map((f) => f.rule)).toEqual(['link-broken', 'link-broken']);
    const angle = docs({ 'a.md': '# A\n\n[a](<my file.md>)\n' });
    expect(angle.findings.map((f) => f.detail)).toEqual([
      'line 3: my file.md → my file.md does not exist',
    ]);
  });
});

describe('review w2: flow YAML depth and BOM in a schema (F-337, F-354)', () => {
  it('F-354 deeply nested flow brackets are refused at once, not after seconds of rescans', () => {
    const { ms } = timed(() => {
      expect(() => parseYaml(`a: ${'['.repeat(100_000)}${']'.repeat(100_000)}`)).toThrow(/deep/);
    });
    expect(ms).toBeLessThan(500);
    expect(parseYaml('a: [[1, 2], {b: [3]}]')).toEqual({ a: [[1, 2], { b: [3] }] });
  }, 60_000);

  it('F-337 a schema file with a byte order mark is parsed', () => {
    const got = parseSchemaDoc('a.json', '\uFEFF{"openapi":"3.0.0"}');
    expect('value' in got).toBe(true);
  });
});

describe('review w2: JSONC configs (F-344, F-345)', () => {
  it('F-344/F-345 a root devcontainer and a cspell config may carry comments', () => {
    for (const path of ['.devcontainer.json', '.devcontainer/devcontainer.json', 'cspell.json']) {
      const o = configCheck.run(tree({ [path]: '{\n  // note\n  "a": 1,\n}\n' }, [path]));
      expect(o.findings, path).toEqual([]);
      expect(o.verdict, path).toBe('pass');
    }
    const strict = configCheck.run(
      tree({ 'package.json': '{\n // c\n "name": "a"\n}\n' }, ['package.json']),
    );
    expect(rules(strict)).toEqual(['parse@package.json']);
  });
});

describe('review w2: the base read on real git (F-119, F-346)', () => {
  it('F-119 a Markdown file git treats as binary reads as its own text, not as empty', async () => {
    const old = '# A\n\n[x](missing.md)\n';
    const dir = repo({
      'a.md': old,
      'z.md': Buffer.concat([Buffer.from(old), Buffer.from([0]), Buffer.from('tail\n')]),
      'u.md': Buffer.from(`\uFEFF${old}`, 'utf16le'),
      'e.md': '',
    });
    const base = await baseViewOf(dir, 'HEAD', ['a.md', 'z.md', 'u.md']);
    expect(base?.read('a.md')).toBe(old);
    expect(base?.read('z.md')).toBe(`${old}\0tail\n`);
    expect(base?.read('u.md')).not.toBe('');
    expect(base?.read('u.md')).not.toBeNull();
    expect(base?.read('e.md')).toBe('');
    put(dir, 'a.md', `${old}\nmore\n`);
    put(dir, 'z.md', `${old}\0tail\n\nmore\n`);
    const got = docsCheck.run(copyKindInput(dir, ['a.md', 'z.md'], undefined, base));
    expect(got.findings.map((f) => f.file)).toEqual([]);
    expect(got.verdict).toBe('pass');
  });

  it('F-119 a Markdown name with a line feed is read through its blob', async () => {
    const dir = repo({ 'keep.md': '# K\n' });
    const run = (args: string[], input?: string) =>
      spawnSync(
        'git',
        ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...args],
        { cwd: dir, ...(input === undefined ? {} : { input }), encoding: 'utf8' },
      );
    const sha = run(['hash-object', '-w', '--stdin'], '# N\n\n[x](gone.md)\n').stdout.trim();
    const keep = run(['rev-parse', 'HEAD:keep.md']).stdout.trim();
    // Индекс git такой путь отвергает; дерево, собранное `mktree`, его держит.
    const tree = run(
      ['mktree', '-z'],
      `100644 blob ${keep}\tkeep.md\x00100644 blob ${sha}\todd\nname.md\x00`,
    ).stdout.trim();
    const commit = run(['commit-tree', '-m', 'odd', tree]).stdout.trim();
    expect(commit).toMatch(/^[0-9a-f]{40}$/);
    const base = await baseViewOf(dir, commit, []);
    expect(base?.read('keep.md')).toBe('# K\n');
    expect(base?.read('odd\nname.md')).toBe('# N\n\n[x](gone.md)\n');
  });

  it('F-120 the base of a translation set and of a config file is read from git for every class', async () => {
    const en = (v: string) => `export const en = { a: '${v}', x: 'X' };\n`;
    const dir = repo({
      'src/i18n/en.ts': en('A'),
      'src/i18n/ru.ts': "export const ru = { a: 'А' };\n",
      'locales/en/app.json': '{"a":"A"}\n',
      'locales/ru/app.json': '{"a":"А"}\n',
      'package.json': '{"name":"a","type":"esm"}\n',
    });
    put(dir, 'src/i18n/en.ts', en('A2'));
    put(dir, 'locales/en/app.json', '{"a":"A3"}\n');
    put(dir, 'package.json', '{"name":"b","type":"esm"}\n');
    const changed = ['src/i18n/en.ts', 'locales/en/app.json', 'package.json'];
    const base = await baseViewOf(dir, 'HEAD', changed);
    expect(base?.read('src/i18n/ru.ts')).toBe("export const ru = { a: 'А' };\n");
    expect(base?.read('locales/ru/app.json')).toBe('{"a":"А"}\n');
    expect(base?.read('package.json')).toBe('{"name":"a","type":"esm"}\n');
    const input = (files: string[]) => copyKindInput(dir, files, undefined, base);
    const withBase = translationCheck.run(input(['src/i18n/en.ts']));
    expect(withBase.findings).toEqual([]);
    expect(withBase.verdict).toBe('pass');
    expect(translationCheck.run(copyKindInput(dir, ['src/i18n/en.ts'])).verdict).toBe('fail');
    expect(configCheck.run(input(['package.json'])).verdict).toBe('pass');
    expect(configCheck.run(copyKindInput(dir, ['package.json'])).verdict).toBe('fail');
  }, 60_000);

  it('F-346 a document between the base cap and the judge cap still has its base text', async () => {
    const text = `# Big\n\n${'word '.repeat(204_000)}\n`;
    expect(text.length).toBeGreaterThan(1_000_000);
    expect(text.length).toBeLessThan(1_048_576);
    const dir = repo({ 'big.md': text });
    const base = await baseViewOf(dir, 'HEAD', ['big.md']);
    expect(base?.read('big.md')?.length).toBe(text.length);
  }, 60_000);
});
