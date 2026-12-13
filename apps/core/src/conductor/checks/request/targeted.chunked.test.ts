import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { fixtureEntry } from '../../../verifier/__fixtures__/registry.ts';
import { retryEntry } from '../../../verifier/flaky/index.ts';
import { testRunnerOf } from '../../../verifier/profile/ci/runner.ts';
import { argvFor } from '../../../verifier/run/argv.ts';
import { argvBudget, chunked, cmdLineLength } from './targeted.ts';

/**
 * F11 rr-s-01 (2c): повтор 85 имён одной командой cmd.exe отказал «слишком длинная командная строка».
 * Группа повтора делится на куски под предел строки; тест, что один его не влезает, не повторяется.
 *
 * @covers conductor/checks/request/targeted.ts
 */

const runner = testRunnerOf(['vitest', 'run', '--root', '.', '--globals']);
if (!runner?.retry) throw new Error('profile built no retry for the CI form');
const entry = fixtureEntry({ argv: ['vitest', 'run'], filter: undefined, retry: runner.retry });
const BUDGET = 7500;
const test = (i: number, len = 1500) => ({
  file: `apps/app/t${i}.test.ts`,
  name: `t${i} ${'x'.repeat(len)}`,
});
const target = (tests: { file: string }[]) => ({
  unit: 'app',
  unitDir: 'apps/app',
  files: tests.map((t) => t.file),
});
const lengthOf = (g: ReturnType<typeof chunked>['groups'][number]): number =>
  argvFor(retryEntry(entry), {
    unit: 'app',
    selection: g.tests.map((t) => t.name),
    base: null,
    files: g.target?.files ?? [],
    unitDir: 'apps/app',
  }).argv.join(' ').length;

describe('F11 retry argv budget', () => {
  it('Windows keeps under cmd.exe 8191 with room for quoting; elsewhere one argument limit', () => {
    expect(argvBudget('win32')).toBe(7500);
    expect(argvBudget('linux')).toBe(100_000);
    expect(argvBudget('darwin')).toBe(100_000);
  });

  it('ten 1.5k names: several chunks, each argv under the budget, in order, each with only its own files', () => {
    const tests = Array.from({ length: 10 }, (_, i) => test(i));
    const { groups, over } = chunked(entry, 'app', { target: target(tests), tests }, BUDGET);
    expect(over).toEqual([]);
    expect(groups.length).toBeGreaterThan(1);
    expect(groups.flatMap((g) => g.tests)).toEqual(tests);
    for (const g of groups) {
      expect(lengthOf(g)).toBeLessThanOrEqual(BUDGET);
      expect(g.target?.files).toEqual(g.tests.map((t) => t.file));
    }
  });

  it('a single name over the budget alone goes to `over`, the rest still chunks', () => {
    const tests = [test(0), test(1, 9000), test(2)];
    const { groups, over } = chunked(entry, 'app', { target: target(tests), tests }, BUDGET);
    expect(over).toEqual([tests[1]]);
    expect(groups.flatMap((g) => g.tests)).toEqual([tests[0], tests[2]]);
  });

  it('under the budget: one group, as before', () => {
    const tests = [test(0, 10), test(1, 10)];
    const { groups } = chunked(entry, 'app', { target: target(tests), tests }, BUDGET);
    expect(groups).toHaveLength(1);
  });
});

/**
 * D1 (rr-l-01 real2): `pnpm exec vitest` на Windows идёт через `vitest.cmd` и cmd.exe, cross-spawn
 * экранирует `^` каждый пробел и метасимвол — строка команды 48 имён из 7427 сырых знаков стала
 * 11895 и отказала «Слишком длинная командная строка» (запись без вердикта за 793 мс). Куски
 * мерились по сырому argv и считались влезшими.
 */
describe('D1 Windows retry command line is measured escaped', () => {
  const record = (
    JSON.parse(
      gunzipSync(
        readFileSync(
          new URL('../../../verifier/red/__fixtures__/real2-economy.json.gz', import.meta.url),
        ),
      ).toString('utf8'),
    ) as { id: string; argv: string[] }[]
  ).find((r) => r.id.startsWith('9ca00c44') && r.id.endsWith('.1'));
  if (!record) throw new Error('real record 9ca00c44.1 missing');
  // Имена обратно из шаблона `-t`: части описаний делит `(?: > | )`, имена — незащищённая `|`.
  const unescape = (s: string): string => s.replace(/\\([.*+?^${}()|[\]\\])/g, '$1');
  const names = record.argv[record.argv.indexOf('-t') + 1]!.replaceAll('(?: > | )', ' > ')
    .split(/(?<!\\)\|/)
    .map(unescape);
  const files = record.argv.filter((a) => a.endsWith('.test.ts')).map((f) => `apps/server/${f}`);
  const tests = names.map((name, i) => ({
    name,
    file: files[Math.floor((i * files.length) / names.length)] as string,
  }));
  const pnpmEntry = fixtureEntry({
    argv: ['pnpm', '-r', 'test'],
    filter: undefined,
    retry: {
      kind: 'vitest',
      filesFrom: 'unit',
      argv: [
        'pnpm',
        '--filter=@agentdeck/server',
        '--fail-if-no-match',
        'exec',
        'vitest',
        'run',
        '{files}',
        '--reporter=verbose',
        '--coverage.enabled=false',
        '-t',
        '{tests}',
      ],
    },
  });
  const argvOf = (g: { target?: { files: string[] }; tests: { name: string }[] }): string[] =>
    argvFor(retryEntry(pnpmEntry), {
      unit: 'server',
      selection: g.tests.map((t) => t.name),
      base: null,
      files: g.target?.files ?? [],
      unitDir: 'apps/server',
    }).argv;
  const whole = {
    target: {
      unit: 'server',
      unitDir: 'apps/server',
      files: [...new Set(tests.map((t) => t.file))],
    },
    tests,
  };

  it('the premise: 48 real names fit the budget by the raw join, and not by the escaped line', () => {
    expect(names).toHaveLength(48);
    expect(argvOf(whole).join(' ').length).toBeLessThanOrEqual(BUDGET);
    expect(cmdLineLength(argvOf(whole))).toBeGreaterThan(8191);
  });

  it('win32: the 48 names split, every chunk escaped line is within the budget', () => {
    const { groups, over } = chunked(pnpmEntry, 'server', whole, BUDGET, 'win32');
    expect(over).toEqual([]);
    expect(groups.length).toBeGreaterThan(1);
    expect(groups.flatMap((g) => g.tests)).toEqual(tests);
    for (const g of groups) expect(cmdLineLength(argvOf(g))).toBeLessThanOrEqual(BUDGET);
  });

  it('win32: a name that fits raw but not escaped alone goes to `over`, the rest still runs', () => {
    // ~3 тыс. знаков сырыми, но каждый пробел дважды экранирован (`^^^ `) — строка за предел.
    const long = { name: `long > ${'x '.repeat(1500)}`, file: tests[0]!.file };
    const group = { target: whole.target, tests: [long, tests[0]!] };
    expect(argvOf({ ...group, tests: [long] }).join(' ').length).toBeLessThanOrEqual(BUDGET);
    const { groups, over } = chunked(pnpmEntry, 'server', group, BUDGET, 'win32');
    expect(over).toEqual([long]);
    expect(groups.flatMap((g) => g.tests)).toEqual([tests[0]]);
  });

  it('linux: still one command, the argument limit is far away', () => {
    const { groups } = chunked(pnpmEntry, 'server', whole, argvBudget('linux'), 'linux');
    expect(groups).toHaveLength(1);
  });

  it('cmdLineLength: quote + `^` before a space and a metachar, twice', () => {
    // `a b` → `"a b"` → `^"a^ b^"` → второй проход экранирует и сами `^`: `^^^"a^^^ b^^^"`.
    expect(cmdLineLength(['a b'])).toBe('^^^"a^^^ b^^^"'.length);
    // Разделитель аргументов не экранируется.
    expect(cmdLineLength(['x', 'y'])).toBe('^^^"x^^^" ^^^"y^^^"'.length);
  });
});
