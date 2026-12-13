import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CheckEntry, CheckRecord } from '@agentdeck/contracts/core/records';
import { afterEach, describe, expect, it } from 'vitest';
import { fixtureRegistry } from '../../verifier/__fixtures__/registry.ts';
import { testRunnerOf } from '../../verifier/profile/ci/runner.ts';
import { checkEntry, makeHarness, type Harness } from './__fixtures__/harness.ts';
import { argvBudget } from './request/targeted.ts';

/**
 * F11 (2a): проверка CI на весь набор (без своего `filter`, с повтором по имени `retry`) не
 * повторяет красный сразу ни на какой дороге. В rr-s-01 ранний прогон простоя (`idle-prerun`)
 * повторил все 85 имён одной командой — без пакета, длиннее предела командной строки Windows.
 * Повтор такой проверки решает итог: дельта с базой, по пакетам (F10). Проверка со своим узким
 * `filter` повторяет сразу, как было. Гонят настоящие вход, очередь, хранилище и vitest этого
 * репозитория; подменено только `vitest` → `node …/vitest.mjs`.
 *
 * @covers conductor/checks/request/execute.ts
 */

const VITEST = fileURLToPath(new URL('../../../node_modules/vitest/vitest.mjs', import.meta.url));
const CI_ARGV = ['vitest', 'run', '--root', '.', '--globals'];
const real = (argv: readonly string[]): string[] => [process.execPath, VITEST, ...argv.slice(1)];

function ciEntry(): CheckEntry {
  const runner = testRunnerOf(CI_ARGV);
  if (!runner?.retry || runner.filter) throw new Error('profile built no retry for the CI form');
  return checkEntry({
    id: 'ci:0f11a0f1',
    unit: 'project',
    argv: real(CI_ARGV),
    filter: undefined,
    ...(runner.report ? { report: runner.report } : {}),
    retry: { ...runner.retry, argv: real(runner.retry.argv) },
    requiredAt: ['publish'],
  });
}

const SUITE = [
  "describe('suite', () => {",
  "  it('breaks', () => { throw new Error('always red'); });",
  "  it('stays', () => {});",
  '});',
  '',
].join('\n');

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

async function runOn(road: 'idle-prerun' | 'conductor') {
  const entry = ciEntry();
  const h = await makeHarness({ registry: { value: fixtureRegistry({ checks: [entry] }) } });
  harnesses.push(h);
  writeFileSync(join(h.dir, 'copy', 'a.test.ts'), SUITE);
  const answer = await h.service.requestCheck(
    h.req({
      checkId: entry.id,
      unit: 'app',
      road,
      ...(road === 'idle-prerun' ? { class: 'background' as const } : {}),
    }),
  );
  return { answer, recs: recordsAt(h, 'recordId' in answer ? answer.recordId : null) };
}

describe('F11 whole-suite CI check: no immediate retry on any road', () => {
  it('idle-prerun: the red is recorded, no retry record follows', async () => {
    const { answer, recs } = await runOn('idle-prerun');
    expect(answer).toMatchObject({ kind: 'ran', verdict: { kind: 'fail', reason: 'red' } });
    expect(recs.map((r) => [r.grade, r.verdict.kind])).toEqual([['unit', 'fail']]);
  }, 120_000);

  it('conductor road: the same — the final composition decides the retry by delta', async () => {
    const { recs } = await runOn('conductor');
    expect(recs.map((r) => [r.grade, r.verdict.kind])).toEqual([['unit', 'fail']]);
  }, 120_000);
});

/**
 * F11 (2c): повтор дельты по многим длинным именам не превышает предел командной строки — выборка
 * делится на несколько прогонов повтора, каждый своей записью; вместе они называют каждый тест.
 * Тест падает на первом прогоне (своя метка) и проходит на повторе. Предел свой у системы
 * (`argvBudget`: 7500 на Windows, 100 000 вне её), и выборка берётся в полтора предела — иначе на
 * Linux 120 имён влезали в один повтор и деление не проверялось.
 */
const BUDGET = argvBudget();
const nameOf = (i: number): string =>
  `t-${String(i).padStart(4, '0')} a long descriptive test title that pads the selection well past the limit`;
const N = Math.max(120, Math.ceil((BUDGET * 1.5) / nameOf(0).length));

function manyFile(dir: string): string {
  const its = Array.from({ length: N }, (_, i) => {
    const marker = JSON.stringify(join(dir, `m-${i}`));
    return `  it(${JSON.stringify(nameOf(i))}, () => { if (!existsSync(${marker})) { writeFileSync(${marker}, ''); throw new Error('first'); } });`;
  });
  return [
    "import { existsSync, writeFileSync } from 'node:fs';",
    "describe('suite', () => {",
    ...its,
    '});',
    '',
  ].join('\n');
}

describe('F11 delta retry stays under the command-line limit', () => {
  it(`${N} long names: every retry argv ≤ ${BUDGET} chars, together they prove every test`, async () => {
    const entry = ciEntry();
    const h = await makeHarness({ registry: { value: fixtureRegistry({ checks: [entry] }) } });
    harnesses.push(h);
    writeFileSync(join(h.dir, 'copy', 'a.test.ts'), manyFile(h.dir));
    const first = await h.service.requestCheck(
      h.req({ checkId: entry.id, unit: 'app', deferRetry: true } as never),
    );
    const [main] = recordsAt(h, 'recordId' in first ? first.recordId : null);
    if (!main) throw new Error('no unit record');
    expect(main.failing).toHaveLength(N);
    await h.service.requestCheck(
      h.req({
        checkId: entry.id,
        unit: 'app',
        retry: { of: main.id, tests: main.failing.map((t) => t.name) },
      } as never),
    );
    const retries = recordsAt(h, main.id).filter((r) => r.grade === 'retry');
    expect(retries.length).toBeGreaterThan(1);
    for (const r of retries) expect(r.argv.join(' ').length).toBeLessThanOrEqual(BUDGET);
    const proven = new Set(retries.flatMap((r) => (r.passing ?? []).map((t) => t.name)));
    expect(proven.size).toBe(N);
  }, 300_000);
});
