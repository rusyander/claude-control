import { describe, expect, it } from 'vitest';
import type { CommandEnvelope, CommandKind } from '@agentdeck/contracts/core/commands';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { Scenario } from '@agentdeck/contracts/core/scenario';
import { readJournalLines } from '../../journal/read-lines.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import type { CommandProof } from '../../policy/authority/authority.ts';
import { processCommand } from '../commands.ts';
import { commandEnv } from '../commands/__fixtures__/command-env.ts';
import { presetStep } from '../scenario/presets.ts';
import {
  REMINDER_TEXT,
  ROUTE_FAILURES_CAP,
  ROUTE_RESUME_TEXT,
  TURN_ROUTE_FAILED_SIGNAL,
} from './perform.ts';
import type { ConductorHooks, RunEconomy } from './run.types.ts';
import { stand, type Stand } from './__fixtures__/run-harness.ts';

/**
 * Ход, кончившийся ошибкой маршрута (`SessionEvents.routeFailed`), на настоящем цикле и журнале;
 * подделаны только сессия модели и спрос маршрута (`SessionPort.consult`). Напоминания в такой ход
 * нет; спрос маршрута и слово продолжения в ту же сессию; отказ маршрута или предел подряд —
 * `no-route` с текстом ошибки; чистый ход между сбоями обнуляет счёт.
 */

const WORK: Scenario = {
  id: 'route-retry',
  version: 1,
  title: 't',
  steps: [presetStep('work', 'work', 'Работа', [])],
};
const ERROR = 'API Error: 400 model is not loaded';

const lines = (s: Stand): JournalLine[] => readJournalLines(s.dir, s.taskId).lines;
const details = (s: Stand) =>
  lines(s)
    .filter(
      (l) =>
        l.kind === 'signal' && (l.data as { signal: string }).signal === TURN_ROUTE_FAILED_SIGNAL,
    )
    .map((l) => (l.data as { detail: string }).detail);
const ended = (s: Stand) => {
  const line = lines(s).find((l) => l.kind === 'step.ended');
  return line ? (line.data as { outcome: string; reason?: string }) : undefined;
};

const proof = async (): Promise<CommandProof> => ({
  token: 'core',
  nonce: 'valid',
  peer: 'clear',
  signature: 'absent',
});
function command(s: Stand, kind: CommandKind, fields: CommandEnvelope['fields']) {
  const envelope = {
    cmdId: newId(),
    kind,
    target: { taskId: s.taskId },
    fields,
    proof: {},
  } as CommandEnvelope;
  return processCommand(s.task, envelope, proof, commandEnv());
}
const settle = (ms = 60) => new Promise((r) => setTimeout(r, ms));

/** Шаг с одной сессией, модель «держит» шаг: ходы кончаются только по команде теста. */
async function held(
  extra: { economy?: RunEconomy; hooks?: ConductorHooks[] } = {},
): Promise<{ s: Stand; sends: () => { text: string; cmdId: string }[] }> {
  const s = await stand(
    WORK,
    { model: { 'work:0': 'hold' }, ...(extra.economy ? { economy: extra.economy } : {}) },
    extra.hooks ?? [],
  );
  await s.until(() => s.port.sessions.size === 1);
  const [sess] = [...s.port.sessions.values()];
  return { s, sends: () => sess!.sends };
}

function failTurn(s: Stand): void {
  const [sess] = [...s.port.sessions.values()];
  sess!.on.routeFailed?.(ERROR);
  sess!.on.turnEnded();
}

describe('conductor route retry after a turn ending in a route error', () => {
  it('a failed turn: the route is consulted, the resume text goes into the SAME session, no reminder; the step keeps running', async () => {
    const { s, sends } = await held();
    failTurn(s);
    await s.until(() => sends().some((x) => x.text === ROUTE_RESUME_TEXT));
    expect(details(s)).toEqual([`1/${ROUTE_FAILURES_CAP}: ${ERROR}`]);
    const [sessionId] = [...s.port.sessions.keys()];
    expect(s.port.consults).toEqual([sessionId]);
    expect(sends().some((x) => x.text === REMINDER_TEXT)).toBe(false);
    expect(sends().find((x) => x.text === ROUTE_RESUME_TEXT)?.cmdId).toMatch(/^route-retry:/);
    expect(ended(s)).toBeUndefined();
    await s.stop();
  });

  it(`${ROUTE_FAILURES_CAP} failed turns in a row: no-route naming the error and the count; the last one does not consult`, async () => {
    const { s, sends } = await held();
    for (let k = 1; k < ROUTE_FAILURES_CAP; k += 1) {
      failTurn(s);
      await s.until(() => sends().filter((x) => x.text === ROUTE_RESUME_TEXT).length === k);
    }
    failTurn(s);
    await s.until(() => ended(s) !== undefined);
    expect(ended(s)).toMatchObject({
      outcome: 'failed',
      reason: `no-route: turn failed on the route ${ROUTE_FAILURES_CAP} times: ${ERROR}`,
    });
    expect(details(s).map((d) => d.split(':')[0])).toEqual(
      Array.from({ length: ROUTE_FAILURES_CAP }, (_, i) => `${i + 1}/${ROUTE_FAILURES_CAP}`),
    );
    expect(s.port.consults).toHaveLength(ROUTE_FAILURES_CAP - 1);
    expect(sends().some((x) => x.text === REMINDER_TEXT)).toBe(false);
    await s.stop();
  });

  it('the route refuses on consult: the step ends no-route at once with the refusal and the error, nothing is resent', async () => {
    const { s, sends } = await held();
    s.port.consultAnswer = {
      reason: 'route local:own moved its endpoint (a → b)',
      kind: 'route-unavailable',
    };
    failTurn(s);
    await s.until(() => ended(s) !== undefined);
    expect(ended(s)?.reason).toBe(
      `no-route: route refused after a failed turn: route local:own moved its endpoint (a → b): ${ERROR}`,
    );
    expect(details(s)).toEqual([
      `1/${ROUTE_FAILURES_CAP}: ${ERROR}; route: route local:own moved its endpoint (a → b)`,
    ]);
    expect(sends().some((x) => x.text === ROUTE_RESUME_TEXT)).toBe(false);
    await s.stop();
  });

  it('a clean turn between two failures resets the count: the second failure is 1/N again', async () => {
    const { s, sends } = await held();
    failTurn(s);
    await s.until(() => sends().some((x) => x.text === ROUTE_RESUME_TEXT));
    s.port.turnEnd(Object.keys(s.task.state.steps)[0]!);
    await s.until(() => sends().some((x) => x.text === REMINDER_TEXT));
    failTurn(s);
    await s.until(() => details(s).length === 2);
    expect(details(s)).toEqual([
      `1/${ROUTE_FAILURES_CAP}: ${ERROR}`,
      `1/${ROUTE_FAILURES_CAP}: ${ERROR}`,
    ]);
    await s.stop();
  });

  it('a clean turn the journal never saw (the next turn failed before the loop ran) still resets the count in memory: 1/N, not 2/N', async () => {
    const { s, sends } = await held();
    failTurn(s);
    await s.until(() => sends().some((x) => x.text === ROUTE_RESUME_TEXT));
    // Чистый ход и сразу ход с ошибкой — цикл не успел ни напомнить, ни доставить: строки-границы в
    // журнале нет, обнуляет только счёт в памяти.
    const [sess] = [...s.port.sessions.values()];
    sess!.on.turnEnded();
    failTurn(s);
    await s.until(() => details(s).length === 2);
    expect(details(s)).toEqual([
      `1/${ROUTE_FAILURES_CAP}: ${ERROR}`,
      `1/${ROUTE_FAILURES_CAP}: ${ERROR}`,
    ]);
    expect(lines(s).some((l) => l.kind === 'step.reminded')).toBe(false);
    await s.stop();
  });

  it('chat: a turn ending in a route error is not retried — the human next word goes through (review 1g, finding 1)', async () => {
    const s = await stand({ id: 'chat', version: 1 }, { model: { 'chat:0': 'silent' } });
    await s.until(() => s.port.sessions.size === 1);
    const stepId = Object.keys(s.task.state.steps)[0]!;
    const session = [...s.port.sessions.values()][0]!;
    session.on.turnError?.(ERROR);
    session.on.routeFailed?.(ERROR);
    session.on.turnEnded();
    s.run.wake();
    await settle();
    const msg = await command(s, 'message-to-step', { stepId, text: 'second turn' });
    expect(msg).toMatchObject({ status: 'applied' });
    s.run.wake();
    await s.until(() => session.sends.some((m) => m.text.endsWith('second turn')), 3000);
    expect(s.port.consults).toEqual([]);
    expect(session.sends.some((m) => m.text === ROUTE_RESUME_TEXT)).toBe(false);
    expect(details(s)).toEqual([]);
    await s.stop();
  });

  it('a failed turn is no turn boundary: no turn-end hook, no human word while the route is consulted; both come after the resumed clean turn', async () => {
    const hooked: number[] = [];
    const hint: ConductorHooks = {
      onTurnEnd(_s, turn) {
        hooked.push(turn.seq);
        return Promise.resolve({ send: [] });
      },
    };
    const { s, sends } = await held({ hooks: [hint] });
    const stepId = Object.keys(s.task.state.steps)[0]!;
    s.port.consultHangs = true;
    const msg = await command(s, 'message-to-step', { stepId, text: 'HUMAN WORD' });
    expect(msg).toMatchObject({ status: 'applied' });
    await settle();
    expect(sends().some((x) => x.text.endsWith('HUMAN WORD'))).toBe(false);
    failTurn(s);
    await s.until(() => s.port.consults.length === 1);
    await settle();
    // Спрос висит — ход с ошибкой стоит: ни крючка конца хода, ни слова человека в мёртвый маршрут.
    expect(hooked).toEqual([]);
    expect(sends().some((x) => x.text.endsWith('HUMAN WORD'))).toBe(false);
    s.port.releaseConsults();
    await s.until(() => sends().some((x) => x.text === ROUTE_RESUME_TEXT));
    await settle();
    expect(sends().some((x) => x.text.endsWith('HUMAN WORD'))).toBe(false);
    expect(hooked).toEqual([]);
    // Ход после повтора чистый: крючок и слово человека — теперь.
    s.port.turnEnd(stepId);
    await s.until(() => sends().some((x) => x.text.endsWith('HUMAN WORD')));
    const texts = sends().map((x) => x.text);
    expect(texts.indexOf(ROUTE_RESUME_TEXT)).toBeLessThan(
      texts.findIndex((t) => t.endsWith('HUMAN WORD')),
    );
    expect(hooked).toHaveLength(1);
    await s.stop();
  });

  it('keep-warm: the tick runs while the route is consulted, but no ping goes into the turn that ended in a route error', async () => {
    const offered: number[] = [];
    const economy: RunEconomy = {
      windows: () => [],
      keepWarmTickMs: 10,
      keepWarm: (_t, idle) => {
        offered.push(idle.length);
        return idle.map((i) => ({
          sessionId: i.sessionId,
          word: 'WARM',
          reasons: ['cache age'],
          numbers: {},
        }));
      },
    };
    const { s, sends } = await held({ economy });
    s.port.consultHangs = true;
    failTurn(s);
    await s.until(() => s.port.consults.length === 1);
    const before = offered.length;
    await settle(80);
    // Такт прошёл (не пустая проверка), но сессию в ходе с ошибкой он не видит.
    expect(offered.length).toBeGreaterThan(before);
    expect(offered.every((n) => n === 0)).toBe(true);
    expect(sends().some((x) => x.text === 'WARM')).toBe(false);
    s.port.releaseConsults();
    await s.until(() => sends().some((x) => x.text === ROUTE_RESUME_TEXT));
    expect(sends().some((x) => x.text === 'WARM')).toBe(false);
    await s.stop();
  });

  it('a consult aborted by a core stop is not judged: no turn-route-failed line, the step does not end, it stays running', async () => {
    const { s } = await held();
    const stepId = Object.keys(s.task.state.steps)[0]!;
    s.port.consultHangs = true;
    failTurn(s);
    await s.until(() => s.port.consults.length === 1);
    await s.stop();
    expect(s.port.consultAborts).toBe(1);
    expect(details(s)).toEqual([]);
    expect(ended(s)).toBeUndefined();
    expect(s.task.state.steps[stepId]?.state).toBe('running');
  });

  it('the session ended after the failed turn: no consult, nothing resent — the step ends no-route naming the error', async () => {
    const { s, sends } = await held();
    const [sess] = [...s.port.sessions.values()];
    sess!.on.routeFailed?.(ERROR);
    sess!.on.turnEnded();
    sess!.ended = true;
    sess!.on.ended();
    await s.until(() => ended(s) !== undefined);
    expect(ended(s)).toMatchObject({
      outcome: 'failed',
      reason: `no-route: session ended after a failed turn: ${ERROR}`,
    });
    expect(s.port.consults).toEqual([]);
    expect(sends().some((x) => x.text === ROUTE_RESUME_TEXT)).toBe(false);
    await s.stop();
  });

  it('a core restart keeps the count: two failures, restart, the third one ends no-route "3 times"', async () => {
    const { s, sends } = await held();
    for (let k = 1; k < ROUTE_FAILURES_CAP; k += 1) {
      failTurn(s);
      await s.until(() => sends().filter((x) => x.text === ROUTE_RESUME_TEXT).length === k);
    }
    const [sessionId] = [...s.port.sessions.keys()];
    s.port.reattach = sessionId!;
    await s.restart();
    await s.until(() => s.port.reattach === null);
    await settle();
    failTurn(s);
    await s.until(() => ended(s) !== undefined);
    expect(ended(s)?.reason).toBe(
      `no-route: turn failed on the route ${ROUTE_FAILURES_CAP} times: ${ERROR}`,
    );
    expect(details(s).map((d) => d.split(':')[0])).toEqual(
      Array.from({ length: ROUTE_FAILURES_CAP }, (_, i) => `${i + 1}/${ROUTE_FAILURES_CAP}`),
    );
    expect(s.port.consults).toHaveLength(ROUTE_FAILURES_CAP - 1);
    await s.stop();
  });
});
