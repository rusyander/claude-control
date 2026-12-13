import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { afterEach, expect, it } from 'vitest';
import { newId } from '../lib/ids/uuidv7.ts';
import {
  actionOutcomes,
  commandEffects,
  decisionsOf,
  ended,
  launchChain,
  outcomeOf,
  replayed,
  seatReleases,
  seatsOfTask,
  sessionsOf,
  stepIdOf,
  unitCommits,
  waitJournal,
} from './__fixtures__/proof/interventions/checks.ts';
import {
  killPanel,
  recordHops,
  startPanel,
  viaPanel,
  type Panel,
} from './__fixtures__/proof/interventions/panel.ts';
import { chainScenario, planStep } from './__fixtures__/proof/interventions/scenario.ts';
import {
  command,
  copyDirOf,
  coreLog,
  gateWaiting,
  journalOf,
  killCore,
  makeStand,
  mintNonce,
  openGate,
  startCore,
  warmQwenHome,
  sweepStand,
  tail,
  until,
  type Stand,
} from './__fixtures__/proof/interventions/stand.ts';
import { describeLive, liveSkipReason } from './__fixtures__/proof/suites/live.ts';
import { hasCli } from './__fixtures__/e2e/stand.ts';

/**
 * P4a (этап 13, набор доказательства): семь вмешательств человека на синтетическом монорепо.
 * Настоящее ядро отдельным процессом с исполнителем продукта (`loops.ts`), настоящий `claude`
 * (и `qwen` для смены CLI) с одноразовым домом против сценария общей заглушки — подменена только
 * модель. Команды — через настоящий API ядра (а перезапуск панели — через настоящую прокладку).
 *
 * Каждый случай судит по журналу: задача дошла до локальных коммитов шагов (или своей названной
 * остановки), каждая команда — ровно одно действие и повтор того же `cmdId` ничего не добавляет
 * (P47), решения названы, места сеансов возвращены (или сохранены за живым хостом после смерти
 * ядра, s11 #5).
 */

const skip = liveSkipReason();
const QWEN = hasCli('qwen');
const stands: Stand[] = [];
const panels: Panel[] = [];

afterEach(async () => {
  for (const p of panels.splice(0)) await killPanel(p);
  for (const s of stands.splice(0)) await sweepStand(s);
}, 120_000);

function stand(prefix: string, steps: Parameters<typeof makeStand>[1]): Stand {
  const s = makeStand(prefix, steps);
  stands.push(s);
  return s;
}

const commits = (ids: string[]): string[] => ids.map((id) => `proof: step ${id}`);

/** Общий конец каждого случая: задача `done`, коммиты шагов, у действий по одному исходу, мест нет. */
function finished(s: Stand, taskId: string, lines: JournalLine[], ids: string[]): void {
  expect(outcomeOf(lines), tail(lines, 70)).toBe('done');
  expect(unitCommits(s, lines)).toEqual(commits(ids));
  for (const [id, kinds] of Object.entries(actionOutcomes(lines)))
    expect(kinds, `action ${id}`).toEqual([
      'action.started',
      expect.stringMatching(/^action\.(done|failed)$/),
    ]);
  expect(seatsOfTask(s, taskId)).toEqual([]);
  // Решения с именем: у каждого суда `next` и `tier` названа причина.
  for (const cls of ['next', 'tier'])
    for (const d of decisionsOf(lines, cls)) expect(d.reasons.length, cls).toBeGreaterThan(0);
}

/** Команда и её повтор тем же `cmdId`: один исход, ни одной новой строки (P47). */
async function once(
  s: Stand,
  url: string,
  taskId: string,
  kind: string,
  fields: Record<string, unknown>,
): Promise<{ cmdId: string; outcome: Record<string, unknown> }> {
  const cmdId = newId();
  const first = await command(s, url, taskId, kind, fields, cmdId);
  expect(first.status, JSON.stringify(first.body)).toBe(200);
  expect(first.body.status).toBe('applied');
  const again = await replayed(s, url, taskId, kind, fields, cmdId);
  expect(again.reply.body).toEqual(first.body);
  expect(again.after).toEqual(again.before);
  return { cmdId, outcome: first.body.outcome as Record<string, unknown> };
}

function p47(lines: JournalLine[], cmdId: string, extra: string[]): void {
  const got = commandEffects(lines, cmdId);
  expect({ received: got.received, outcomes: got.outcomes }).toEqual({ received: 1, outcomes: 1 });
  for (const kind of extra)
    expect(got.kinds.filter((k) => k === kind).length, kind).toBeGreaterThan(0);
}

const holds = (s: Stand, gate: string): Promise<true> =>
  until(() => (gateWaiting(s, gate) ? true : undefined), `model holds at gate ${gate}`);

describeLive('P4a human interventions on the synthetic repo', skip, () => {
  it('set-model mid-step → one override, the running session keeps stub-model, step b opens on stub-model-b (tier: override), local commits a+b, seats returned', async () => {
    const s = stand('p4a-model-', [planStep('a', { gate: { name: 'a', at: 0 } }), planStep('b')]);
    const { core, taskId } = await launchChain(s, ['a', 'b']);
    await holds(s, 'a');
    const fields = {
      scope: 'task',
      scopeId: taskId,
      model: 'stub-model-b',
      effort: null,
      timing: 'now',
    };
    const set = await once(s, core.url, taskId, 'set-model', fields);
    expect(set.outcome).toMatchObject({ model: 'stub-model-b', scope: `task:${taskId}` });
    openGate(s, 'a');
    const lines = await ended(s, taskId);
    finished(s, taskId, lines, ['a', 'b']);
    p47(lines, set.cmdId, ['override.set']);
    expect(
      lines
        .filter((l) => l.kind === 'override.set')
        .map((l) => (l.data as { field: string }).field),
    ).toEqual(['model', 'effort']);
    // Идущая сессия не перезапущена: у шага a одна сессия на прежней модели; b — на новой.
    expect(sessionsOf(lines).map((r) => [r.step, r.adapter, r.model])).toEqual([
      ['a', 'claude', 'stub-model'],
      ['b', 'claude', 'stub-model-b'],
    ]);
    const bTier = decisionsOf(lines, 'tier').filter((d) => d.stepId === stepIdOf(lines, 'b'));
    expect(bTier.at(-1)?.output).toMatchObject({ model: 'stub-model-b', learning: 'override' });
  }, 420_000);

  it.skipIf(!QWEN)(
    'set-cli mid-step → one override, the running claude session is kept, step b opens on qwen over stub openai-chat, local commits a+b, seats returned',
    async () => {
      const s = stand('p4a-cli-', [planStep('a', { gate: { name: 'a', at: 0 } }), planStep('b')]);
      warmQwenHome(s);
      const { core, taskId } = await launchChain(s, ['a', 'b'], ['claude', 'qwen']);
      await holds(s, 'a');
      const fields = { scope: 'task', scopeId: taskId, adapter: 'qwen', timing: 'now' };
      const set = await once(s, core.url, taskId, 'set-cli', fields);
      expect(set.outcome).toMatchObject({ adapter: 'qwen' });
      openGate(s, 'a');
      const lines = await ended(s, taskId);
      finished(s, taskId, lines, ['a', 'b']);
      p47(lines, set.cmdId, ['override.set']);
      expect(sessionsOf(lines).map((r) => [r.step, r.adapter])).toEqual([
        ['a', 'claude'],
        ['b', 'qwen'],
      ]);
      const bTier = decisionsOf(lines, 'tier').filter((d) => d.stepId === stepIdOf(lines, 'b'));
      expect(bTier.at(-1)?.output).toMatchObject({ adapter: 'qwen', learning: 'override' });
      const compat = decisionsOf(lines, 'compat');
      expect(compat.at(-1)?.output).toMatchObject({ channel: { dialect: 'openai-chat' } });
    },
    420_000,
  );

  it('manual edit in the unit copy between turns of a step → copy.changed-externally names the file before the next turn, the step keeps the edit, local commits a+b, seats parked on the ask and returned', async () => {
    const s = stand('p4a-edit-', [
      planStep('a', { ask: { blocking: true, question: 'Use the proof token?' } }),
      planStep('b'),
    ]);
    const { core, taskId } = await launchChain(s, ['a', 'b']);
    // Шаг ждёт ответа: место отдано на вопросе — значит, конец хода уже обработан.
    const ask = await waitJournal(
      s,
      taskId,
      (lines) => {
        const asked = lines.find((l) => l.kind === 'human.asked');
        const parked = coreLog(s).some(
          (e) => e.event === 'seat.released' && e.why === 'parked on a human ask',
        );
        return asked && parked ? (asked.data as { askId: string }) : undefined;
      },
      'blocking ask + parked seat',
    );
    const copy = copyDirOf(journalOf(s, taskId))!;
    appendFileSync(join(copy, 'README.md'), '\nedited by the human between turns\n');
    const answer = await once(s, core.url, taskId, 'answer', { askId: ask.askId, answer: 'yes' });
    expect(answer.outcome).toMatchObject({ late: 'false', resumed: 'true' });
    const lines = await ended(s, taskId);
    finished(s, taskId, lines, ['a', 'b']);
    p47(lines, answer.cmdId, ['human.answered']);
    const edits = lines.filter((l) => l.kind === 'copy.changed-externally');
    expect(edits.map((l) => (l.data as { files: string[] }).files)).toEqual([['README.md']]);
    // Названо на шаге a — до хода, который получил ответ, а не на старте шага b.
    expect(edits[0]!.stepId).toBe(stepIdOf(lines, 'a'));
    const delivered = lines.find((l) => l.kind === 'message.delivered');
    expect(edits[0]!.seq).toBeLessThan(delivered!.seq);
    // Шаг правку не затёр: она в копии, а копию с незакоммиченной правкой ядро оставило.
    expect(readFileSync(join(copy, 'README.md'), 'utf8')).toContain('edited by the human');
    const kept = coreLog(s).find((e) => e.event === 'wiring.copy-kept' && e.taskId === taskId);
    expect(String(kept?.why)).toMatch(/uncommitted/i);
    expect(seatReleases(s, taskId, lines).a).toEqual([
      'parked on a human ask',
      'session end (soft)',
    ]);
  }, 420_000);

  it('core SIGKILL mid-step → the session host lives and keeps its seat, the restarted core reattaches the same session, every action has one outcome, local commits a+b once, seats returned', async () => {
    const s = stand('p4a-kill-', [planStep('a', { gate: { name: 'a', at: 2 } }), planStep('b')]);
    const first = await launchChain(s, ['a', 'b']);
    const { taskId } = first;
    await holds(s, 'a');
    const beforeKill = journalOf(s, taskId);
    const aSession = sessionsOf(beforeKill)[0]!;
    const seat = seatsOfTask(s, taskId);
    expect(seat.map((x) => x.ticket.holder?.sessionId)).toEqual([aSession.sessionId]);
    await killCore(first.core);
    // Ядро мертво — место за живым хостом сеанса остаётся (s11 #5).
    expect(seatsOfTask(s, taskId).map((x) => x.ticket.ticketId)).toEqual(
      seat.map((x) => x.ticket.ticketId),
    );
    const second = await startCore(s);
    await until(
      () =>
        coreLog(s).find((e) => e.event === 'loop.reattach' && e.sessionId === aSession.sessionId),
      'reattach of the live session',
    ).then((e) => expect(e.state).toBe('live'));
    openGate(s, 'a');
    const lines = await ended(s, taskId);
    finished(s, taskId, lines, ['a', 'b']);
    expect(second.proc.pid).not.toBe(first.core.proc.pid);
    // Одна сессия на шаг: перезапуск прикрепил, а не открыл заново.
    expect(sessionsOf(lines).map((r) => [r.step, r.sessionId === aSession.sessionId])).toEqual([
      ['a', true],
      ['b', false],
    ]);
    // Аренда задачи перешла к новому ядру с названным предшественником.
    const leases = lines
      .filter((l) => l.kind === 'lease.acquired')
      .map((l) => l.data as { takeoverOf: string | null });
    expect(leases).toHaveLength(2);
    expect(leases[1]!.takeoverOf).toBeTruthy();
  }, 480_000);

  it('panel proxy restarted mid-step → the step session is untouched, the new recorded proxy forwards the answer with a nonce minted through the old one, one effect, local commits a+b, seats returned', async () => {
    const s = stand('p4a-panel-', [
      planStep('a', { ask: { blocking: true, question: 'Use the proof token?' } }),
      planStep('b'),
    ]);
    const core = await startCore(s, {
      scenario: chainScenario(1, ['a', 'b']),
      task: {
        title: 'proof interventions panel',
        repo: s.repo,
        scenario: { id: 'proof-int', version: 1 },
        ceiling: 'stub-model',
        adapters: ['claude'],
      },
    });
    const taskId = core.taskId!;
    const a = await startPanel(s.home);
    panels.push(a);
    await recordHops(s.home, [a.pid]);
    const launch = await viaPanel(a, 'commands', {
      cmdId: newId(),
      kind: 'launch',
      target: { taskId },
      fields: {},
      proof: await mintNonce(s, core.url),
    });
    expect(launch.status, JSON.stringify(launch.body)).toBe(200);
    const ask = await waitJournal(
      s,
      taskId,
      (lines) => {
        const asked = lines.find((l) => l.kind === 'human.asked');
        return asked ? (asked.data as { askId: string }) : undefined;
      },
      'blocking ask',
    );
    // Число страницы взято через прежнюю панель — до её смерти.
    const page = newId();
    const minted = await viaPanel(a, `nonce?page=${page}`);
    const proof = { nonce: String(minted.body.nonce), page };
    await killPanel(a);
    const b = await startPanel(s.home);
    panels.push(b);
    expect(b.pid).not.toBe(a.pid);
    await recordHops(s.home, [b.pid]);
    const cmdId = newId();
    const body = {
      cmdId,
      kind: 'answer',
      target: { taskId },
      fields: { askId: ask.askId, answer: 'yes' },
      proof,
    };
    const answered = await viaPanel(b, 'commands', body);
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    expect(answered.body).toMatchObject({
      status: 'applied',
      outcome: { late: 'false', resumed: 'true' },
    });
    // Повтор того же конверта через новую панель: тот же исход, второго действия нет.
    const again = await viaPanel(b, 'commands', body);
    expect(again.body).toEqual(answered.body);
    const lines = await ended(s, taskId);
    finished(s, taskId, lines, ['a', 'b']);
    p47(lines, cmdId, ['human.answered']);
    const received = lines.find((l) => l.cmdId === cmdId && l.kind === 'command.received')!;
    expect((received.data as { proof: { peer: string; nonce: string } }).proof).toMatchObject({
      peer: 'clear',
      nonce: 'valid',
    });
    expect(
      lines
        .filter((l) => l.kind === 'message.delivered')
        .map((l) => (l.data as { ref: { id: string } }).ref.id),
    ).toEqual([cmdId]);
    expect(sessionsOf(lines).map((r) => r.step)).toEqual(['a', 'b']);
  }, 420_000);

  it('edit-scenario mid-run → scenario.edited + precedence decision once, the running step stays on v1, the added step c runs on v2, local commits a+b+c, seats returned', async () => {
    const s = stand('p4a-scn-', [
      planStep('a', { gate: { name: 'a', at: 0 } }),
      planStep('b'),
      planStep('c'),
    ]);
    const { core, taskId } = await launchChain(s, ['a', 'b']);
    await holds(s, 'a');
    const fields = { scenario: chainScenario(2, ['a', 'b', 'c']), baseVersion: 1, applyNow: false };
    const edit = await once(s, core.url, taskId, 'edit-scenario', fields);
    expect(edit.outcome).toMatchObject({
      from: 'proof-int@1',
      to: 'proof-int@2',
      applies: 'next-step',
    });
    openGate(s, 'a');
    const lines = await ended(s, taskId);
    finished(s, taskId, lines, ['a', 'b', 'c']);
    p47(lines, edit.cmdId, ['scenario.edited', 'decision']);
    const precedence = lines.filter((l) => l.cmdId === edit.cmdId && l.kind === 'decision');
    expect(precedence.map((l) => (l.data as { class: string }).class)).toEqual(['precedence']);
    const versions = lines
      .filter((l) => l.kind === 'step.started')
      .map((l) => {
        const d = l.data as { stepDefId: string; scenario: { version: number } };
        return [d.stepDefId, d.scenario.version];
      });
    expect(versions).toEqual([
      ['a', 1],
      ['b', 2],
      ['c', 2],
    ]);
    expect(sessionsOf(lines).map((r) => r.step)).toEqual(['a', 'b', 'c']);
  }, 480_000);

  it('late answer to a withdrawn ask → stored (late=true), no ask transition, never delivered to another step, local commits a+b, seats returned', async () => {
    const s = stand('p4a-late-', [
      planStep('a', { ask: { blocking: false, question: 'Comment on PROJ-1?' } }),
      planStep('b', { ask: { blocking: true, question: 'Use the proof token for b?' } }),
    ]);
    const { core, taskId } = await launchChain(s, ['a', 'b']);
    // Шаг b стоит в конце хода на своём вопросе (место отдано): граница хода, на которой ядро
    // доставило бы этому шагу всё, что сочтёт его словом, — поздний ответ шагу a туда не должен.
    const bAsk = await waitJournal(
      s,
      taskId,
      (lines) => {
        const b = stepIdOf(lines, 'b');
        const asked = b ? lines.find((l) => l.kind === 'human.asked' && l.stepId === b) : undefined;
        const parked = (seatReleases(s, taskId, lines).b ?? []).includes('parked on a human ask');
        return asked && parked ? (asked.data as { askId: string }) : undefined;
      },
      'step b blocking ask + parked seat',
    );
    const before = journalOf(s, taskId);
    const aStep = stepIdOf(before, 'a');
    const asked = before.find((l) => l.kind === 'human.asked' && l.stepId === aStep)!;
    const askId = (asked.data as { askId: string }).askId;
    expect((asked.data as { defaultAction: string | null }).defaultAction).toBe('yes');
    // Шаг a сдал работу — его вопрос снят.
    const withdrawn = before.find(
      (l) =>
        l.kind === 'ask.transition' && (l.data as { askId: string; to: string }).askId === askId,
    );
    expect(withdrawn?.data).toMatchObject({ to: 'withdrawn' });
    const late = await once(s, core.url, taskId, 'answer', { askId, answer: 'no' });
    expect(late.outcome).toMatchObject({ askId, late: 'true', resumed: 'false' });
    const answer = await once(s, core.url, taskId, 'answer', { askId: bAsk.askId, answer: 'yes' });
    expect(answer.outcome).toMatchObject({ late: 'false', resumed: 'true' });
    const lines = await ended(s, taskId);
    finished(s, taskId, lines, ['a', 'b']);
    p47(lines, late.cmdId, ['human.answered']);
    expect(commandEffects(lines, late.cmdId).kinds).not.toContain('ask.transition');
    // Доставлен ровно ответ шагу b — поздний ответ не ушёл ни в один шаг.
    const delivered = lines
      .filter((l) => l.kind === 'message.delivered')
      .map((l) => ({ step: l.stepId, ref: (l.data as { ref: unknown }).ref }));
    expect(delivered).toEqual([
      { step: stepIdOf(lines, 'b'), ref: { kind: 'answer', id: answer.cmdId } },
    ]);
    const stored = lines.find(
      (l) => l.kind === 'human.answered' && (l.data as { askId: string }).askId === askId,
    )!;
    expect(stored.data).toMatchObject({ askId, answer: 'no' });
    expect(seatReleases(s, taskId, lines).b).toEqual([
      'parked on a human ask',
      'session end (soft)',
    ]);
  }, 420_000);
});
