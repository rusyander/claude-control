import type { JournalKind, JournalLine } from '@agentdeck/contracts/core/journal';
import { describe, expect, it } from 'vitest';
import { numbersOf } from './numbers.ts';

/**
 * Счёт чисел прогона (P3, кейс core-proof-031) на журнале с известными суммами. Строки собраны
 * в памяти: схема данных здесь не судится — её держит писатель журнала; судится сам счёт.
 */

const S1 = 'sess-impl';
const S2 = 'sess-review';
const SETUP = 'cmd-setup';
const proof = (p: Record<string, string>) => ({
  token: 'core',
  nonce: 'absent',
  peer: 'clear',
  signature: 'absent',
  ...p,
});
let seq = 0;
function line<K extends JournalKind>(
  kind: K,
  data: unknown,
  at = 1_000 + seq * 10,
): JournalLine<K> {
  seq += 1;
  return {
    v: 1,
    seq,
    at,
    mono: at,
    bootId: 'b',
    taskId: 't',
    kind,
    actor: 'core',
    data,
  } as JournalLine<K>;
}
const usage = (sessionId: string, messageId: string, u: Record<string, number>, extra = {}) =>
  line('turn.usage', {
    sessionId,
    messageId,
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite1h: 0,
    output: 0,
    routeId: 'stub',
    model: 'opus',
    subagent: false,
    parentSessionId: null,
    ...u,
    ...extra,
  });

function journal(): JournalLine[] {
  seq = 0;
  return [
    line('task.created', {}, 1_000),
    line('human.asked', { source: 'intake' }),
    line('human.answered', { askId: 'a1', answer: 'да', channel: 'panel' }, 1_100),
    line('unit.created', { unitId: 'u1' }),
    line('unit.created', { unitId: 'u2' }),
    line('step.started', { stepId: 'st1', stepKind: 'implement', round: 0 }),
    line('session.started', { sessionId: S1, stepId: 'st1', adapter: 'claude' }),
    usage(S1, 'm1', {
      input: 100,
      cacheRead: 1_000,
      cacheWrite: 200,
      cacheWrite1h: 50,
      output: 40,
    }),
    // Повтор того же сообщения с растущими итогами — в счёт идёт последний.
    usage(S1, 'm1', {
      input: 100,
      cacheRead: 2_000,
      cacheWrite: 200,
      cacheWrite1h: 50,
      output: 60,
    }),
    line('tool.event', { sessionId: S1, effectClass: 'read' }, 1_200),
    line('tool.event', { sessionId: S1, effectClass: 'edit' }, 1_300),
    line('agent.spawned', { kind: 'subagent', background: true }),
    usage('sub-1', 'm2', { input: 10, output: 5 }, { subagent: true, parentSessionId: S1 }),
    line('step.ended', { stepId: 'st1', outcome: 'done' }),
    line('step.started', { stepId: 'st2', stepKind: 'review', round: 0 }),
    line('session.started', { sessionId: S2, stepId: 'st2', adapter: 'qwen' }),
    usage(S2, 'm3', { input: 300, cacheRead: 500, output: 20 }, { model: 'stub-qwen' }),
    line('step.ended', { stepId: 'st2', outcome: 'failed' }),
    line('step.started', { stepId: 'st3', stepKind: 'review', round: 1 }),
    line('step.ended', { stepId: 'st3', outcome: 'done' }),
    // Пропущенные шаги (ревью чистое, профиль не тот) — не попытка: ни первый круг, ни переделка.
    line('step.started', { stepId: 'st4', stepKind: 'fix', round: 0 }),
    line('step.ended', { stepId: 'st4', outcome: 'skipped' }),
    line('step.started', { stepId: 'st5', stepKind: 'review', round: 2 }),
    line('step.ended', { stepId: 'st5', outcome: 'skipped' }),
    usage('orphan', 'm4', { input: 50, output: 0 }),
    // Человек доказан номером страницы при токене ядра: панель этой машины ходит именно так.
    line('command.received', { kind: 'set-model', proof: proof({ nonce: 'valid' }) }),
    line('command.received', { kind: 'approve-split', proof: proof({ peer: 'telegram' }) }),
    line('command.received', { kind: 'step-done', proof: proof({ token: 'session' }) }),
    line('command.received', { kind: 'set-route', proof: proof({}) }),
    // Подготовка харнесса тоже несёт номер страницы, но вмешательством не считается.
    {
      ...line('command.received', { kind: 'set-stop', proof: proof({ nonce: 'valid' }) }),
      cmdId: SETUP,
    },
    line('decision', { class: 'tier' }),
    line('decision', { class: 'tier' }),
    line('decision', { class: 'budget' }),
    line('task.ended', { outcome: 'done' }, 5_000),
  ];
}

describe('numbersOf (core-proof-031)', () => {
  const n = numbersOf(journal(), { setupCmdIds: [SETUP] });

  it('sums tokens per message once, the last repeat wins', () => {
    expect(n.tokens.total).toMatchObject({
      input: 460,
      cacheRead: 2_500,
      cacheWrite: 200,
      cacheWrite1h: 50,
      output: 85,
      budget: 745,
      turns: 4,
    });
    // input 460 + read 250 + short write 150×1.25 + 1h 50×2 + output 85×5
    expect(n.tokens.total.relCost).toBeCloseTo(460 + 250 + 187.5 + 100 + 425, 6);
  });

  it('attributes rows by role × adapter × model, a subagent to its parent step', () => {
    const row = (role: string) => n.tokens.rows.find((r) => r.role === role);
    expect(row('implement')).toMatchObject({
      adapter: 'claude',
      model: 'opus',
      input: 110,
      cacheRead: 2_000,
      turns: 2,
    });
    expect(row('review')).toMatchObject({
      adapter: 'qwen',
      model: 'stub-qwen',
      input: 300,
      cacheRead: 500,
    });
    expect(row('unknown')).toMatchObject({ input: 50 });
    expect(n.unknownSpendShare).toBeCloseTo(50 / 745, 6);
  });

  it('counts steps, first pass, rework, units, sessions', () => {
    expect(n.steps.implement).toEqual({
      steps: 1,
      skipped: 0,
      firstPassTotal: 1,
      firstPassDone: 1,
      maxRound: 0,
    });
    expect(n.steps.review).toEqual({
      steps: 3,
      skipped: 1,
      firstPassTotal: 1,
      firstPassDone: 0,
      // Круг 2 только пропущен — в maxRound идёт последний сыгранный круг, 1.
      maxRound: 1,
    });
    // Пропущенный шаг первого круга не роняет долю первого круга, а пропуск на круге 2 — не переделка.
    expect(n.steps.fix).toEqual({
      steps: 1,
      skipped: 1,
      firstPassTotal: 0,
      firstPassDone: 0,
      maxRound: 0,
    });
    expect(n.rework).toBe(1);
    expect(n.units).toBe(2);
    expect(n.sessions).toBe(2);
  });

  it('counts asks, human-proven commands (not session, unproven or harness setup), agents, decisions', () => {
    expect(n.asks).toEqual({ total: 1, bySource: { intake: 1 } });
    expect(n.interventions).toEqual({
      count: 3,
      kinds: { answer: 1, 'set-model': 1, 'approve-split': 1 },
    });
    // Без списка подготовки та же команда — вмешательство.
    expect(numbersOf(journal()).interventions.kinds['set-stop']).toBe(1);
    expect(n.agents).toEqual({ spawned: 1, subagents: 1, background: 1 });
    expect(n.decisions).toEqual({ tier: 2, budget: 1 });
  });

  it('F4 one human answer is one intervention: the command that produced the human.answered is not counted again', () => {
    seq = 0;
    const answered = numbersOf([
      line('task.created', {}),
      line('human.asked', { source: 'intake' }),
      {
        ...line('command.received', { kind: 'answer', proof: proof({ nonce: 'valid' }) }),
        cmdId: 'c1',
      },
      { ...line('human.answered', { askId: 'a1', answer: 'да', channel: 'panel' }), cmdId: 'c1' },
      line('human.asked', { source: 'launch' }),
      {
        ...line('command.received', { kind: 'approve-split', proof: proof({ nonce: 'valid' }) }),
        cmdId: 'c2',
      },
      { ...line('human.answered', { askId: 'a2', answer: 'go', channel: 'panel' }), cmdId: 'c2' },
      // Команда человека без ответа на вопрос — своё вмешательство.
      {
        ...line('command.received', { kind: 'set-model', proof: proof({ nonce: 'valid' }) }),
        cmdId: 'c3',
      },
    ]);
    expect(answered.asks.total).toBe(2);
    expect(answered.interventions).toEqual({ count: 3, kinds: { answer: 2, 'set-model': 1 } });
  });

  it('names outcome and times', () => {
    expect(n.outcome).toBe('done');
    expect(n.times).toEqual({
      createdAt: 1_000,
      firstAnswerAt: 1_100,
      firstEditAt: 1_300,
      endedAt: 5_000,
      wallMs: 4_000,
    });
  });

  it('an unfinished journal is open, with no wall time', () => {
    const open = numbersOf(journal().filter((l) => l.kind !== 'task.ended'));
    expect(open.outcome).toBe('open');
    expect(open.times.wallMs).toBeNull();
  });
});

describe('numbersOf — model-weighted relative cost (relCostW)', () => {
  it('one Opus 5.5 and one Sonnet 5.5 turn of equal tokens: relCostW 4:2, relCost 1:1', () => {
    seq = 0;
    const tokens = { input: 100, cacheRead: 1_000, cacheWrite: 200, cacheWrite1h: 50, output: 40 };
    const lines = [
      line('task.created', {}, 1_000),
      line('step.started', { stepId: 'a', stepKind: 'implement', round: 0 }),
      line('session.started', { sessionId: 'sa', stepId: 'a', adapter: 'claude' }),
      usage('sa', 'ma', tokens, { model: 'claude-opus-5-5' }),
      line('step.ended', { stepId: 'a', outcome: 'done' }),
      line('step.started', { stepId: 'b', stepKind: 'review', round: 0 }),
      line('session.started', { sessionId: 'sb', stepId: 'b', adapter: 'claude' }),
      usage('sb', 'mb', tokens, { model: 'claude-sonnet-5-5' }),
      line('step.ended', { stepId: 'b', outcome: 'done' }),
    ];
    const n = numbersOf(lines);
    const opus = n.tokens.rows.find((r) => r.model === 'claude-opus-5-5')!;
    const sonnet = n.tokens.rows.find((r) => r.model === 'claude-sonnet-5-5')!;
    expect(opus.relCost).toBeCloseTo(sonnet.relCost, 9);
    expect(opus.relCostW / sonnet.relCostW).toBeCloseTo(4 / 2, 9);
    expect(opus.relCostW).toBeCloseTo(4 * opus.relCost, 9);
    expect(n.tokens.total.relCostW).toBeCloseTo(opus.relCostW + sonnet.relCostW, 9);
  });

  it('an unknown model is weighted 5, above Opus 5.5 (4), never as free', () => {
    seq = 0;
    const n = numbersOf([usage('x', 'm', { input: 100 }, { model: 'stub-qwen' })]);
    expect(n.tokens.total.relCostW).toBeCloseTo(5 * n.tokens.total.relCost, 9);
  });
});
