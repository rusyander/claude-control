import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { rules, timed, tree } from './__fixtures__/kind-tree.ts';
import {
  configCheck,
  copyKindInput,
  docsCheck,
  DOCS_MAX_BYTES,
  LOWERABLE_KINDS,
  lowerableKindCheckFor,
  placeholdersOf,
  translationCheck,
} from './kinds.ts';
import { LOCALE, parseCatalog } from './kinds/catalog.ts';

/**
 * Разбор ревью этапа 18 (F-03…F-77, F-124): красный до правки, зелёный после — на настоящих
 * классах. Входы — те, что показало ревью; время — на том же вводе, где класс стоял десятки секунд.
 */

const docsOf = (files: Record<string, string>, changed?: readonly string[]) =>
  docsCheck.run(tree(files, changed));

describe('review s18: docs class stays linear', () => {
  it('F-03 a heading of spaces with a trailing word is judged at once, with its anchors', () => {
    const gap = ' '.repeat(4000);
    const slug = `a${'-'.repeat(4000)}b`;
    const link = `[x](#${slug})`;
    const { value, ms } = timed(() =>
      docsOf({ 'a.md': `# a${gap}b\n\n${link} ${link} ${link}\n` }),
    );
    expect(value.verdict).toBe('pass');
    expect(ms).toBeLessThan(500);
  });

  it('F-04/F-357 a line of unpaired "[" is judged at once, in a body and in a heading', () => {
    const body = timed(() => docsOf({ 'a.md': `${'['.repeat(50000)}\n` }));
    expect(body.value.verdict).toBe('pass');
    expect(body.ms).toBeLessThan(500);
    const head = timed(() => docsOf({ 'a.md': `# ${'['.repeat(20000)}\n\n[x](#a)\n` }));
    expect(head.ms).toBeLessThan(500);
  });

  it('F-04 unpaired "<" in a heading does not stall the slug', () => {
    const { ms } = timed(() => docsOf({ 'a.md': `# ${'<'.repeat(40000)}\n\n[x](#a)\n` }));
    expect(ms).toBeLessThan(500);
  });

  it('F-360 the anchors of a target are read and built once for many links to it', () => {
    const reads: string[] = [];
    const input = tree(
      {
        'a.md': Array.from({ length: 30 }, () => '[g](guide.md#install)').join('\n'),
        'guide.md': '# Install\n',
      },
      ['a.md'],
    );
    const read = input.read;
    input.read = (p) => {
      reads.push(p);
      return read(p);
    };
    expect(docsCheck.run(input).verdict).toBe('pass');
    expect(reads.filter((p) => p === 'guide.md')).toHaveLength(1);
  });
});

describe('review s18: docs class link and anchor rules', () => {
  it('F-69/F-75 a GFM footnote definition is not a link definition', () => {
    for (const note of ['See the notes here.', 'Plain.', 'https://x.example/y']) {
      const o = docsOf({ 'a.md': `# T\n\nText[^1].\n\n[^1]: ${note}\n` });
      expect(o.verdict, note).toBe('pass');
    }
    expect(rules(docsOf({ 'a.md': '# T\n\n[id]: missing.md\n' }))).toEqual(['link-broken@a.md']);
  });

  it('F-72/F-73 setext headings, upper-case ids and any tag id are anchors', () => {
    const ok = (text: string) => docsOf({ 'README.md': text }).verdict;
    expect(ok('Title\n=====\n\n[s](#title)\n')).toBe('pass');
    expect(ok('# Top\n\nSub\n---\n\n[s](#sub)\n')).toBe('pass');
    expect(ok('# T\n\n<a name="Foo"></a>\n\n[x](#Foo)\n')).toBe('pass');
    expect(ok('# T\n\n<a id="MyId"></a>\n\n[x](#MyId)\n')).toBe('pass');
    expect(ok('# T\n\n<h2 id="install">Install</h2>\n\n[x](#install)\n')).toBe('pass');
    expect(rules(docsOf({ 'a.md': 'Title\n=====\n\n[s](#nope)\n' }))).toEqual([
      'anchor-broken@a.md',
    ]);
    const cross = docsOf({
      'README.md': '# R\n\n[g](guide.md#install)\n',
      'guide.md': 'Install\n-------\n',
    });
    expect(cross.verdict).toBe('pass');
  });

  it('F-73 a setext heading counts as a heading level', () => {
    const o = docsOf({ 'a.md': 'Title\n=====\n\n### Deep\n' });
    expect(rules(o)).toEqual(['heading-skip@a.md']);
  });

  it('F-74/F-356 a badge link is judged and a target with balanced parentheses is read whole', () => {
    expect(
      rules(docsOf({ 'a.md': '[![b](x.png)](missing.md)\n', 'x.png': 'PNG' }, ['a.md'])),
    ).toEqual(['link-broken@a.md']);
    expect(docsOf({ 'a.md': '[x](b_(1).md)\n', 'b_(1).md': '# B\n' }, ['a.md']).verdict).toBe(
      'pass',
    );
  });

  it('F-359 a link in an HTML comment and a heading in front matter are not judged', () => {
    expect(docsOf({ 'a.md': '# T\n\n<!-- [x](gone.md) -->\n' }).verdict).toBe('pass');
    expect(docsOf({ 'a.md': '# T\n\n<!--\n[x](gone.md)\n-->\n\ntext\n' }).verdict).toBe('pass');
    const front = '---\ntitle: x\n# a comment\n---\n# Real\n\n[a](#real)\n';
    expect(docsOf({ 'a.md': front }).verdict).toBe('pass');
    expect(rules(docsOf({ 'a.md': front.replace('#real', '#a-comment') }))).toEqual([
      'anchor-broken@a.md',
    ]);
  });

  it('F-358 a fence indented by a nested list item still hides its code', () => {
    const text = '# T\n\n- item\n    ```sh\n    [x](gone.md)\n    ```\n';
    expect(docsOf({ 'a.md': text }).verdict).toBe('pass');
  });
});

describe('review s18: docs class judges the edit, not the old file', () => {
  const old = '# T\n\nOld [gone](nope.md).\n';
  it('F-70 a long-broken link the step did not touch does not fail it; a new one does', () => {
    const files = { 'a.md': `${old}\nA new unrelated line.\n` };
    expect(docsCheck.run(tree(files, ['a.md'], { 'a.md': old })).verdict).toBe('pass');
    const worse = { 'a.md': `${old}\nNew [gone](nope2.md).\n` };
    expect(rules(docsCheck.run(tree(worse, ['a.md'], { 'a.md': old })))).toEqual([
      'link-broken@a.md',
    ]);
    // Без основы — как раньше: файл судится целиком.
    expect(docsCheck.run(tree(files, ['a.md'])).verdict).toBe('fail');
  });

  it('F-70 a target the step deleted breaks the link even though the line is old', () => {
    const base = { 'a.md': '# T\n\n[g](guide.md)\n', 'guide.md': '# G\n' };
    expect(docsCheck.run(tree({ 'a.md': base['a.md'] }, ['a.md'], base)).verdict).toBe('fail');
  });

  it('F-71 an already oversized document is not red for one more line; crossing the limit is', () => {
    const big = `# Log\n${'- entry line\n'.repeat(Math.ceil(DOCS_MAX_BYTES / 13) + 100)}`;
    const edited = { 'CHANGELOG.md': `${big}- new entry\n` };
    expect(docsCheck.run(tree(edited, ['CHANGELOG.md'], { 'CHANGELOG.md': big })).verdict).toBe(
      'pass',
    );
    const small = `# Log\n${'x'.repeat(DOCS_MAX_BYTES - 100)}\n`;
    const grown = { 'CHANGELOG.md': `${small}${'y'.repeat(200)}\n` };
    expect(rules(docsCheck.run(tree(grown, ['CHANGELOG.md'], { 'CHANGELOG.md': small })))).toEqual([
      'size@CHANGELOG.md',
    ]);
  });
});

describe('review s18: docs class stays inside the copy', () => {
  it('F-07/F-355 a backslash or a "../" link above the copy root is broken, never read', () => {
    const outer = mkdtempSync(join(tmpdir(), 'kinds-out-'));
    const root = join(outer, 'a', 'b', 'copy');
    mkdirSync(join(root, 'docs'), { recursive: true });
    writeFileSync(join(outer, 'outside.md'), '# Hidden heading\n');
    writeFileSync(join(root, 'x.md'), '# X\n');
    const judge = (link: string) => {
      writeFileSync(join(root, 'docs', 'a.md'), `# T\n\n[a](${link})\n`);
      return docsCheck.run(copyKindInput(root, ['docs/a.md']));
    };
    expect(rules(judge('..\\..\\..\\..\\outside.md#hidden-heading'))).toEqual([
      'link-broken@docs/a.md',
    ]);
    expect(rules(judge('../../../../../x.md'))).toEqual(['link-broken@docs/a.md']);
    expect(judge('../x.md').verdict).toBe('pass');
    expect(judge('..\\x.md').verdict).toBe('pass');
  });

  it('F-67/F-354 a byte order mark does not break a document, a config or a catalog', () => {
    const bom = '﻿';
    expect(docsOf({ 'a.md': `${bom}# T\n\n[x](#t)\n` }).verdict).toBe('pass');
    expect(configCheck.run(tree({ 'package.json': `${bom}{"name":"a"}` })).verdict).toBe('pass');
    expect(configCheck.run(tree({ 'tsconfig.json': `${bom}{"include":["src"]}` })).verdict).toBe(
      'pass',
    );
    const cat = tree(
      { 'locales/en/app.json': `${bom}{"a":"x"}`, 'locales/ru/app.json': `${bom}{"a":"икс"}` },
      ['locales/ru/app.json'],
    );
    expect(translationCheck.run(cat).verdict).toBe('pass');
    const outer = mkdtempSync(join(tmpdir(), 'kinds-bom-'));
    writeFileSync(join(outer, 'package.json'), `${bom}{"name":"a"}`);
    expect(configCheck.run(copyKindInput(outer, ['package.json'])).verdict).toBe('pass');
  });
});

describe('review s18: translation class', () => {
  const pair = (en: string, ru: string, locale = 'ru') =>
    translationCheck.run(
      tree(
        {
          'locales/en/app.json': JSON.stringify({ n: en }),
          [`locales/${locale}/app.json`]: JSON.stringify({ n: ru }),
        },
        [`locales/${locale}/app.json`],
      ),
    );

  it('F-19 the word branches of an ICU plural are not arguments', () => {
    const en = '{count, plural, one {file} other {files}}';
    expect(pair(en, '{count, plural, one {файл} few {файла} other {файлов}}').verdict).toBe('pass');
    expect(pair(en, '{count, plural, one {Datei} other {Dateien}}', 'de').verdict).toBe('pass');
    expect(
      pair('{g, select, male {He} female {She} other {They}}', '{g, select, male {Он} other {Они}}')
        .verdict,
    ).toBe('pass');
    expect(pair(en, '{cnt, plural, one {файл} other {файлов}}').verdict).toBe('fail');
    expect(placeholdersOf('{n, plural, one {{n} file} other {{n} files}}').args).toEqual(['n']);
    expect(placeholdersOf('{n, plural, one {{x} file} other {files}}').args).toEqual(['n', 'x']);
    expect(placeholdersOf('{count, plural, one {# file} other {# files}}').args).toEqual(['count']);
    expect(() => placeholdersOf('{n, plural, one {a} other {b}')).toThrow(/unclosed/);
    expect(placeholdersOf("'{'literal'}' {{name}} 100%%")).toEqual({ args: ['name'], printf: [] });
  });

  it('F-77 a percent sign in prose is not a format and an apostrophe before {{x}} is not a quote', () => {
    expect(placeholdersOf('50% off').printf).toEqual([]);
    expect(placeholdersOf('Progress: 100% done').printf).toEqual([]);
    expect(placeholdersOf('%s of %d').printf).toEqual(['%d', '%s']);
    expect(placeholdersOf("Ouvrir l'{{app}}").args).toEqual(['app']);
    expect(pair('50% off', 'Скидка 50%').verdict).toBe('pass');
    expect(pair('Open {{app}}', "Ouvrir l'{{app}}", 'fr').verdict).toBe('pass');
  });

  it('F-76/F-353 a helper module beside the catalogs is not a locale', () => {
    const en = "export const en = { a: 'A' };\n";
    const ru = "export const ru = { a: 'А' };\n";
    for (const helper of ['is-rtl', 'to-do', 'ui', 'my-locale']) {
      const o = translationCheck.run(
        tree(
          {
            'i18n/en.ts': en,
            'i18n/ru.ts': ru,
            [`i18n/${helper}.ts`]: 'export function isRtl(l: string) { return l === "ar"; }\n',
          },
          ['i18n/en.ts'],
        ),
      );
      expect(o.verdict, helper).toBe('pass');
    }
    for (const name of ['en', 'ru', 'pt-BR', 'zh_Hant', 'de', 'zh-Hant-TW']) {
      expect(LOCALE.test(name), name).toBe(true);
    }
    for (const name of ['fil', 'app', 'ui', 'to-locale', 'is-rtl', 'index']) {
      expect(LOCALE.test(name), name).toBe(false);
    }
  });

  it('F-76 a module catalog without any object literal is left out with a reason, not red', () => {
    const o = translationCheck.run(
      tree(
        {
          'i18n/en.ts': "export const en = { a: 'A' };\n",
          'i18n/ru.ts': "export const ru = { a: 'А' };\n",
          'i18n/de.ts': 'export default await load();\n',
        },
        ['i18n/en.ts'],
      ),
    );
    expect(o.verdict).toBe('pass');
    expect(o.reasons.join('\n')).toMatch(/i18n\/de\.ts/);
  });

  it('F-65 a value that starts with a string but goes on, and a shorthand key, are values', () => {
    const en = "export const en = { greet: 'Hello', bye: 'Bye' };\n";
    const run = (ru: string) =>
      translationCheck.run(
        tree({ 'src/i18n/en.ts': en, 'src/i18n/ru.ts': ru }, ['src/i18n/ru.ts']),
      );
    expect(run("export const ru = { greet: 'При' + 'вет', bye: 'Пока' };\n").verdict).toBe('pass');
    expect(run("export const ru = { greet: 'Привет' as const, bye: 'Пока' };\n").verdict).toBe(
      'pass',
    );
    expect(
      run("const greet = 'Привет';\nexport const ru = { greet, bye: 'Пока' };\n").verdict,
    ).toBe('pass');
    expect(run("export const ru = { greet: 'Привет'.trim(), bye: 'Пока' };\n").verdict).toBe(
      'pass',
    );
    expect(rules(run("export const ru = { greet: 'При' + 'вет' };\n"))).toEqual([
      'key-missing@src/i18n/ru.ts',
    ]);
  });

  it('F-66/F-350 the catalog literal is the exported object, not an earlier constant', () => {
    const en = "export const en = { greet: 'Hello', bye: 'Bye' };\n";
    const run = (ru: string) =>
      translationCheck.run(
        tree({ 'src/i18n/en.ts': en, 'src/i18n/ru.ts': ru }, ['src/i18n/ru.ts']),
      );
    const body = "{ greet: 'Привет', bye: 'Пока' }";
    expect(
      run(`const cfg = { a: 1 };\nexport const LANG = 'ru';\nexport const ru = ${body};\n`).verdict,
    ).toBe('pass');
    expect(run(`export const defaults = { a: 1 };\nexport const ru = ${body};\n`).verdict).toBe(
      'pass',
    );
    expect(run(`export const LANG = 'ru';\nexport const ru = ${body};\n`).verdict).toBe('pass');
    const entries = parseCatalog(
      'x/ru.ts',
      `export const LANG = 'ru';\nexport const ru = { k: 'v' };`,
    );
    expect([...entries.entries.keys()]).toEqual(['k']);
  });

  it('F-351 string escapes are decoded', () => {
    const c = parseCatalog('x.ts', "export const x = { a: '\\u00e9\\x41\\u{1F600}\\'\\\\q' };");
    expect(c.entries.get('a')).toBe("éA😀'\\q");
  });

  it('F-352 a catalog nested too deep is a named refusal, not a stack overflow', () => {
    const deep = `${'{"a":'.repeat(2000)}"x"${'}'.repeat(2000)}`;
    const text = `export const x = ${deep.replace(/"a"/g, 'a')};`;
    expect(() => parseCatalog('x.ts', text)).toThrow(/too deep/);
    expect(() => parseCatalog('x.json', deep)).toThrow(/too deep/);
  });

  it('F-361 a missing locale of a big catalog gives a bounded list of findings', () => {
    const many = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`k${i}`, 'v']));
    const o = translationCheck.run(
      tree({ 'locales/en/app.json': JSON.stringify(many), 'locales/ru/app.json': '{}' }, [
        'locales/ru/app.json',
      ]),
    );
    expect(o.verdict).toBe('fail');
    expect(o.findings.length).toBeLessThanOrEqual(60);
    expect(o.findings.at(-1)?.detail).toMatch(/more/);
  });
});

describe('review s18: config class', () => {
  const comment = '{\n  // a note\n  "rules": {}\n}\n';
  it('F-68 tool configs that are JSONC are read as JSONC, a package.json stays strict', () => {
    for (const name of ['.oxlintrc.json', 'biome.json', '.eslintrc.json', 'turbo.json']) {
      expect(configCheck.run(tree({ [name]: comment })).verdict, name).toBe('pass');
    }
    expect(rules(configCheck.run(tree({ '.oxlintrc.json': '{"a":}' })))).toEqual([
      'parse@.oxlintrc.json',
    ]);
    expect(rules(configCheck.run(tree({ 'package.json': comment })))).toEqual([
      'parse@package.json',
    ]);
  });
});

describe('review s18: kind routing', () => {
  it('F-64 only kinds with a measured catch rate lower a piece; config is checked but not lowered', () => {
    expect([...LOWERABLE_KINDS].sort()).toEqual(['docs', 'translation']);
    expect(lowerableKindCheckFor(['docs/a.md'])?.id).toBe('docs');
    expect(lowerableKindCheckFor(['src/i18n/en.ts', 'src/i18n/ru.ts'])?.id).toBe('translation');
    expect(lowerableKindCheckFor(['config/app.json', 'config/app.yaml'])).toBeNull();
    expect(lowerableKindCheckFor(['package.json', 'tsconfig.json'])).toBeNull();
  });
});

describe('review s18: clean documents of common markup stay green (F-124)', () => {
  it('a README with setext headings, footnotes, badges, html anchors, parentheses and comments passes', () => {
    const readme = [
      '---',
      'title: Demo',
      '---',
      '',
      'Demo',
      '====',
      '',
      '[![build](badge.svg)](docs/guide.md#usage) [![v](v.svg)](https://example.com)',
      '',
      '<!-- [hidden](gone.md) -->',
      '<a name="Top"></a>',
      '',
      'Usage',
      '-----',
      '',
      'See [usage](#usage), [top](#Top), [the guide](docs/guide%20(1).md) and the note[^1].',
      '',
      '[^1]: 100% sure, see the guide.',
      '',
      '- step',
      '    ```sh',
      '    echo [no](nowhere.md)',
      '    ```',
      '',
    ].join('\n');
    const o = docsOf(
      {
        'README.md': readme,
        'badge.svg': '<svg/>',
        'v.svg': '<svg/>',
        'docs/guide.md': '# G\n\n## Usage\n',
        'docs/guide (1).md': '# G\n',
      },
      ['README.md'],
    );
    expect(o.findings).toEqual([]);
    expect(o.verdict).toBe('pass');
  });
});
