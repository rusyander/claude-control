import { describe, expect, it } from 'vitest';
import { decideRisk } from '../../conductor/classify/risk.ts';
import { riskPathsOf } from '../../conductor/classify/risk-paths.ts';
import {
  configCheck,
  docsCheck,
  DOCS_MAX_BYTES,
  kindCheckFor,
  placeholdersOf,
  slugOf,
  translationCheck,
  type KindCheckInput,
  type KindOutcome,
} from './kinds.ts';

/**
 * Классы вида работы (этап 18, WP6, P227): каждый КРАСНЫЙ на заложенной поломке своего правила и
 * ЗЕЛЁНЫЙ на эталоне; судить нечего — `unknown`, не `pass`. Вход — дерево в памяти (классы чистые,
 * их ввод-вывод — `copyKindInput`); прогон над настоящей копией — `library-kinds.test.ts`.
 */

function tree(files: Record<string, string>, changed: readonly string[] = Object.keys(files)) {
  const dirs = new Map<string, Set<string>>();
  for (const path of Object.keys(files)) {
    const parts = path.split('/');
    for (let i = 0; i < parts.length; i += 1) {
      const dir = parts.slice(0, i).join('/');
      const set = dirs.get(dir) ?? new Set<string>();
      set.add(parts[i] as string);
      dirs.set(dir, set);
    }
  }
  const input: KindCheckInput = {
    changed,
    read: (p) => files[p] ?? null,
    exists: (p) => p in files || dirs.has(p),
    list: (d) => (dirs.has(d) ? [...(dirs.get(d) as Set<string>)].sort() : null),
    riskOf: riskPathsOf,
  };
  return input;
}

const rules = (o: KindOutcome) => o.findings.map((f) => `${f.rule}@${f.file}`);

const EN = `export const en = {
  'app.title': 'Ledgerly',
  'transfer.done': 'Sent {amount} to {to}',
  'files.count': '{count, plural, one {# file} other {# files}}',
  'greet': 'Hello, %s',
} as const;

export type MessageKey = keyof typeof en;
`;
const RU = `import type { MessageKey } from './en.ts';

export const ru: Record<MessageKey, string> = {
  'app.title': 'Ledgerly',
  'transfer.done': 'Отправлено {amount} на {to}',
  'files.count': '{count, plural, one {# файл} few {# файла} other {# файлов}}',
  'greet': 'Привет, %s',
};
`;
const I18N = 'web/src/i18n';
const catalogs = (ru: string, en = EN) =>
  tree(
    {
      [`${I18N}/en.ts`]: en,
      [`${I18N}/ru.ts`]: ru,
      [`${I18N}/index.ts`]: 'export {};\n',
    },
    [`${I18N}/en.ts`, `${I18N}/ru.ts`],
  );

describe('stage 18 P227 translation class', () => {
  it('the reference pair is green: keys, placeholders, ICU plural arguments and printf agree', () => {
    const o = translationCheck.run(catalogs(RU));
    expect(o.verdict).toBe('pass');
    expect(o.files).toEqual([`${I18N}/en.ts`, `${I18N}/ru.ts`]);
  });

  it('a key missing in one locale is red on that catalog', () => {
    const o = translationCheck.run(catalogs(RU.replace(/ {2}'greet'.*\n/, '')));
    expect(o.verdict).toBe('fail');
    expect(rules(o)).toEqual([`key-missing@${I18N}/ru.ts`]);
  });

  it('a renamed placeholder, a printf type and a broken ICU brace are red', () => {
    expect(rules(translationCheck.run(catalogs(RU.replace('{to}', '{recipient}'))))).toEqual([
      `placeholder-mismatch@${I18N}/ru.ts`,
    ]);
    expect(rules(translationCheck.run(catalogs(RU.replace('%s', '%d'))))).toEqual([
      `placeholder-mismatch@${I18N}/ru.ts`,
    ]);
    expect(rules(translationCheck.run(catalogs(RU.replace('{# файлов}}', '{# файлов}'))))).toEqual([
      `icu-syntax@${I18N}/ru.ts`,
    ]);
  });

  it('an empty translation where the other locale has text is red', () => {
    const o = translationCheck.run(catalogs(RU.replace("'Привет, %s'", "''")));
    expect(rules(o)).toContain(`empty-value@${I18N}/ru.ts`);
  });

  it('a catalog that does not build is red with the parse rule', () => {
    const o = translationCheck.run(
      catalogs(RU.replace("'Отправлено {amount} на {to}',", "'Отправлено,")),
    );
    expect(rules(o)).toEqual([`parse@${I18N}/ru.ts`]);
  });

  it('JSON catalogs in locale folders are one set by file name; a nested key is compared', () => {
    const en = '{"nav": {"home": "Home", "back": "Back to {page}"}}';
    const ok = tree(
      {
        'locales/en/app.json': en,
        'locales/ru/app.json': '{"nav": {"home": "Главная", "back": "Назад к {page}"}}',
      },
      ['locales/ru/app.json'],
    );
    expect(translationCheck.run(ok).verdict).toBe('pass');
    const red = tree(
      { 'locales/en/app.json': en, 'locales/ru/app.json': '{"nav": {"home": "Главная"}}' },
      ['locales/ru/app.json'],
    );
    expect(rules(translationCheck.run(red))).toEqual(['key-missing@locales/ru/app.json']);
  });

  it('a spread catalog is partial: a key it does not list is not a finding', () => {
    const ru = RU.replace(
      'export const ru: Record<MessageKey, string> = {',
      'export const ru = {\n  ...base,',
    ).replace(/ {2}'greet'.*\n/, '');
    expect(translationCheck.run(catalogs(ru)).verdict).toBe('pass');
  });

  it('nothing to judge (only the index module changed) is unknown, never green', () => {
    const o = translationCheck.run(tree({ [`${I18N}/index.ts`]: 'export {};\n' }));
    expect(o.verdict).toBe('unknown');
  });

  it('a lone catalog (no sibling locale) is not judged: unknown, not green', () => {
    expect(translationCheck.run(tree({ 'locales/ru/app.json': '{"a": "b"}' })).verdict).toBe(
      'unknown',
    );
  });

  it('placeholders: ICU quoting is literal, {{x}} is an argument, %% is not a format', () => {
    expect(placeholdersOf("'{'literal'}' {{name}} 100%%")).toEqual({ args: ['name'], printf: [] });
    expect(() => placeholdersOf('{a')).toThrow(/unclosed/);
  });
});

const ARCH = `# Architecture

See [the catalogs](../web/src/i18n/en.ts) and [setup](#setup).

## Setup

\`\`\`sh
pnpm install [not a link](nowhere.md)
\`\`\`

## Languages

The page picks a language from the browser.
`;
const README =
  '# Readme\n\nRead [languages](docs/architecture.md#languages) and [vendor](https://example.com/x).\n';
const docs = (arch: string, readme = README) =>
  tree({ 'docs/architecture.md': arch, 'README.md': readme, 'web/src/i18n/en.ts': EN }, [
    'docs/architecture.md',
    'README.md',
  ]);

describe('stage 18 P227 docs class', () => {
  it('the reference is green: relative links resolve, anchors exist, links in code and external links are not judged', () => {
    const o = docsCheck.run(docs(ARCH));
    expect(o.verdict).toBe('pass');
    expect(o.files).toEqual(['docs/architecture.md', 'README.md']);
  });

  it('a broken file link, a broken anchor and an empty link are red', () => {
    expect(rules(docsCheck.run(docs(ARCH.replace('i18n/en.ts', 'i18n/english.ts'))))).toEqual([
      'link-broken@docs/architecture.md',
    ]);
    expect(rules(docsCheck.run(docs(ARCH, README.replace('#languages', '#language'))))).toEqual([
      'anchor-broken@README.md',
    ]);
    expect(rules(docsCheck.run(docs(ARCH.replace('(#setup)', '(#set-up)'))))).toEqual([
      'anchor-broken@docs/architecture.md',
    ]);
    expect(rules(docsCheck.run(docs(ARCH.replace('(#setup)', '()'))))).toEqual([
      'link-empty@docs/architecture.md',
    ]);
  });

  it('an unclosed fence and a skipped heading level are red', () => {
    expect(rules(docsCheck.run(docs(`${ARCH}\n\`\`\`ts\nconst x = 1;\n`)))).toEqual([
      'fence-unclosed@docs/architecture.md',
    ]);
    expect(rules(docsCheck.run(docs(ARCH.replace('## Languages', '#### Languages'))))).toEqual([
      'heading-skip@docs/architecture.md',
    ]);
  });

  it(`a document over ${DOCS_MAX_BYTES} bytes is red with the size rule`, () => {
    const o = docsCheck.run(docs(`${ARCH}\n${'x'.repeat(DOCS_MAX_BYTES)}\n`));
    expect(rules(o)).toEqual(['size@docs/architecture.md']);
  });

  it('a non-Markdown file under docs/ is not judged: unknown', () => {
    expect(docsCheck.run(tree({ 'docs/logo.png': 'PNG' })).verdict).toBe('unknown');
  });

  it('heading slugs follow GitHub: lower case, punctuation dropped, spaces to dashes', () => {
    expect(slugOf('Hello, `World` — v2!')).toBe('hello-world--v2');
    expect(slugOf('Языки и [ссылки](x.md)')).toBe('языки-и-ссылки');
  });
});

describe('stage 18 P227 config class', () => {
  it('a well-formed package.json and a commented tsconfig are green', () => {
    const o = configCheck.run(
      tree({
        'package.json': '{"name": "x", "type": "module", "scripts": {"test": "vitest"}}',
        'tsconfig.json':
          '{\n  // strict\n  "compilerOptions": {"strict": true},\n  "include": ["src"],\n}\n',
      }),
    );
    expect(o.verdict).toBe('pass');
    // package.json — путь зависимостей описи риска (R2), не CI и не выкладка.
    expect(o.risk).toBe('R2');
  });

  it('a JSON syntax error is red with parse, a wrong shape with schema', () => {
    expect(rules(configCheck.run(tree({ 'a/settings.json': '{"a": 1,,}' })))).toEqual([
      'parse@a/settings.json',
    ]);
    expect(rules(configCheck.run(tree({ 'package.json': '{"scripts": {"test": 1}}' })))).toEqual([
      'schema@package.json',
    ]);
    expect(rules(configCheck.run(tree({ 'tsconfig.base.json': '{"include": "src"}' })))).toEqual([
      'schema@tsconfig.base.json',
    ]);
  });

  it('a CI workflow is judged and carries R3 from the risk-path table; a tab-indented YAML is red', () => {
    const ci =
      'name: ci\non:\n  push:\n    branches: [main]\njobs:\n  test:\n    runs-on: ubuntu-latest\n';
    const o = configCheck.run(tree({ '.github/workflows/ci.yml': ci }));
    expect(o.verdict).toBe('pass');
    expect(o.risk).toBe('R3');
    expect(rules(configCheck.run(tree({ 'conf/app.yaml': 'a:\n\tb: 1\n' })))).toEqual([
      'parse@conf/app.yaml',
    ]);
  });

  it('formats out of reach are unknown, not red: TOML, YAML anchors', () => {
    expect(configCheck.run(tree({ 'pyproject.toml': '[x' })).verdict).toBe('unknown');
    expect(configCheck.run(tree({ 'a.yaml': 'base: &b\n  x: 1\nc: *b\n' })).verdict).toBe(
      'unknown',
    );
  });
});

describe('stage 18 P227 kind routing', () => {
  it('the class covering every path is chosen; a path of no class (or none) gives null', () => {
    expect(kindCheckFor([`${I18N}/ru.ts`, `${I18N}/en.ts`])?.id).toBe('translation');
    expect(kindCheckFor(['locales/ru/app.json'])?.id).toBe('translation');
    expect(kindCheckFor(['docs/**', 'README.md'])?.id).toBe('docs');
    expect(kindCheckFor(['package.json', '.github/workflows'])?.id).toBe('config');
    expect(kindCheckFor(['docs/a.md', 'src/x.ts'])).toBeNull();
    expect(kindCheckFor([])).toBeNull();
  });

  it('the class kind is the work kind the risk judge names for the same paths', () => {
    const kindOf = (paths: string[]) =>
      decideRisk({
        ownedPaths: paths,
        files: paths,
        role: 'mechanical',
        contract: false,
        signalRisk: [],
        checkCovered: null,
        checkClasses: [],
        textRisk: null,
        hint: null,
      }).workKind;
    for (const paths of [
      [`${I18N}/ru.ts`],
      ['docs/architecture.md', 'README.md'],
      ['package.json'],
    ]) {
      const cls = kindCheckFor(paths);
      expect(cls?.kind, paths.join(',')).toBe(kindOf(paths));
    }
  });
});
