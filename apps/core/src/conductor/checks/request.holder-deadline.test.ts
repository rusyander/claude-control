import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_DEADLINE_MS } from '../../verifier/run/deadline.ts';
import { checkRegistry, makeHarness, type Harness } from './__fixtures__/harness.ts';

/**
 * (f) rr-l-01: проверка `ci:dc29dc45` (22 мин) шла фоновым прогоном на новом ключе; итоговый шлюз
 * ждал её 10 мин (у ключа нет выученного — только пол ожидания), объявил держателя зависшим
 * (`lock-timeout`), его свой прогон не получил слот, и compose назвал запись отсутствующей, пока
 * держатель жил и бился. Держателя снимает его собственный срок прогона (история проверки и
 * единицы поверх ключей, без неё — умолчание или бюджет CI): раньше него ожидающий не объявляет
 * замок зависшим и не гонит тот же ключ вторым прогоном.
 *
 * @covers conductor/checks/request/gather.ts
 * @covers verifier/decide/decide.ts
 */

const open: Harness[] = [];
afterEach(() => {
  for (const h of open.splice(0)) h.close();
});

async function harness(shiftMs: number): Promise<Harness> {
  const h = await makeHarness({ shiftMs, answerBudgetMs: 300 });
  open.push(h);
  h.mode('pass');
  return h;
}

const HOLDER = '0192f000-0000-7000-8000-0000000000ee';

describe('(f) a live holder at a new key is waited for until its own run deadline', () => {
  it('(f) past the 10 min floor but before the holder deadline: the answer is running, no second run, no lock-timeout', async () => {
    const h = await harness(11 * 60_000);
    const claim = await h.queue.claimInflight('p', h.keyFor('tests', 'app'), HOLDER);
    expect(claim.claimed).toBe(true);
    const answer = await h.service.requestCheck(h.req());
    expect(answer).toMatchObject({ kind: 'running', checkRunId: HOLDER });
    expect(h.spawns()).toEqual([]);
    const decisions = h.journal.filter((j) => j.kind === 'decision');
    const reasons = decisions.flatMap((j) => (j.data as { reasons: string[] }).reasons);
    expect(reasons).not.toContain('lock-timeout');
    // Срок ожидания — срок прогона держателя (без истории — умолчание), не пол в 10 мин.
    const waits = decisions
      .map((j) => (j.data as unknown as { output: { kind: string; deadlineMs?: number } }).output)
      .filter((o) => o.kind === 'wait');
    expect(waits.length).toBeGreaterThan(0);
    for (const w of waits) expect(w.deadlineMs).toBeGreaterThan(Date.now() + 15 * 60_000);
  });

  it('(f) past the holder own deadline the lock is stale: the run goes ahead and the journal names lock-timeout', async () => {
    const h = await harness(DEFAULT_DEADLINE_MS + 60_000);
    const claim = await h.queue.claimInflight('p', h.keyFor('tests', 'app'), HOLDER);
    expect(claim.claimed).toBe(true);
    const answer = await h.service.requestCheck(h.req());
    expect(answer).toMatchObject({ kind: 'ran', verdict: { kind: 'pass' } });
    expect(h.spawns()).toHaveLength(1);
    const reasons = h.journal
      .filter((j) => j.kind === 'decision')
      .flatMap((j) => (j.data as { reasons: string[] }).reasons);
    expect(reasons).toContain('lock-timeout');
  });

  it('(f) the holder deadline is the check own one: a 45 min CI budget keeps a 31 min holder waited for', async () => {
    const base = checkRegistry();
    const registry = {
      ...base,
      checks: base.checks.map((c) => (c.id === 'tests' ? { ...c, timeoutMs: 45 * 60_000 } : c)),
    };
    const h = await makeHarness({
      shiftMs: 31 * 60_000,
      answerBudgetMs: 300,
      registry: { value: registry },
    });
    open.push(h);
    h.mode('pass');
    const claim = await h.queue.claimInflight('p', h.keyFor('tests', 'app'), HOLDER);
    expect(claim.claimed).toBe(true);
    const answer = await h.service.requestCheck(h.req());
    expect(answer).toMatchObject({ kind: 'running', checkRunId: HOLDER });
    expect(h.spawns()).toEqual([]);
  });
});
