import type {
  CheckDecisionInput,
  CheckRecord,
  CompositionInput,
} from '@agentdeck/contracts/core/records';
import { describe, expect, it } from 'vitest';
import { decideCheck } from '../decide/index.ts';
import { fixtureEntry, fixtureRegistry } from '../__fixtures__/registry.ts';
import { fixtureRecord, red } from '../red/__fixtures__/record.ts';
import { compose } from './compose.ts';

/**
 * Перепрогон неразобранного красного идёт по кругам итога (real6, review «Not proven»): итог просит
 * `rerun-final`, вход проверки (`decideCheck`) отвечает на тот же запрос, раннер кладёт запись, следующий
 * круг итога читает её. Красный, у которого ДО него на том же ключе лежит зелёный (сеанс, не входящий в
 * итог), вердикт ключа даёт `flaky-unresolved`, а не `red`: если вход на такой запрос отвечает повтором
 * по именам (разряд `retry`, записи которого итог не считает), перепрогон просится каждый круг до
 * предела кругов. Здесь оба судьи сведены в один цикл — раннер подменён записью.
 */

const W = 'ci:x';
const K = `${W}-.`.padEnd(64, '0').slice(0, 64);
const BK = `${W}-base-.`.padEnd(64, '0').slice(0, 64);
const outside = ['apps/core/src/economy/a.ts'];
const ROUNDS = 6;

const base = {
  id: W,
  unit: 'project' as const,
  cwd: '',
  filter: undefined,
  report: 'vitest' as const,
  selects: ['packages/web'],
};
const plain = fixtureEntry(base);
const retryableEntry = fixtureEntry({
  ...base,
  retry: { kind: 'vitest', argv: ['vitest', 'run', '{files}', '-t', '{tests}'] },
});
const registryOf = (entry: typeof plain) =>
  fixtureRegistry({
    units: {
      'apps/core': { paths: ['apps/core/'], consumes: [] },
      'packages/web': { paths: ['packages/web/'], consumes: ['packages/ui'] },
      'packages/ui': { paths: ['packages/ui/'], consumes: [] },
    },
    machinery: ['vitest.config.ts'],
    checks: [entry],
  });

function composeOf(entry: typeof plain, records: CheckRecord[]) {
  const input: CompositionInput = {
    repo: 'repo',
    tree: 't'.repeat(64),
    base: 'base',
    registry: registryOf(entry),
    changed: outside,
    records: { [K]: records.filter((r) => r.key === K), [BK]: records.filter((r) => r.key === BK) },
    quarantine: [],
    coverage: 'warn',
    compositionId: '0192f000-0000-7000-8000-0000000000c0',
    keys: [{ checkId: W, unit: '.', key: { value: K }, baseKey: { value: BK } }],
    covered: { value: outside },
    scenarioRequired: [],
    since: 10_000,
  };
  return compose(input);
}

function decideOf(
  entry: typeof plain,
  records: CheckRecord[],
  retry: { of: string; tests: string[] },
) {
  const input: CheckDecisionInput = {
    road: 'conductor',
    entry,
    unit: '.',
    selection: [],
    blockers: [],
    key: { value: K },
    records: { value: records.filter((r) => r.key === K) },
    inflight: null,
    phase: 'final',
    changedUnits: [],
    window: { verdict: 'open', basis: 'economy-window' },
    fresh: null,
    quarantined: [],
    retry,
  };
  return decideCheck(input);
}

/** Круги итога до слова: сколько раз итог просил перепрогон и чем кончилось. */
function drive(entry: typeof plain, rerunIs: 'red' | 'green') {
  // Зелёный сеанса ДО красного: в итог не входит (origin session), но вердикт ключа делает смешанным.
  const sessionGreen = fixtureRecord({
    key: K,
    checkId: W,
    unit: '.',
    origin: 'session',
    startedAt: 10,
  });
  const firstRed = red([], { key: K, checkId: W, unit: '.', startedAt: 20 });
  const greenBase = fixtureRecord({ key: BK, checkId: W, unit: '.', grade: 'base', startedAt: 30 });
  const records: CheckRecord[] = [sessionGreen, firstRed, greenBase];
  let asks = 0;
  let clock = 40;
  for (let round = 1; round <= ROUNDS; round += 1) {
    const out = composeOf(entry, records);
    if (out.kind !== 'run') return { asks, out, round };
    asks += 1;
    const unit = out.units[0];
    if (!unit?.retry) throw new Error('the gate asked a run that is not the rerun');
    const answer = decideOf(entry, records, unit.retry);
    // Ответ записью — прогона нет, круг итога увидит те же записи; прогон — раннер кладёт запись разряда.
    if (answer.kind === 'run') {
      clock += 10;
      records.push(
        rerunIs === 'green'
          ? fixtureRecord({ key: K, checkId: W, unit: '.', grade: answer.grade, startedAt: clock })
          : red([], { key: K, checkId: W, unit: '.', grade: answer.grade, startedAt: clock }),
      );
    }
  }
  return { asks, out: null, round: ROUNDS };
}

describe('a rerun asked by the gate is answered by the check entry in one run, then the gate decides', () => {
  it.each([
    ['not retryable', plain],
    ['retryable', retryableEntry],
  ])(
    'unnamed red with a session green before it (%s), the rerun is red again: one rerun, then red-unchanged',
    (_name, entry) => {
      const { asks, out } = drive(entry, 'red');
      expect(asks).toBe(1);
      expect(out && out.kind === 'refuse' ? out.unmet.map((u) => u.code) : out).toEqual([
        'red-unchanged',
      ]);
    },
  );

  it.each([
    ['not retryable', plain],
    ['retryable', retryableEntry],
  ])(
    'unnamed red with a session green before it (%s), the rerun is green: one rerun, then ready with the unit flaky',
    (_name, entry) => {
      const { asks, out } = drive(entry, 'green');
      expect(asks).toBe(1);
      expect(out).toMatchObject({ kind: 'ready', flaky: [`${W}:.`] });
    },
  );
});
