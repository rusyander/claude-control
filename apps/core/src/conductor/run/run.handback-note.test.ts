import type { CommandEnvelope, CommandKind } from '@agentdeck/contracts/core/commands';
import { describe, expect, it } from 'vitest';
import { readJournalLines } from '../../journal/read-lines.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import type { CommandProof } from '../../policy/authority/authority.ts';
import { processCommand } from '../commands.ts';
import { commandEnv } from '../commands/__fixtures__/command-env.ts';
import type { CommandEnv } from '../commands/commands.types.ts';
import type { TakeoverPort } from '../takeover/takeover.types.ts';
import { stand, type Stand } from './__fixtures__/run-harness.ts';

/**
 * Записка возврата (P161) на настоящем цикле дирижёра: перехват пришёл в ходе, где модель уже
 * сдала шаг, и шаг ушёл в проверку без границы хода. Живой прогон P9 (цепочка B) показал: записка
 * была адресована этому шагу и пропадала сигналом `message-undelivered`, а следующий шаг единицы
 * открывался без неё. Свойство: записка — в первом слове следующего шага той же единицы, строка
 * доставки на этот шаг одна, сигнала потери нет. Порт перехвата — заглушка (чат перехвата на
 * настоящем пути — в интеграционном тесте проводки), цикл, журнал и доставка настоящие.
 */

const FEATURE = { id: 'feature', version: 1 };

const strict = async (): Promise<CommandProof> => ({
  token: 'core',
  nonce: 'valid',
  peer: 'clear',
  signature: 'absent',
});

function cmd(taskId: string, kind: CommandKind, fields: CommandEnvelope['fields'] = {}) {
  return { cmdId: newId(), kind, target: { taskId }, fields, proof: {} } as CommandEnvelope;
}

function takeoverEnv(unitId: string): CommandEnv {
  const port: TakeoverPort = {
    open: async () => ({ ok: true, unitId, copy: '/copies/u0', chatTaskId: newId() }),
    close: async () => ({ ok: true, ended: [] }),
  };
  return { ...commandEnv(), takeover: () => port };
}

const lines = (s: Stand) => readJournalLines(s.dir, s.taskId).lines;

describe('hand-back note on the conductor loop (P161)', () => {
  it('the step claimed done in the takeover turn and ended in checking: the note opens the next step of the unit, delivered once, never signalled lost', async () => {
    const s = await stand(FEATURE, { model: { 'intake:0': 'hold' } });
    await s.until(() => s.port.sessions.size === 1);
    const [first, rec] = Object.entries(s.task.state.steps)[0]!;
    const env = takeoverEnv(rec.unitId!);
    expect(await processCommand(s.task, cmd(s.taskId, 'take-over'), strict, env)).toMatchObject({
      status: 'applied',
    });
    // Модель сдаёт шаг в том же ходе; пауза перехвата снимает сессию мягко в безопасной точке,
    // шаг стоит в проверке — границы хода, на которой ушло бы слово, у него больше не будет.
    s.port.act(first, 'claim');
    await s.until(() => s.port.ends.length === 1);
    expect(s.port.ends[0]?.mode).toBe('soft');
    expect(s.task.state.steps[first]?.state).toBe('checking');
    const back = cmd(s.taskId, 'hand-back', { note: 'kept the old name on purpose' });
    // Записка адресована шагу в проверке — тому, что перехват прервал.
    expect(await processCommand(s.task, back, strict, env)).toMatchObject({
      status: 'applied',
      outcome: { stepId: first },
    });
    s.run.wake();
    const delivered = () =>
      lines(s).filter(
        (l) =>
          l.kind === 'message.delivered' &&
          (l.data as { ref: { id: string } }).ref.id === back.cmdId,
      );
    await s.until(() => delivered().length === 1);
    const at = delivered()[0]!.data as { stepId: string; sessionId: string };
    expect(at.stepId).not.toBe(first);
    expect(s.task.state.steps[at.stepId]?.unitId).toBe(rec.unitId);
    const opening = s.port.sessions.get(at.sessionId)!.sends[0]!;
    expect(opening.text).toContain('kept the old name on purpose');
    await s.run.idle();
    expect(delivered()).toHaveLength(1);
    const lost = lines(s).filter(
      (l) => l.kind === 'signal' && (l.data as { subject?: string }).subject === back.cmdId,
    );
    expect(lost).toEqual([]);
    await s.stop();
  });
});
