import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CheckEntry, CheckRecord } from '@agentdeck/contracts/core/records';
import { afterEach, describe, expect, it } from 'vitest';
import { fixtureRegistry } from '../../verifier/__fixtures__/registry.ts';
import { testRunnerOf } from '../../verifier/profile/ci/runner.ts';
import { checkEntry, makeHarness, type Harness } from './__fixtures__/harness.ts';

/**
 * F9 на настоящем пути: проверка `ci:` с vitest не в штатной форме (`--root . --globals` — узкого
 * шаблона нет) получает повтор флаки упавших тестов по имени — с F11 только по запросу `retry`
 * итога, не сразу за прогоном. Шаблон повтора строит сам профиль
 * (`testRunnerOf`) из команды CI; гонят настоящие вход проверок, очередь, хранилище и настоящий
 * vitest этого репозитория в каталоге копии. Подменено только `vitest` → `node …/vitest.mjs`
 * (бинарь из PATH копии нет) — одинаково в argv CI и в шаблоне.
 *
 * @covers conductor/checks/request/run-once.ts
 * @covers conductor/checks/request/flaky.ts
 * @covers conductor/checks/request/targeted.ts
 * @covers verifier/flaky/flaky.ts
 * @covers verifier/profile/ci/runner.ts
 */

const VITEST = fileURLToPath(new URL('../../../node_modules/vitest/vitest.mjs', import.meta.url));
const CI_ARGV = ['vitest', 'run', '--root', '.', '--globals'];
const real = (argv: readonly string[]): string[] => [process.execPath, VITEST, ...argv.slice(1)];

/** Проверка `ci:` так, как её кладёт профиль: argv CI, `report` и `retry` из `testRunnerOf`. */
function ciEntry(): CheckEntry {
  const runner = testRunnerOf(CI_ARGV);
  if (!runner?.retry || runner.filter) throw new Error('profile built no retry for the CI form');
  return checkEntry({
    id: 'ci:0f9a0f9a',
    unit: 'project',
    argv: real(CI_ARGV),
    filter: undefined,
    ...(runner.report ? { report: runner.report } : {}),
    retry: { ...runner.retry, argv: real(runner.retry.argv) },
    requiredAt: [],
  });
}

type Mode = 'flaky' | 'red' | 'renamed';

/**
 * Тест-файл копии: `breaks` красен, пока нет метки (`flaky`), или всегда (`red`); `renamed` — после
 * первого прогона тест зовётся иначе, и выборка повтора по старому имени не находит ничего.
 * `stays` зелёный.
 */
function testFile(marker: string, mode: Mode): string {
  const name =
    mode === 'renamed' ? `existsSync(${JSON.stringify(marker)}) ? 'moved' : 'breaks'` : "'breaks'";
  return [
    "import { existsSync, writeFileSync } from 'node:fs';",
    "describe('suite', () => {",
    `  it(${name}, () => {`,
    mode === 'red'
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

async function stand(mode: Mode): Promise<{ h: Harness; entry: CheckEntry }> {
  const entry = ciEntry();
  const h = await makeHarness({ registry: { value: fixtureRegistry({ checks: [entry] }) } });
  harnesses.push(h);
  writeFileSync(join(h.dir, 'copy', 'a.test.ts'), testFile(join(h.dir, 'marker'), mode));
  return { h, entry };
}

/** Записи ключа проверки: единица проекта идёт ключом своей формы — он берётся из записи ответа. */
function recordsAt(h: Harness, recordId: string | null | undefined): CheckRecord[] {
  if (!recordId) throw new Error('answer has no record');
  const rec = h.store.record(recordId);
  if (!('value' in rec)) throw new Error('answer record unreadable');
  const got = h.store.scan(rec.value.key);
  if (!('value' in got)) throw new Error('store unreadable');
  return [...got.value.records].sort((a, b) => a.startedAt - b.startedAt);
}

const NARROW = ['--reporter=verbose', '--coverage.enabled=false', '-t', 'suite(?: > | )breaks'];

/**
 * F11 (2a): прогон проверки CI на весь набор записывает красный и сам не повторяет; повтор по имени
 * заказывает итог (дельта с базой) запросом `retry` — так его и гонит сцена.
 */
async function runThenRetry(h: Harness, entry: CheckEntry) {
  const first = await h.service.requestCheck(h.req({ checkId: entry.id, unit: 'app' }));
  const [main, ...rest] = recordsAt(h, 'recordId' in first ? first.recordId : null);
  if (!main) throw new Error('no unit record');
  expect(rest).toEqual([]);
  const answer = await h.service.requestCheck(
    h.req({
      checkId: entry.id,
      unit: 'app',
      retry: { of: main.id, tests: main.failing.map((t) => t.name) },
    } as never),
  );
  return { first, answer, recs: recordsAt(h, main.id) };
}

describe('F9 ci: check without a narrow form retries only its failed tests by name (real vitest)', () => {
  it('a red that passes alone on retry is pass-flaky and quarantined; the main run is exactly the CI argv', async () => {
    const { h, entry } = await stand('flaky');
    const { first, answer, recs } = await runThenRetry(h, entry);
    expect(first).toMatchObject({ kind: 'ran', verdict: { kind: 'fail', reason: 'red' } });
    // Повтор дельты зелёный: ответ `pass`, тест — в карантин; вывода `pass-flaky` на единицу нет —
    // класс её красного решает итог по записям повторов (F10).
    expect(answer).toMatchObject({ kind: 'ran', verdict: { kind: 'pass' } });
    expect(recs).toHaveLength(2);
    const [main, retry] = recs;
    expect(main).toMatchObject({
      grade: 'unit',
      argv: real(CI_ARGV),
      verdict: { kind: 'fail', reason: 'red' },
      failing: [{ name: 'suite > breaks' }],
      failedCount: 1,
    });
    // Повтор — та же команда CI плюс выборка имени: прогнан один упавший тест, `stays` не бежал.
    expect(retry).toMatchObject({ grade: 'retry', verdict: { kind: 'pass' } });
    expect(retry?.argv).toEqual([...real(CI_ARGV), ...NARROW]);
    expect(retry?.passing?.map((t) => t.name)).toEqual(['suite > breaks']);
    expect(h.quarantine.map((q) => [q.test, q.checkId])).toEqual([['suite > breaks', entry.id]]);
    expect(h.badLines).toEqual([]);
  }, 120_000);

  it('a red that stays red on both retries is a real red, nothing quarantined', async () => {
    const { h, entry } = await stand('red');
    const { answer, recs } = await runThenRetry(h, entry);
    expect(answer).toMatchObject({ kind: 'ran', verdict: { kind: 'fail', reason: 'red' } });
    expect(recs.map((r) => [r.grade, r.verdict.kind])).toEqual([
      ['unit', 'fail'],
      ['retry', 'fail'],
      ['retry', 'fail'],
    ]);
    expect(recs.slice(1).map((r) => r.argv)).toEqual([
      [...real(CI_ARGV), ...NARROW],
      [...real(CI_ARGV), ...NARROW],
    ]);
    expect(h.quarantine).toEqual([]);
  }, 120_000);

  it('a retry whose name selection matches nothing proves nothing: the red stays, nothing quarantined', async () => {
    const { h, entry } = await stand('renamed');
    const { answer, recs } = await runThenRetry(h, entry);
    // vitest выходит с 0 на пустой выборке — повтор без вердикта (`selection`), не зелёный.
    expect(recs.map((r) => [r.grade, r.verdict])).toEqual([
      ['unit', { kind: 'fail', reason: 'red' }],
      ['retry', { kind: 'no-verdict', reason: 'selection' }],
    ]);
    expect(answer).toMatchObject({
      kind: 'ran',
      verdict: { kind: 'no-verdict', reason: 'selection' },
      failing: [{ name: 'suite > breaks' }],
    });
    expect(h.quarantine).toEqual([]);
  }, 120_000);
});
