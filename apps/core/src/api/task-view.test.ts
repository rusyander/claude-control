import { afterEach, describe, expect, it } from 'vitest';
import type { Fact } from '@agentdeck/contracts/core/facts';
import { TASK_CLASSES } from '@agentdeck/contracts/core/lead';
import type { Route, RoutePrice } from '@agentdeck/contracts/core/routes';
import { taskViewSchema } from '@agentdeck/contracts/core/task-view';
import { journalUsage } from '../bootstrap/economy-wiring/usage.ts';
import { seedSession } from '../conductor/model-tools/__fixtures__/seed.ts';
import { raiseHumanPoint } from '../conductor/human/raise.ts';
import { classAsk, intakeAsk } from '../conductor/intake/index.ts';
import { bindingOf } from '../conductor/model-tools/binding.ts';
import { createTaskRegistry } from '../conductor/tasks.ts';
import { P43_TURNS } from '../economy/price/__fixtures__/p43-turns.ts';
import {
  CREATED,
  deps,
  fakeClock,
  FIRST_ROUND,
  SOLO_UNIT,
  tempDir,
} from '../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../journal/read-lines.ts';
import type { LiveTask } from '../journal/resume.ts';
import { newId } from '../lib/ids/uuidv7.ts';
import { startStand, TOKENS, type Stand } from './__fixtures__/api-harness.ts';
import { OWN_ROUTE_ID } from '../routes/local/own/route/context.ts';
import { offlineOfRoutes, priceBookOf, taskViewOf } from './task-view.ts';

/**
 * Вид задачи для панели (этап 9): расход — тем же `spendOf`, что и золотой P43 (аналитика панели
 * над теми же ходами, `economy/price/price.test.ts`), проверки ленты — из решений `check` с их
 * записями, ответ `GET /v1/tasks/:id` проходит строгую схему контракта.
 */

const MONEY: Fact<RoutePrice> = { value: { unit: 'money', source: 'anthropic' } };
/** Числа аналитики панели над `P43_TURNS` (`price.test.ts` PANEL_GOLDEN, пересчёт 15.11.2026). */
const P43_USD = 0.24845;

let stand: Stand | undefined;
afterEach(async () => {
  await stand?.close();
  stand = undefined;
});

async function p43Task(): Promise<{ task: LiveTask; sessionId: string; stepId: string }> {
  const ordered = [...P43_TURNS].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  let wall = Date.parse(ordered[0]!.at);
  const clock = fakeClock(wall);
  const task = await createTaskRegistry(tempDir('view-p43-'), deps({ clock })).create(CREATED);
  const { sessionId, stepId } = seedSession(task, { stepKind: 'work' });
  const got = bindingOf(task, sessionId);
  if (!('binding' in got)) throw new Error(got.reason);
  for (const t of ordered) {
    clock.advance(Date.parse(t.at) - wall);
    wall = Date.parse(t.at);
    journalUsage(task, got.binding, { type: 'usage', ...t });
  }
  return { task, sessionId, stepId };
}

function checkDecision(task: LiveTask, stepId: string, output: Record<string, unknown>): string {
  const decisionId = newId();
  task.append({
    kind: 'decision',
    actor: 'core',
    stepId,
    data: {
      decisionId,
      class: 'check',
      inputs: [],
      facts: [],
      numbers: {},
      reasons: ['test'],
      output: output as never,
    },
  });
  return decisionId;
}

function requested(task: LiveTask, stepId: string): string {
  const checkRunId = newId();
  task.append({
    kind: 'check.requested',
    actor: 'core',
    stepId,
    data: {
      checkRunId,
      checkId: 'unit',
      unit: 'u1',
      key: null,
      grade: 'unit',
      origin: 'core',
      road: 'conductor',
      stepId,
    },
  });
  return checkRunId;
}

describe('task view for the panel (stage 9)', () => {
  it('P43 spend in the view equals the panel golden: total, per session and per step, through spendOf', async () => {
    const { task, sessionId, stepId } = await p43Task();
    const lines = readJournalLines(task.dir, task.taskId).lines;
    const view = taskViewOf({
      taskId: task.taskId,
      state: task.state,
      lines,
      priceFor: await priceBookOf(lines, async () => MONEY),
      attention: null,
    });
    expect(taskViewSchema.parse(view)).toEqual(view);
    expect(view.spend.cost.usd).toBeCloseTo(P43_USD, 12);
    expect(view.spend.cost.turns).toBe(5);
    expect(view.spend.bySession[sessionId]!.cost.usd).toBeCloseTo(P43_USD, 12);
    expect(view.spend.byStep[stepId]!.cost.usd).toBeCloseTo(P43_USD, 12);
    expect(view.spend.tokens).toEqual({
      input: 7740,
      output: 4600,
      cacheRead: 150_000,
      cacheWrite: 19_000,
      cacheWrite1h: 8000,
      turns: 5,
    });
    expect(view.sessions).toEqual([
      expect.objectContaining({
        sessionId,
        stepId,
        cli: 'claude',
        cliVersion: '1',
        route: { kind: 'stub', id: 'stub-1' },
        modelAsked: 'model-a',
        effort: null,
      }),
    ]);
    expect(view.steps.map((s) => [s.stepId, s.stepKind, s.state])).toEqual([
      [stepId, 'work', 'running'],
    ]);
  });

  it('F-56: a delegate on a loopback route the registry marks offline spends no window, though the tier row has no flag', async () => {
    const { task } = await p43Task();
    const real = readJournalLines(task.dir, task.taskId).lines;
    const U = '0193a000-0000-7000-8000-000000000001';
    let seq = 10_000;
    const row = (
      kind: string,
      data: Record<string, unknown>,
      extra: Record<string, unknown> = {},
    ) => {
      seq += 1;
      return {
        v: 1,
        seq,
        at: seq,
        mono: seq,
        bootId: 'b',
        taskId: 't',
        actor: 'core',
        kind,
        data,
        ...extra,
      };
    };
    const synthetic = [
      row('unit.created', { unitId: U, name: 'unit', ownedPaths: [] }),
      row('step.started', { stepId: 'f56', unitId: U, stepKind: 'work' }, { stepId: 'f56' }),
      row(
        'decision',
        {
          decisionId: 'd-f56',
          class: 'delegate',
          reasons: ['r'],
          output: { verdict: 'delegate', difficulty: 'trivial', floor: 'light', signals: {} },
        },
        { stepId: 'f56', unitId: U },
      ),
      row(
        'decision',
        {
          decisionId: 't-f56',
          class: 'tier',
          output: { delegated: true, adapter: 'claude', route: 'local:user:llama', model: 'q' },
        },
        { stepId: 'f56', unitId: U },
      ),
      row('session.started', {
        sessionId: 'x-f56',
        stepId: 'f56',
        route: { id: 'local:user:llama' },
      }),
      row('turn.usage', {
        sessionId: 'x-f56',
        messageId: 'm-f56',
        input: 800,
        cacheRead: 0,
        cacheWrite: 0,
        cacheWrite1h: 0,
        output: 0,
        routeId: 'x',
        model: 'm',
        subagent: false,
        parentSessionId: null,
        remainder: false,
      }),
    ] as unknown as typeof real;
    const lines = [...real, ...synthetic];
    const base = {
      taskId: task.taskId,
      state: task.state,
      lines,
      priceFor: await priceBookOf(lines, async () => MONEY),
      attention: null,
    };
    const line = (v: ReturnType<typeof taskViewOf>) => v.delegation?.saving.pieces[0]?.line ?? '';
    expect(line(taskViewOf(base))).toContain('delegate 800 ');
    expect(line(taskViewOf({ ...base, offline: (id) => id === 'local:user:llama' }))).toContain(
      'delegate 0 ',
    );
  });

  it('no route price port: turns stay tokens without a price, never money by guess (P127)', async () => {
    const { task } = await p43Task();
    const lines = readJournalLines(task.dir, task.taskId).lines;
    const view = taskViewOf({
      taskId: task.taskId,
      state: task.state,
      lines,
      priceFor: await priceBookOf(lines, undefined),
      attention: 'journal did not open',
    });
    expect(view.spend.cost.usd).toBe(0);
    expect(view.spend.cost.unpricedTokens).toBeGreaterThan(0);
    expect(view.attention).toBe('journal did not open');
  });

  it('checks: run/narrow take the record of their own requested run, replay names its record, other kinds are not checks', async () => {
    const { task, stepId } = await p43Task();
    const run = checkDecision(task, stepId, {
      kind: 'run',
      grade: 'unit',
      selection: [],
      reason: 'tree changed',
    });
    const runId = requested(task, stepId);
    task.append({
      kind: 'check.recorded',
      actor: 'core',
      stepId,
      data: { checkRunId: runId, recordId: 'rec-run' },
    });
    const replay = checkDecision(task, stepId, {
      kind: 'replay',
      recordId: 'rec-old',
      header: 'same key',
    });
    checkDecision(task, stepId, { kind: 'wait', checkRunId: runId, deadlineMs: 1 });
    const narrow = checkDecision(task, stepId, {
      kind: 'narrow',
      units: ['u1'],
      selection: [],
      reason: 'one unit',
    });
    requested(task, stepId);
    const lines = readJournalLines(task.dir, task.taskId).lines;
    const view = taskViewOf({
      taskId: task.taskId,
      state: task.state,
      lines,
      priceFor: () => MONEY,
      attention: null,
    });
    expect(view.checks.map((c) => [c.decisionId, c.mode, c.why, c.recordId])).toEqual([
      [run, 'run', 'tree changed', 'rec-run'],
      [replay, 'replay', 'same key', 'rec-old'],
      [narrow, 'narrow', 'one unit', null],
    ]);
  });

  it('GET /v1/tasks/:id carries a view the strict contract accepts; stage-9 reads answer typed codes behind the read token', async () => {
    stand = await startStand();
    const res = await stand.get(`/v1/tasks/${stand.taskId}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { view: unknown; live: boolean };
    const view = taskViewSchema.parse(body.view);
    expect(view.taskId).toBe(stand.taskId);
    expect(view.spend.cost.turns).toBe(0);
    // Заглушки волны 0 заменены чтениями (зона D): у стенда нет реестра маршрутов, профиля,
    // задачи у записи и отчёта — каждый ответ свой типизированный, а не общий 501.
    for (const [path, status, code] of [
      ['/v1/routes', 501, 'not-implemented'],
      ['/v1/profiles/r1', 404, 'no-profile'],
      [`/v1/records/${newId()}`, 400, 'bad-id'],
      [`/v1/tasks/${stand.taskId}/report`, 404, 'no-report'],
    ] as const) {
      const read = await stand.get(path);
      expect({
        path,
        status: read.status,
        code: ((await read.json()) as { code: string }).code,
      }).toEqual({ path, status, code });
      expect((await stand.get(path, '')).status, path).toBe(401);
      expect((await stand.get(path, TOKENS.session)).status, path).toBe(401);
    }
  });

  it('F-56: GET /v1/tasks/:id hands the registry offline flag to the delegation view, so an offline delegate spends no window', async () => {
    // Маршрут сеанса стенда — `stub-1`; id у него не из тех, что вид узнаёт без реестра, поэтому
    // «без окна» он только по `caps.offline` реестра маршрутов, который читает сервер.
    const offlineRoute = {
      id: 'stub-1',
      kind: 'stub',
      caps: { offline: true },
    } as unknown as Route;
    const delegateLine = async (routes: (() => Route[]) | undefined): Promise<string> => {
      stand = await startStand(undefined, routes ? { routes } : {});
      const task = stand.registry.live(stand.taskId)!;
      // Суд `tier` пишет свою строку ДО старта сеанса (отметку «без окна» ledger берёт к сеансу,
      // стартовавшему после неё): шаг со строкой до сеанса строится рукой, как это делает ядро.
      const seedMarked = (numbers: Record<string, unknown>) => {
        const unitId = newId();
        const stepId = newId();
        const sessionId = newId();
        task.append({
          kind: 'unit.created',
          actor: 'core',
          unitId,
          data: {
            unitId,
            repoKey: 'r1',
            branch: `agentdeck/${unitId.slice(0, 8)}`,
            ownedPaths: [],
            ...SOLO_UNIT,
          },
        });
        task.append({
          kind: 'step.started',
          actor: 'core',
          unitId,
          stepId,
          data: { stepId, unitId, stepKind: 'work', budgetMs: 600_000, ...FIRST_ROUND },
        });
        task.append({
          kind: 'step.transition',
          actor: 'core',
          stepId,
          data: { stepId, event: 'start', from: 'queued', to: 'running' },
        });
        task.append({
          kind: 'decision',
          actor: 'core',
          stepId,
          unitId,
          data: {
            decisionId: newId(),
            inputs: [],
            facts: [],
            class: 'tier',
            reasons: ['r'],
            output: { delegated: false },
            // Числа решения лежат рядом с `output` (`tierDecisionBody`), не внутри него.
            numbers,
          } as never,
        });
        task.append({
          kind: 'session.started',
          actor: 'core',
          stepId,
          sessionId,
          data: {
            sessionId,
            stepId,
            adapter: 'claude',
            cliVersion: '1',
            route: { kind: 'stub', id: 'stub-1' },
            hops: [],
            credentialKind: 'none',
            modelAsked: 'model-a',
            modelServed: null,
            effort: null,
            hostPid: process.pid,
            hostStart: `start-${process.pid}`,
            cliPid: null,
            cliStart: null,
            cwd: '/w',
            argv: [],
            resumeOf: null,
            cacheAgeMs: null,
          },
        });
        task.append({
          kind: 'session.transition',
          actor: 'core',
          sessionId,
          data: { sessionId, event: 'spawned', from: 'starting', to: 'live' },
        });
        return { sessionId, stepId, unitId };
      };
      const step = (
        messageId: string,
        input: number,
        rows: Record<string, unknown>[],
        marked?: Record<string, unknown>,
      ) => {
        const { sessionId, stepId, unitId } = marked
          ? seedMarked(marked)
          : seedSession(task, { stepKind: 'work' });
        const got = bindingOf(task, sessionId);
        if (!('binding' in got)) throw new Error(got.reason);
        for (const data of rows)
          task.append({
            kind: 'decision',
            actor: 'core',
            stepId,
            unitId,
            data: { decisionId: newId(), inputs: [], facts: [], numbers: {}, ...data } as never,
          });
        journalUsage(task, got.binding, {
          type: 'usage',
          messageId,
          model: 'claude-opus-4-8',
          input,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          output: 0,
        });
      };
      // Свой шаг задачи: его расход — «верх» куска; суд `tier` отметил его окном (`offline: 0`),
      // так что реестр маршрутов его не обнуляет и среднее есть.
      step('m-own', 1000, [], { offline: 0 });
      // Кусок делегата: отметки суда нет — окно решает реестр по маршруту сеанса.
      step('m-f56', 800, [
        {
          class: 'delegate',
          reasons: ['r'],
          output: { verdict: 'delegate', difficulty: 'trivial', floor: 'light', signals: {} },
        },
        {
          class: 'tier',
          reasons: ['r'],
          output: { delegated: true, adapter: 'claude', route: 'stub-1', model: 'q' },
        },
      ]);
      const res = await stand.get(`/v1/tasks/${stand.taskId}`);
      const body = (await res.json()) as {
        view: { delegation?: { saving: { pieces: { line: string }[] } } };
      };
      await stand.close();
      stand = undefined;
      return body.view.delegation?.saving.pieces[0]?.line ?? '';
    };
    expect(await delegateLine(undefined)).toContain('delegate 800 ');
    expect(await delegateLine(() => [offlineRoute])).toContain('delegate 0 ');
  });

  it('F-185: a registry port that throws does not turn the task view into journal-unreadable; the view falls back to the kind flag', async () => {
    stand = await startStand(undefined, {
      routes: () => {
        throw new Error('registry reload in progress');
      },
    });
    const res = await stand.get(`/v1/tasks/${stand.taskId}`);
    expect(res.status).toBe(200);
    expect(taskViewSchema.safeParse(((await res.json()) as { view: unknown }).view).success).toBe(
      true,
    );
  });

  it('F-186: the offline flag by the registry — a route outside the list falls back to the own-route flag, an entry with offline:false stays online', () => {
    const online = { id: 'stub-1', kind: 'stub', caps: { offline: false } } as unknown as Route;
    const flag = offlineOfRoutes([online])!;
    expect(flag('stub-1')).toBe(false);
    expect(flag('elsewhere')).toBe(false);
    expect(flag(OWN_ROUTE_ID)).toBe(true);
    expect(offlineOfRoutes(undefined)).toBeUndefined();
  });
});

describe('asks carry their dedupe key (stage 11, W3-18 class-ask edge)', () => {
  it('the card ask and the class ask share source intake and differ only by key: intake:<id> vs classify:<id>', async () => {
    const task = await createTaskRegistry(tempDir('view-asks-'), deps()).create(CREATED);
    const card = {
      goal: 'goal',
      acceptance: [],
      area: { paths: [], units: [] },
      constraints: [],
      unknowns: [],
      sourceDigest: 'a'.repeat(64),
    };
    // Вопрос класса (`classify` в alwaysAsk) поднят раньше карточки: кнопка группы его не трогает.
    const klass = raiseHumanPoint(task, classAsk(task.taskId, TASK_CLASSES[0], 'signals'));
    const intake = raiseHumanPoint(task, intakeAsk(task.taskId, card));
    if (klass.kind !== 'asked' || intake.kind !== 'asked') throw new Error('asks not raised');
    const lines = readJournalLines(task.dir, task.taskId).lines;
    const view = taskViewSchema.parse(
      taskViewOf({
        taskId: task.taskId,
        state: task.state,
        lines,
        priceFor: () => MONEY,
        attention: null,
      }),
    );
    expect(view.asks.map((a) => [a.askId, a.source, a.dedupe, a.state])).toEqual([
      [klass.askId, 'intake', `classify:${task.taskId}`, 'open'],
      [intake.askId, 'intake', `intake:${task.taskId}`, 'open'],
    ]);
  });
});
