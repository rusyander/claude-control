import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { chainScenario, SCENARIO_ID } from './scenario.ts';
import {
  command,
  coreLog,
  git,
  journalOf,
  seatsOf,
  startCore,
  tail,
  until,
  type CommandReply,
  type CoreChild,
  type Stand,
} from './stand.ts';

/**
 * Общие проверки вмешательств — всё из журнала задачи, журнала ядра, мест машины и git:
 * задача дошла до своего конца с коммитами шагов, каждая команда — ровно одно действие (P47),
 * решения названы, места сеансов отданы.
 */

const data = <T>(line: JournalLine): T => line.data as T;

/** Ядро с задачей-черновиком над сценарием-цепочкой и запуск командой через API. */
export async function launchChain(
  stand: Stand,
  ids: readonly string[],
  adapters: readonly string[] = ['claude'],
): Promise<{ core: CoreChild; taskId: string; launch: CommandReply }> {
  const core = await startCore(stand, {
    scenario: chainScenario(1, ids),
    task: {
      title: `proof interventions ${ids.join('→')}`,
      repo: stand.repo,
      scenario: { id: SCENARIO_ID, version: 1 },
      ceiling: 'stub-model',
      adapters: [...adapters],
    },
  });
  const taskId = core.taskId!;
  const launch = await command(stand, core.url, taskId, 'launch', {});
  if (launch.status !== 200) throw new Error(`launch refused: ${JSON.stringify(launch.body)}`);
  return { core, taskId, launch };
}

/** Ждать условия по журналу; срок — с хвостом журнала и записями ядра в сообщении. */
export function waitJournal<T>(
  stand: Stand,
  taskId: string,
  probe: (lines: JournalLine[]) => T | undefined,
  label: string,
  ms = 180_000,
): Promise<T> {
  return until(() => probe(journalOf(stand, taskId)), label, ms).catch((error: unknown) => {
    const notes = coreLog(stand)
      .filter((e) => !String(e.event).startsWith('route.'))
      .slice(-25)
      .map((e) => JSON.stringify(e).slice(0, 300));
    throw new Error(
      `${String(error)}\njournal:\n${tail(journalOf(stand, taskId))}\ncore:\n${notes.join('\n')}`,
    );
  });
}

export const ended = (stand: Stand, taskId: string): Promise<JournalLine[]> =>
  waitJournal(
    stand,
    taskId,
    (lines) => (lines.some((l) => l.kind === 'task.ended') ? lines : undefined),
    'task.ended',
    300_000,
  );

/** id шага → id шага сценария (`a`, `b`, …) по строкам `step.started`. */
export function stepDefs(lines: readonly JournalLine[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const l of lines)
    if (l.kind === 'step.started')
      out.set(data<{ stepId: string }>(l).stepId, data<{ stepDefId: string }>(l).stepDefId);
  return out;
}

export function stepIdOf(lines: readonly JournalLine[], def: string): string | undefined {
  for (const [id, d] of stepDefs(lines)) if (d === def) return id;
  return undefined;
}

export interface SessionRow {
  sessionId: string;
  step: string;
  adapter: string;
  model: string | null;
}

/** Сессии задачи по порядку старта: шаг сценария, CLI, модель, которую ядро попросило. */
export function sessionsOf(lines: readonly JournalLine[]): SessionRow[] {
  const defs = stepDefs(lines);
  return lines
    .filter((l) => l.kind === 'session.started')
    .map((l) => {
      const d = data<{ adapter: string; modelAsked: string | null }>(l);
      return {
        sessionId: l.sessionId!,
        step: defs.get(l.stepId!) ?? '?',
        adapter: d.adapter,
        model: d.modelAsked,
      };
    });
}

/** Решения класса `cls`; у каждого названы причины или исход (P-решение без имени — красное). */
export function decisionsOf(
  lines: readonly JournalLine[],
  cls: string,
): { stepId: string | undefined; reasons: string[]; output: Record<string, unknown> }[] {
  return lines
    .filter((l) => l.kind === 'decision' && data<{ class: string }>(l).class === cls)
    .map((l) => ({
      stepId: l.stepId,
      reasons: data<{ reasons: string[] }>(l).reasons,
      output: data<{ output: Record<string, unknown> }>(l).output,
    }));
}

/**
 * P47: у каждой команды ровно одна строка `command.received` и ровно один исход
 * (`command.applied` или `command.rejected`); строки, которые команда пишет сама, несут её `cmdId`.
 */
export function commandEffects(
  lines: readonly JournalLine[],
  cmdId: string,
): { received: number; outcomes: number; kinds: string[] } {
  const mine = lines.filter((l) => l.cmdId === cmdId);
  return {
    received: mine.filter((l) => l.kind === 'command.received').length,
    outcomes: mine.filter((l) => l.kind === 'command.applied' || l.kind === 'command.rejected')
      .length,
    kinds: mine.map((l) => l.kind),
  };
}

/**
 * Повтор того же `cmdId` (как повторит панель после обрыва): тот же исход, ни одной новой строки
 * журнала с этим `cmdId`.
 */
export async function replayed(
  stand: Stand,
  url: string,
  taskId: string,
  kind: string,
  fields: Record<string, unknown>,
  cmdId: string,
): Promise<{ reply: CommandReply; before: string[]; after: string[] }> {
  const before = commandEffects(journalOf(stand, taskId), cmdId).kinds;
  const reply = await command(stand, url, taskId, kind, fields, cmdId);
  const after = commandEffects(journalOf(stand, taskId), cmdId).kinds;
  return { reply, before, after };
}

/** Действия outbox: у каждого начатого ровно один исход, у одного id — одно начало. */
export function actionOutcomes(lines: readonly JournalLine[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const l of lines) {
    if (!l.kind.startsWith('action.')) continue;
    const id = data<{ actionId: string }>(l).actionId;
    (out[id] ??= []).push(l.kind);
  }
  return out;
}

/** Коммиты ветки единицы над основой (сообщения по порядку) — локальный коммит задачи. */
export function unitCommits(stand: Stand, lines: readonly JournalLine[]): string[] {
  const unit = lines.find((l) => l.kind === 'unit.created');
  if (!unit) return [];
  const branch = data<{ branch: string }>(unit).branch;
  return git(stand.repo, ['log', '--reverse', '--format=%s', `main..${branch}`])
    .split('\n')
    .filter((s) => s.trim() !== '');
}

/** Места сеансов этой задачи на диске машины. */
export const seatsOfTask = (stand: Stand, taskId: string) =>
  seatsOf(stand).filter((s) => s.ticket.taskId === taskId);

/** Записи ядра об отдаче мест этой задачи: шаг сценария → причины по порядку. */
export function seatReleases(
  stand: Stand,
  taskId: string,
  lines: readonly JournalLine[],
): Record<string, string[]> {
  const defs = stepDefs(lines);
  const out: Record<string, string[]> = {};
  for (const e of coreLog(stand)) {
    if (e.event !== 'seat.released' || e.taskId !== taskId) continue;
    (out[defs.get(String(e.stepId)) ?? '?'] ??= []).push(String(e.why));
  }
  return out;
}

export const outcomeOf = (lines: readonly JournalLine[]): string | undefined => {
  const end = lines.find((l) => l.kind === 'task.ended');
  return end ? data<{ outcome: string }>(end).outcome : undefined;
};
