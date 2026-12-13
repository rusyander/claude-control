import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CheckEntry, CheckRecord } from '@agentdeck/contracts/core/records';
import { afterEach, describe, expect, it } from 'vitest';
import { fixtureRegistry } from '../../verifier/__fixtures__/registry.ts';
import { testRunnerOf } from '../../verifier/profile/ci/runner.ts';
import { checkEntry, makeHarness, type Harness } from './__fixtures__/harness.ts';

/**
 * F10 (b, c) на настоящем пути входа проверок: итоговый шлюз гонит единицу без немедленного повтора
 * флаки (`deferRetry` — повтор решает compose после базы), затем просит повтор по имени ровно тестов
 * дельты (`retry: { of, tests }`). Повтор идёт шаблоном повтора проверки (≤2), зелёный — карантин
 * только этих тестов, без вывода `pass-flaky` на единицу (старые красные не становятся «флаки»).
 * (c) — шаблон повтора по пакетам (`filesFrom: 'unit'`, `units`): тест идёт в своём пакете, файл —
 * от каталога пакета; пакет вне `units` не повторяется, ответ его называет. Гонят настоящие вход,
 * очередь, хранилище и vitest этого репозитория; подменено только `vitest` → `node …/vitest.mjs`.
 *
 * @covers conductor/checks/request/execute.ts
 * @covers conductor/checks/request/flaky.ts
 * @covers conductor/checks/request/run-once.ts
 * @covers verifier/decide/decide.ts
 */

const VITEST = fileURLToPath(new URL('../../../node_modules/vitest/vitest.mjs', import.meta.url));
const CI_ARGV = ['vitest', 'run', '--root', '.', '--globals'];
const real = (argv: readonly string[]): string[] => [process.execPath, VITEST, ...argv.slice(1)];

function ciEntry(over: Partial<CheckEntry> = {}): CheckEntry {
  const runner = testRunnerOf(CI_ARGV);
  if (!runner?.retry || runner.filter) throw new Error('profile built no retry for the CI form');
  return checkEntry({
    id: 'ci:0f10a0f1',
    unit: 'project',
    argv: real(CI_ARGV),
    filter: undefined,
    ...(runner.report ? { report: runner.report } : {}),
    retry: { ...runner.retry, argv: real(runner.retry.argv) },
    requiredAt: [],
    ...over,
  });
}

/** `legacy` красен всегда (старый красный), `breaks` — пока нет метки (`flaky`) или всегда (`red`). */
function suiteFile(name: string, marker: string, breaks: 'flaky' | 'red'): string {
  return [
    "import { existsSync, writeFileSync } from 'node:fs';",
    `describe(${JSON.stringify(name)}, () => {`,
    "  it('legacy', () => { throw new Error('legacy red'); });",
    "  it('breaks', () => {",
    breaks === 'red'
      ? "    throw new Error('always red');"
      : `    if (!existsSync(${JSON.stringify(marker)})) { writeFileSync(${JSON.stringify(marker)}, ''); throw new Error('first run'); }`,
    '  });',
    "  it('stays', () => {});",
    '});',
    '',
  ].join('\n');
}

const harnesses: Harness[] = [];
afterEach(() => {
  for (const h of harnesses.splice(0)) h.close();
});

function recordsAt(h: Harness, recordId: string | null | undefined): CheckRecord[] {
  if (!recordId) throw new Error('answer has no record');
  const rec = h.store.record(recordId);
  if (!('value' in rec)) throw new Error('answer record unreadable');
  const got = h.store.scan(rec.value.key);
  if (!('value' in got)) throw new Error('store unreadable');
  return [...got.value.records].sort((a, b) => a.startedAt - b.startedAt);
}

async function finalRun(breaks: 'flaky' | 'red') {
  const entry = ciEntry();
  const h = await makeHarness({ registry: { value: fixtureRegistry({ checks: [entry] }) } });
  harnesses.push(h);
  writeFileSync(join(h.dir, 'copy', 'a.test.ts'), suiteFile('suite', join(h.dir, 'm'), breaks));
  const answer = await h.service.requestCheck(
    h.req({ checkId: entry.id, unit: 'app', deferRetry: true } as never),
  );
  const [main, ...rest] = recordsAt(h, 'recordId' in answer ? answer.recordId : null);
  if (!main) throw new Error('no unit record');
  return { h, entry, answer, main, rest };
}

const NARROW = (name: string) => [
  '--reporter=verbose',
  '--coverage.enabled=false',
  '-t',
  `suite(?: > | )${name}`,
];

describe('F10 delta retry through the check service (real vitest)', () => {
  it('a final-gate run (deferRetry) records the red without retrying anything: compose decides after the base', async () => {
    const { h, answer, main, rest } = await finalRun('flaky');
    expect(answer).toMatchObject({ kind: 'ran', verdict: { kind: 'fail', reason: 'red' } });
    expect(main.failing.map((t) => t.name)).toEqual(['suite > legacy', 'suite > breaks']);
    expect(rest).toEqual([]);
    expect(h.quarantine).toEqual([]);
  }, 120_000);

  it('a delta retry runs exactly the named test: green → retry record only, that test quarantined, no pass-flaky for the unit', async () => {
    const { h, entry, main } = await finalRun('flaky');
    const answer = await h.service.requestCheck(
      h.req({
        checkId: entry.id,
        unit: 'app',
        retry: { of: main.id, tests: ['suite > breaks'] },
      } as never),
    );
    expect(answer).toMatchObject({ kind: 'ran', verdict: { kind: 'pass' } });
    const recs = recordsAt(h, main.id);
    expect(recs.map((r) => [r.grade, r.verdict.kind])).toEqual([
      ['unit', 'fail'],
      ['retry', 'pass'],
    ]);
    expect(recs[1]?.argv).toEqual([...real(CI_ARGV), ...NARROW('breaks')]);
    expect(recs[1]?.passing?.map((t) => t.name)).toEqual(['suite > breaks']);
    expect(h.quarantine.map((q) => [q.test, q.checkId])).toEqual([['suite > breaks', entry.id]]);
    expect(h.badLines).toEqual([]);
  }, 120_000);

  it('a delta test red on both retries: two retry records, nothing quarantined', async () => {
    const { h, entry, main } = await finalRun('red');
    const answer = await h.service.requestCheck(
      h.req({
        checkId: entry.id,
        unit: 'app',
        retry: { of: main.id, tests: ['suite > breaks'] },
      } as never),
    );
    expect(answer).toMatchObject({ kind: 'ran', verdict: { kind: 'fail', reason: 'red' } });
    const recs = recordsAt(h, main.id);
    expect(recs.map((r) => [r.grade, r.verdict.kind])).toEqual([
      ['unit', 'fail'],
      ['retry', 'fail'],
      ['retry', 'fail'],
    ]);
    expect(recs.slice(1).map((r) => r.argv)).toEqual([
      [...real(CI_ARGV), ...NARROW('breaks')],
      [...real(CI_ARGV), ...NARROW('breaks')],
    ]);
    expect(h.quarantine).toEqual([]);
  }, 120_000);

  it('(c) a per-package retry runs each delta test in its own package with the file from the package dir; a package outside `units` is not retried and is named', async () => {
    const tail = ['--reporter=verbose', '--coverage.enabled=false', '-t', '{tests}'];
    const entry = ciEntry({
      retry: {
        kind: 'vitest',
        argv: [...real(CI_ARGV), '{files}', ...tail],
        filesFrom: 'unit',
        units: ['a'],
      } as never,
    });
    const registry = fixtureRegistry({
      units: { a: { paths: ['pkgs/a/'], consumes: [] }, b: { paths: ['pkgs/b/'], consumes: [] } },
      checks: [entry],
    });
    const h = await makeHarness({ registry: { value: registry } });
    harnesses.push(h);
    for (const p of ['a', 'b']) {
      mkdirSync(join(h.dir, 'copy', 'pkgs', p), { recursive: true });
      writeFileSync(
        join(h.dir, 'copy', 'pkgs', p, `${p}.test.ts`),
        suiteFile(`suite-${p}`, join(h.dir, `m-${p}`), 'flaky'),
      );
    }
    const first = await h.service.requestCheck(
      h.req({ checkId: entry.id, unit: 'a', deferRetry: true } as never),
    );
    const [main] = recordsAt(h, 'recordId' in first ? first.recordId : null);
    if (!main) throw new Error('no unit record');
    expect(main.failing.filter((t) => t.name.endsWith('breaks')).map((t) => t.file)).toEqual([
      'pkgs/a/a.test.ts',
      'pkgs/b/b.test.ts',
    ]);
    const answer = await h.service.requestCheck(
      h.req({
        checkId: entry.id,
        unit: 'a',
        retry: { of: main.id, tests: ['suite-a > breaks', 'suite-b > breaks'] },
      } as never),
    );
    const retries = recordsAt(h, main.id).filter((r) => r.grade === 'retry');
    expect(retries.map((r) => r.argv)).toEqual([
      [...real(CI_ARGV), 'a.test.ts', ...tail.slice(0, 3), 'suite-a(?: > | )breaks'],
    ]);
    // F11 rr-l-01: раннер в пакете печатает `a.test.ts`; запись повтора — от корня репо, как финал.
    expect(retries[0]?.passing).toEqual([{ file: 'pkgs/a/a.test.ts', name: 'suite-a > breaks' }]);
    expect(h.quarantine.map((q) => q.test)).toEqual(['suite-a > breaks']);
    expect('note' in answer ? answer.note : '').toContain('suite-b > breaks');
  }, 120_000);

  it('(d) F11 rr-l-01: the retry runs INSIDE its package (member selector) and prints `a.test.ts`; the record names the file from the repo root, as the final does', async () => {
    // Селектор члена (`pnpm --filter=<unit> exec`) — внешняя граница: крошечный запускатель идёт в
    // каталог пакета и запускает остальное. Раннер там печатает файл от пакета, как в rr-l-01.
    const tail = ['--reporter=verbose', '--coverage.enabled=false', '-t', '{tests}'];
    const entry = ciEntry({
      retry: {
        kind: 'vitest',
        argv: [process.execPath, 'in-unit.mjs', '{units}', ...real(CI_ARGV), '{files}', ...tail],
        filesFrom: 'unit',
        units: ['a'],
      } as never,
    });
    const registry = fixtureRegistry({
      units: { a: { paths: ['pkgs/a/'], consumes: [] } },
      checks: [entry],
    });
    const h = await makeHarness({ registry: { value: registry } });
    harnesses.push(h);
    writeFileSync(
      join(h.dir, 'copy', 'in-unit.mjs'),
      [
        "import { spawnSync } from 'node:child_process';",
        'const [unit, cmd, ...args] = process.argv.slice(2);',
        "const r = spawnSync(cmd, args, { cwd: `pkgs/${unit}`, stdio: 'inherit' });",
        'process.exit(r.status ?? 1);',
        '',
      ].join('\n'),
    );
    mkdirSync(join(h.dir, 'copy', 'pkgs', 'a'), { recursive: true });
    writeFileSync(
      join(h.dir, 'copy', 'pkgs', 'a', 'a.test.ts'),
      suiteFile('suite-a', join(h.dir, 'm-a'), 'flaky'),
    );
    const first = await h.service.requestCheck(
      h.req({ checkId: entry.id, unit: 'a', deferRetry: true } as never),
    );
    const [main] = recordsAt(h, 'recordId' in first ? first.recordId : null);
    if (!main) throw new Error('no unit record');
    await h.service.requestCheck(
      h.req({
        checkId: entry.id,
        unit: 'a',
        retry: { of: main.id, tests: ['suite-a > breaks'] },
      } as never),
    );
    const [retry] = recordsAt(h, main.id).filter((r) => r.grade === 'retry');
    expect(retry?.argv.slice(1, 3)).toEqual(['in-unit.mjs', 'a']);
    expect(retry?.passing).toEqual([{ file: 'pkgs/a/a.test.ts', name: 'suite-a > breaks' }]);
    expect(main.failing).toContainEqual({ file: 'pkgs/a/a.test.ts', name: 'suite-a > breaks' });
  }, 120_000);
});
