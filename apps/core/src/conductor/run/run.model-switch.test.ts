import type { CommandEnvelope, CommandKind } from '@agentdeck/contracts/core/commands';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { describe, expect, it } from 'vitest';
import { readJournalLines } from '../../journal/read-lines.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import type { CommandProof } from '../../policy/authority/authority.ts';
import { processCommand } from '../commands.ts';
import { commandEnv } from '../commands/__fixtures__/command-env.ts';
import { MODEL_SWITCH_SIGNAL } from './model-switch.ts';
import { stand, type Script, type Stand } from './__fixtures__/run-harness.ts';

/**
 * Модель словами человека посреди живого разговора (фаза N, раунд 2): правка модели задачи,
 * записанная после запуска сессии чата, меняет модель ЖИВОГО сеанса в конце хода (`setModel` порта
 * сессии → `set_model` CLI), до следующего слова человека. Настоящие цикл дирижёра, свёртка и вход
 * команд; подделана только сессия модели. Отказ CLI оставляет модель прежней и назван строкой
 * `model-switch` с `warn` — по ней панель пишет заметку «со следующей задачи».
 */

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

const settle = (ms = 80) => new Promise((r) => setTimeout(r, ms));

const setModel = (s: Stand, model: string) =>
  command(s, 'set-model', {
    scope: 'task',
    scopeId: s.taskId,
    model,
    effort: null,
    timing: 'safe-point',
  });

async function chat(script: Partial<Script> = {}) {
  const s = await stand(
    { id: 'chat', version: 1 },
    // `hold`: ход кончается только по `turnEnd` теста — смена видна ровно на его конце.
    { model: { 'chat:0': 'hold' }, journalSessions: true, ...script },
  );
  await s.until(() => s.port.sessions.size === 1);
  const stepId = Object.keys(s.task.state.steps)[0]!;
  const sessionId = [...s.port.sessions.keys()][0]!;
  return { s, stepId, sessionId };
}

/** seq последней правки МОДЕЛИ (команда пишет и строку усилия). */
const modelRowSeq = (s: Stand): number =>
  s.task.state.overrides.filter((o) => o.field === 'model').at(-1)!.seq;

function switches(s: Stand): { severity: string; detail: Record<string, unknown> }[] {
  return readJournalLines(s.dir, s.taskId)
    .lines.filter(
      (l): l is JournalLine<'signal'> =>
        l.kind === 'signal' && (l.data as { signal: string }).signal === MODEL_SWITCH_SIGNAL,
    )
    .map((l) => ({
      severity: l.data.severity,
      detail: JSON.parse(l.data.detail) as Record<string, unknown>,
    }));
}

describe('chat: words that name a model switch the live session on the next turn', () => {
  it('a model override written mid-turn reaches the CLI at that turn end, before the next human word, and is journaled info', async () => {
    const { s, stepId, sessionId } = await chat();
    const session = s.port.sessions.get(sessionId)!;
    s.port.turnEnd(stepId);
    s.run.wake();
    await settle();
    // Ход человека идёт, слова назвали модель: правка задачи записана, CLI пока не трогается.
    expect(
      await command(s, 'message-to-step', { stepId, text: 'use opus for this' }),
    ).toMatchObject({ status: 'applied' });
    s.run.wake();
    await s.until(() => session.sends.some((m) => m.text.endsWith('use opus for this')));
    const set = await setModel(s, 'claude-opus-5-5');
    expect(set).toMatchObject({ status: 'applied' });
    s.run.wake();
    await settle();
    expect(s.port.modelSwitches).toEqual([]);

    s.port.turnEnd(stepId);
    s.run.wake();
    await s.until(() => switches(s).length === 1);
    const overrideSeq = modelRowSeq(s);
    expect(s.port.modelSwitches).toEqual([
      { sessionId, model: 'claude-opus-5-5', requestId: `set-model:${sessionId}:${overrideSeq}` },
    ]);
    expect(switches(s)).toEqual([
      {
        severity: 'info',
        detail: {
          overrideSeq,
          requested: 'claude-opus-5-5',
          model: 'claude-opus-5-5',
          ok: true,
          reason: null,
        },
      },
    ]);
    // Свёртка: со следующего хода сеанс отвечает новой моделью — её видят шапка разговора и расход.
    expect(s.task.state.sessions[sessionId]!.modelServed).toBe('claude-opus-5-5');
    // Следующий конец хода той же правки не повторяет.
    s.port.turnEnd(stepId);
    s.run.wake();
    await settle();
    expect(s.port.modelSwitches).toHaveLength(1);
    await s.stop();
  });

  it('the switch goes before the next human word: the word is delivered after the CLI answered', async () => {
    const { s, stepId, sessionId } = await chat();
    const session = s.port.sessions.get(sessionId)!;
    const order: string[] = [];
    const answer = s.port.setModel.bind(s.port);
    s.port.setModel = (id, model, requestId) => {
      order.push(`switch:${model}`);
      return answer(id, model, requestId);
    };
    const send = s.port.send.bind(s.port);
    s.port.send = (id, text, cmdId, origin) => {
      order.push(`send:${text.split('\n').at(-1)}`);
      return send(id, text, cmdId, origin);
    };
    await setModel(s, 'claude-opus-5-5');
    expect(await command(s, 'message-to-step', { stepId, text: 'next word' })).toMatchObject({
      status: 'applied',
    });
    s.port.turnEnd(stepId);
    s.run.wake();
    await s.until(() => session.sends.some((m) => m.text.endsWith('next word')));
    expect(order).toEqual(['switch:claude-opus-5-5', 'send:next word']);
    await s.stop();
  });

  it('words said before the override (the phrase rides in that word) go with the old model even when the override lands before delivery; the switch comes at that turn end', async () => {
    const { s, stepId, sessionId } = await chat();
    const session = s.port.sessions.get(sessionId)!;
    const order: string[] = [];
    const answer = s.port.setModel.bind(s.port);
    s.port.setModel = (id, model, requestId) => {
      order.push(`switch:${model}`);
      return answer(id, model, requestId);
    };
    const send = s.port.send.bind(s.port);
    s.port.send = (id, text, cmdId, origin) => {
      order.push(`send:${text.split('\n').at(-1)}`);
      return send(id, text, cmdId, origin);
    };
    // Ход идёт: слово и следом правка модели из него ждут его конца вместе — тот случай, где без
    // уступки смена шла бы раньше слова, и ход слова, назвавшего модель, отвечала бы уже новая.
    expect(
      await command(s, 'message-to-step', { stepId, text: 'use opus for this' }),
    ).toMatchObject({ status: 'applied' });
    expect(await setModel(s, 'claude-opus-5-5')).toMatchObject({ status: 'applied' });
    s.run.wake();
    await settle();
    expect(order).toEqual([]);
    s.port.turnEnd(stepId);
    s.run.wake();
    await s.until(() => session.sends.some((m) => m.text.endsWith('use opus for this')));
    await settle();
    expect(order).toEqual(['send:use opus for this']);
    s.port.turnEnd(stepId);
    s.run.wake();
    await s.until(() => switches(s).length === 1);
    expect(order).toEqual(['send:use opus for this', 'switch:claude-opus-5-5']);
    await s.stop();
  });

  it('the CLI refuses: the model stays, the refusal is journaled warn with its words, and the same override is not retried', async () => {
    const { s, stepId, sessionId } = await chat();
    s.port.switchAnswer = { ok: false, reason: 'set_model: model must be a string' };
    const before = s.task.state.sessions[sessionId]!.modelAsked;
    await setModel(s, 'claude-opus-5-5');
    s.port.turnEnd(stepId);
    s.run.wake();
    await s.until(() => switches(s).length === 1);
    expect(switches(s)[0]).toEqual({
      severity: 'warn',
      detail: {
        overrideSeq: modelRowSeq(s),
        requested: 'claude-opus-5-5',
        model: before,
        ok: false,
        reason: 'set_model: model must be a string',
      },
    });
    const servedBefore = s.task.state.sessions[sessionId]!.modelServed;
    expect(servedBefore).not.toBe('claude-opus-5-5');
    s.port.turnEnd(stepId);
    s.run.wake();
    await settle();
    expect(s.port.modelSwitches).toHaveLength(1);
    await s.stop();
  });

  it('the port throws a long error: the warn keeps its words, cut to 300 characters', async () => {
    const { s, stepId } = await chat();
    const long = `set_model failed: ${'x'.repeat(2000)}`;
    s.port.setModel = () => Promise.reject(new Error(long));
    await setModel(s, 'claude-opus-5-5');
    s.port.turnEnd(stepId);
    s.run.wake();
    await s.until(() => switches(s).length === 1);
    const reason = (switches(s)[0]!.detail as { reason: string }).reason;
    expect(reason).toBe(long.slice(0, 300));
    await s.stop();
  });

  it('a route with an endpoint holds its model by lease: no set_model, warn names the next session', async () => {
    const { s, stepId } = await chat({
      routes: [
        { adapter: 'claude', route: { kind: 'api-key', id: 'anthropic-key' }, modelPattern: '*' },
      ],
    });
    await setModel(s, 'claude-opus-5-5');
    s.port.turnEnd(stepId);
    s.run.wake();
    await s.until(() => switches(s).length === 1);
    expect(s.port.modelSwitches).toEqual([]);
    expect(switches(s)[0]).toMatchObject({
      severity: 'warn',
      detail: {
        ok: false,
        requested: null,
        reason: expect.stringContaining('holds its model by lease'),
      },
    });
    await s.stop();
  });

  it('an override older than the session (the session started with it) switches nothing', async () => {
    const { s, stepId } = await chat();
    await setModel(s, 'claude-opus-5-5');
    s.port.turnEnd(stepId);
    s.run.wake();
    await s.until(() => switches(s).length === 1);
    // Новая правка той же модели, что уже идёт: CLI не трогается, строка — «уже эта модель».
    await setModel(s, 'claude-opus-5-5');
    s.port.turnEnd(stepId);
    s.run.wake();
    await s.until(() => switches(s).length === 2);
    expect(s.port.modelSwitches).toHaveLength(1);
    expect(switches(s)[1]).toMatchObject({
      severity: 'info',
      detail: { ok: true, model: 'claude-opus-5-5' },
    });
    await s.stop();
  });
});
