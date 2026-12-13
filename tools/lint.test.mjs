/**
 * `pnpm lint` (`tools/lint.mjs`) режет дерево на части и проверяет каждую своим процессом oxlint.
 * Здесь доказывается то, ради чего разбиение вообще можно доверить гейту:
 *
 * - каждый проверяемый файл попадает ровно в одну часть: объединение частей = набор одиночного
 *   прохода, без пересечений — в том числе вложенная `tools/apps/web` и соседняя `apps/webx`,
 *   которые шаблон исключения не должен задеть;
 * - замечание в любой части даёт код выхода 1;
 * - упавшая часть даёт ненулевой код, даже когда остальные чисты;
 * - вывод всех частей печатается, и упавшая часть не прячет чужие замечания.
 *
 *   node tools/lint.test.mjs
 *
 * Запускается настоящий `tools/lint.mjs` с настоящим oxlint во временном дереве со своим
 * `.oxlintrc.json`; падение части — JS-плагин, который завершает процесс oxlint на файле этой части.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';

const LINT = fileURLToPath(new URL('./lint.mjs', import.meta.url));
const roots = [];

after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

// Плагин падения: на первом файле части из LINT_FX_CRASH процесс oxlint завершается сам —
// кодом 101, как паника, или сигналом.
const CRASH_PLUGIN = `import { normalize } from 'node:path';
export default {
  meta: { name: 'fx' },
  rules: {
    crash: {
      create(context) {
        const target = process.env.LINT_FX_CRASH;
        if (target && context.filename.includes(normalize('/' + target + '/'))) {
          process.stderr.write('fx-crash ' + target + '\\n');
          if (process.env.LINT_FX_CRASH_MODE === 'signal') process.kill(process.pid, 'SIGKILL');
          process.exit(101);
        }
        return {};
      },
    },
  },
};
`;

const CONFIG = {
  categories: { correctness: 'off' },
  jsPlugins: [{ name: 'fx', specifier: './crash-plugin.mjs' }],
  ignorePatterns: ['**/dist/**'],
  rules: { 'no-debugger': 'error', 'no-empty': 'warn', 'fx/crash': 'error' },
  // Правило только для одной части: файл обязан получить те же правила, в какой бы части он ни
  // оказался.
  overrides: [{ files: ['apps/web/**'], rules: { 'no-empty': 'error' } }],
};

const ERROR = 'debugger;\n';
const WARN = 'export function f(a) {\n  if (a) {\n  }\n}\n';
const CLEAN = 'export const x = 1;\n';

/** Временное дерево: `{ путь: содержимое }` плюс конфигурация и плагин падения. */
function tree(files) {
  const root = mkdtempSync(join(tmpdir(), 'lint-shards-'));
  roots.push(root);
  writeFileSync(join(root, '.oxlintrc.json'), JSON.stringify(CONFIG, null, 2));
  writeFileSync(join(root, 'crash-plugin.mjs'), CRASH_PLUGIN);
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  return root;
}

function lint(root, args = [], env = {}) {
  const r = spawnSync(process.execPath, [LINT, ...args], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, LINT_FX_CRASH: '', LINT_FX_CRASH_MODE: '', ...env },
    timeout: 120_000,
  });
  return { code: r.status, signal: r.signal, out: r.stdout, err: r.stderr };
}

/**
 * Находки как `путь:строка:столбец: error|warning правило` — по одной на находку. Вид вывода oxlint
 * зависит от платформы и терминала: на Windows без терминала это строка на находку
 * (`путь:1:1: error eslint(no-debugger): …`), на Linux — блок, где правило стоит в строке
 * `x`/`!` (`×`/`⚠` в терминале), а место — следующей строкой `,-[путь:1:1]`.
 */
function findings(out) {
  const list = [];
  let pending;
  for (const line of out.split(/\r?\n/)) {
    const flat = /^(\S+?:\d+:\d+): (error|warning) (\S+?):/.exec(line);
    if (flat) {
      list.push(`${flat[1]}: ${flat[2]} ${flat[3]}`);
      continue;
    }
    const head = /^\s*([x×!⚠])\s+(\S+?):/.exec(line);
    if (head) {
      pending = {
        severity: head[1] === 'x' || head[1] === '×' ? 'error' : 'warning',
        rule: head[2],
      };
      continue;
    }
    const place = /^\s*(?:,-|╭─)\[(.+?:\d+:\d+)\]/.exec(line);
    if (place && pending) {
      list.push(`${place[1]}: ${pending.severity} ${pending.rule}`);
      pending = undefined;
    }
  }
  return list.sort();
}

const fileOf = (line) => line.slice(0, line.search(/:\d+:\d+: /));

describe('pnpm lint: разбиение на части', () => {
  it('каждый файл проверен ровно одной частью, объединение = одиночный проход', () => {
    const linted = [
      'apps/web/src/a.js',
      'apps/web/src/w.js',
      'apps/server/src/b.js',
      'apps/core/src/c.js',
      'tools/apps/web/d.js',
      'apps/webx/e.js',
      'apps/core2/h.js',
      'packages/p/f.js',
      'g.js',
    ];
    const files = Object.fromEntries(linted.map((path) => [path, ERROR]));
    files['apps/web/src/w.js'] = WARN;
    files['packages/p/w.js'] = WARN;
    files['apps/server/dist/skipped.js'] = ERROR;
    files['dist/skipped.js'] = ERROR;
    const root = tree(files);

    const sharded = lint(root);
    const single = lint(root, ['.']);
    const shardedLines = findings(sharded.out);
    const singleLines = findings(single.out);

    assert.deepEqual(shardedLines, singleLines, 'части вместе = одиночный проход, строка в строку');
    assert.equal(new Set(shardedLines).size, shardedLines.length, 'ни одна находка не повторена');
    assert.deepEqual(
      shardedLines.map(fileOf).sort(),
      [...linted, 'packages/p/w.js'].sort(),
      'каждый проверяемый файл — ровно одна находка, игнорируемые не проверены',
    );
    assert.ok(
      shardedLines.some((line) => line.startsWith('apps/web/src/w.js:') && / error /.test(line)),
      'правило части apps/web действует и в разбиении',
    );
    assert.ok(
      shardedLines.some((line) => line.startsWith('packages/p/w.js:') && / warning /.test(line)),
      'вне apps/web то же правило остаётся предупреждением',
    );
    assert.equal(sharded.code, 1);
  });

  for (const [shard, path] of [
    ['apps/web', 'apps/web/src/a.js'],
    ['apps/server', 'apps/server/src/b.js'],
    ['apps/core', 'apps/core/src/c.js'],
    ['корень', 'packages/p/f.js'],
  ]) {
    it(`замечание только в части ${shard} — код 1`, () => {
      const files = {
        'apps/web/src/a.js': CLEAN,
        'apps/server/src/b.js': CLEAN,
        'apps/core/src/c.js': CLEAN,
        'packages/p/f.js': CLEAN,
      };
      files[path] = ERROR;
      const result = lint(tree(files));
      assert.equal(result.code, 1, result.out + result.err);
      assert.deepEqual(findings(result.out).map(fileOf), [path]);
    });
  }

  it('чистое дерево — код 0, без находок', () => {
    const result = lint(
      tree({
        'apps/web/src/a.js': CLEAN,
        'apps/server/src/b.js': CLEAN,
        'apps/core/src/c.js': CLEAN,
        'g.js': CLEAN,
      }),
    );
    assert.equal(result.code, 0, result.out + result.err);
    assert.deepEqual(findings(result.out), []);
  });

  for (const mode of ['exit', 'signal']) {
    it(`упавшая часть (${mode}) — ненулевой код, вывод остальных частей на месте`, () => {
      const root = tree({
        'apps/web/src/a.js': CLEAN,
        'apps/server/src/b.js': CLEAN,
        'apps/core/src/c.js': WARN,
        'packages/p/f.js': WARN,
      });
      // Без падения то же дерево проходит: предупреждения код не меняют, так что ненулевой код
      // ниже даёт только упавшая часть.
      assert.equal(lint(root).code, 0, 'без падения только предупреждения — код 0');

      const crashed = lint(root, [], { LINT_FX_CRASH: 'apps/server', LINT_FX_CRASH_MODE: mode });
      assert.notEqual(crashed.code, 0, 'падение части не может дать зелёный');
      assert.equal(crashed.signal, null, 'сам lint.mjs завершился кодом, а не умер');
      assert.match(crashed.err, /fx-crash apps\/server/, 'вывод упавшей части показан');
      assert.deepEqual(
        findings(crashed.out).map(fileOf),
        ['apps/core/src/c.js', 'packages/p/f.js'],
        'находки остальных частей показаны',
      );
    });
  }
});
