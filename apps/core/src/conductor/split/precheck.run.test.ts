import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { ModelToolReply, StepDoneCall } from '@agentdeck/contracts/core/model-tools';
import type { SendOrigin } from '@agentdeck/contracts/core/user-layer';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { splitHooksWith, splitPrecheckPort } from '../../bootstrap/conductor-wiring/split.ts';
import type { ConductorWiringDeps } from '../../bootstrap/conductor-wiring/conductor-wiring.types.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import { toolDeps } from '../model-tools/__fixtures__/seed.ts';
import { bindingOf } from '../model-tools/binding.ts';
import { handleModelTool } from '../model-tools/model-tools.ts';
import type { ModelToolDeps } from '../model-tools/model-tools.types.ts';
import { FakePort, stand, type Script, type Stand } from '../run/__fixtures__/run-harness.ts';
import { presetOf } from '../scenario/presets.ts';
import { gitRepo, testEnv, type TestEnv } from './__fixtures__/split-stand.ts';

/**
 * Деление внутри `step_done` (P219, P220) на настоящем цикле дирижёра: свёртка, `decideNext`,
 * оценка до точки деления, настоящий вход инструмента модели (`handleModelTool` → `step_done`) с
 * настоящим портом предпроверки (`splitPrecheckPort`) и настоящий конец шага (`splitHooksWith` →
 * `postStep` → `runSplitPoint`). Подделана только модель: сессия плана сдаёт заданные вызовы
 * `step_done` по очереди в одном ходе, пока ядро не примет, — как слабая модель, правящая отказ.
 */

type Units = NonNullable<StepDoneCall['units']>;

const SCENARIO = presetOf({ id: 'feature', version: 1 })!;

/** Два куска на одном файле: P39 shared-path — суд деления отказывает. */
const shared = (tag: string): Units => [
  { name: `api-${tag}`, ownedPaths: ['src/**'] },
  { name: `web-${tag}`, ownedPaths: ['src/a.ts'] },
];
const GOOD: Units = [
  { name: 'api', ownedPaths: ['src/**'] },
  { name: 'lib', ownedPaths: ['lib/**'] },
];

/** Сессия плана сдаёт вызовы `step_done` по очереди в одном ходе, пока ядро не примет. */
class PlanModelPort extends FakePort {
  readonly replies: { key: string; reply: ModelToolReply }[] = [];
  private readonly calls: Record<string, Units[]>;
  private readonly tools: () => ModelToolDeps;
  constructor(script: Script, calls: Record<string, Units[]>, tools: () => ModelToolDeps) {
    super(script);
    this.calls = calls;
    this.tools = tools;
  }

  override send(sessionId: string, text: string, cmdId: string, origin?: SendOrigin) {
    const sent = super.send(sessionId, text, cmdId, origin);
    const sess = this.sessions.get(sessionId);
    const rec = sess ? this.task.state.steps[sess.stepId] : undefined;
    const key = rec ? `${rec.stepDefId}:${rec.round}` : '';
    const queue = this.calls[key]?.splice(0);
    if (sess && rec && queue?.length) setImmediate(() => void this.turn(sessionId, key, queue));
    return sent;
  }

  /** Вызовы с этого номера модель шлёт одновременно (F-156); -1 — все по очереди. */
  parallelFrom = -1;

  private async callOf(sessionId: string, key: string, units: Units): Promise<ModelToolReply> {
    const bound = bindingOf(this.task, sessionId);
    if (!('binding' in bound)) throw new Error(bound.reason);
    const call = {
      stepId: bound.binding.stepId,
      outcome: 'done',
      requirements: [],
      summary: 'plan',
      units,
    };
    const reply = await handleModelTool(this.task, bound.binding, 'step_done', call, this.tools());
    this.replies.push({ key, reply });
    return reply;
  }

  private async turn(sessionId: string, key: string, queue: Units[]): Promise<void> {
    const split = this.parallelFrom < 0 ? queue.length : this.parallelFrom;
    let accepted = false;
    for (const units of queue.slice(0, split)) {
      const reply = await this.callOf(sessionId, key, units);
      if (reply.ok) {
        accepted = true;
        break;
      }
    }
    if (!accepted) await Promise.all(queue.slice(split).map((u) => this.callOf(sessionId, key, u)));
    this.sessions.get(sessionId)?.on.turnEnded();
  }
}

let root: string;
let env: TestEnv;
let repo: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'core-split-precheck-'));
  env = testEnv(join(root, 'scenarios'));
  repo = gitRepo(root, 'mono', { 'src/a.ts': '1', 'lib/b.ts': '2' });
});
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

interface Run {
  stand: Stand;
  port: PlanModelPort;
  lines: JournalLine[];
}

async function runPlan(
  calls: Record<string, Units[]>,
  precheck = true,
  parallelFrom = -1,
): Promise<Run> {
  let current: Stand | null = null;
  const live = () => (current as Stand).task;
  const deps = {
    registry: { live: () => live() },
    layout: { config: join(root, 'config.json') },
    note: () => undefined,
  } as unknown as ConductorWiringDeps;
  const hooks = splitHooksWith(deps, env);
  const tools = (): ModelToolDeps => ({
    ...toolDeps(),
    ...(precheck ? { splitPrecheck: splitPrecheckPort(() => env) } : {}),
  });
  let port: PlanModelPort | null = null;
  const hold = Object.fromEntries(Object.keys(calls).map((k) => [k, 'hold' as const]));
  const script: Script = {
    estimate: true,
    journalSessions: true,
    repos: [{ repoKey: 'r1', path: repo, baseRef: 'main' }],
    model: hold,
    maxDecisions: 200,
    portOf: (s) => {
      port = new PlanModelPort(s, calls, tools);
      port.parallelFrom = parallelFrom;
      return port;
    },
  };
  current = await stand(SCENARIO, script, [{ postStep: hooks.postStep! }]);
  await current.until((t) => t.state.task !== 'estimating', 10_000);
  await current.stop();
  return {
    stand: current,
    port: port as unknown as PlanModelPort,
    lines: readJournalLines(current.dir, current.taskId).lines,
  };
}

const ofKind = <K extends JournalLine['kind']>(run: Run, kind: K): JournalLine<K>[] =>
  run.lines.filter((l): l is JournalLine<K> => l.kind === kind);

const planSteps = (run: Run) =>
  Object.values(run.stand.task.state.steps).filter((s) => s.stepDefId === 'plan');

const planSessions = (run: Run) =>
  ofKind(run, 'session.started').filter(
    (l) => run.stand.task.state.steps[l.data.stepId]?.stepDefId === 'plan',
  );

const refusals = (run: Run) =>
  ofKind(run, 'signal')
    .map((l) => l.data as { signal: string; detail?: string })
    .filter((d) => d.signal === 'step-done-refused')
    .map((d) => d.detail ?? '');

describe('split inside step_done: a refused proposal is fixed in the same session (P219, P220)', () => {
  it('P219 refuse-then-fix in ONE session: one split.proposed, no new plan session, plan round stays 0', async () => {
    const run = await runPlan({ 'plan:0': [shared('1'), GOOD] });
    expect(run.port.replies.map((r) => (r.reply.ok ? 'ok' : r.reply.code))).toEqual([
      'split-refused',
      'ok',
    ]);
    const first = run.port.replies[0]!.reply as { message: string };
    expect(first.message).toMatch(/shared/);
    expect(first.message).toMatch(/in-session refusal 1 of 3/);
    expect(ofKind(run, 'split.proposed')).toHaveLength(1);
    expect(ofKind(run, 'split.decided').map((l) => l.data.outcome)).toEqual(['accepted']);
    expect(planSteps(run).map((s) => s.round)).toEqual([0]);
    expect(planSessions(run)).toHaveLength(1);
    expect(refusals(run)).toHaveLength(1);
    expect(refusals(run)[0]).toMatch(/^split-refused: .*proposal sha256:[0-9a-f]{64}/);
    expect(run.stand.task.state.task).toBe('awaiting-launch');
  });

  it('P220 a byte-identical resubmission is refused split-identical without a judge run and without spending a refusal', async () => {
    const bad = shared('1');
    const run = await runPlan({
      'plan:0': [bad, structuredClone(bad), shared('2'), shared('3'), GOOD],
    });
    expect(run.port.replies.map((r) => (r.reply.ok ? 'ok' : r.reply.code))).toEqual([
      'split-refused',
      'split-identical',
      'split-refused',
      'split-refused',
      'ok',
    ]);
    const identical = run.port.replies[1]!.reply as { message: string };
    expect(identical.message).toMatch(/identical/);
    expect(identical.message).toMatch(/shared/);
    // Три новых отказа и повтор — всё ещё один круг, одна сессия, одно предложение в журнале.
    expect(planSteps(run).map((s) => s.round)).toEqual([0]);
    expect(planSessions(run)).toHaveLength(1);
    expect(ofKind(run, 'split.proposed')).toHaveLength(1);
    expect(ofKind(run, 'split.decided').map((l) => l.data.outcome)).toEqual(['accepted']);
  });

  it('A9 the 4th in-session refusal takes the old path: split.proposed refused, the step stops split-refused, the next plan round fixes it', async () => {
    const run = await runPlan({
      'plan:0': [shared('1'), shared('2'), shared('3'), shared('4')],
      'plan:1': [GOOD],
    });
    expect(run.port.replies.map((r) => `${r.key}:${r.reply.ok ? 'ok' : r.reply.code}`)).toEqual([
      'plan:0:split-refused',
      'plan:0:split-refused',
      'plan:0:split-refused',
      'plan:0:ok',
      'plan:1:ok',
    ]);
    const third = run.port.replies[2]!.reply as { message: string };
    expect(third.message).toMatch(/in-session refusal 3 of 3/);
    expect(ofKind(run, 'split.decided').map((l) => l.data.outcome)).toEqual([
      'refused',
      'accepted',
    ]);
    // Прежняя остановка: красный круг 0 с кодом `split-refused` и причиной суда.
    const red = ofKind(run, 'signal')
      .map((l) => l.data as { signal: string; subject: string; detail?: string })
      .filter((d) => d.signal === 'step-red');
    expect(red).toHaveLength(1);
    expect(`${red[0]!.subject}: ${red[0]!.detail}`).toMatch(/split-refused: .*shared/);
    expect(refusals(run).filter((d) => d.startsWith('split-refused: '))).toHaveLength(3);
    expect(
      planSteps(run)
        .map((s) => s.round)
        .sort(),
    ).toEqual([0, 1]);
    expect(planSessions(run)).toHaveLength(2);
    expect(run.stand.task.state.task).toBe('awaiting-launch');
  });

  it('F-156 the third and fourth proposals sent at once: exactly three in-session refusals, the other call takes the old path', async () => {
    const run = await runPlan(
      {
        'plan:0': [shared('1'), shared('2'), shared('3'), shared('4')],
        'plan:1': [GOOD],
      },
      true,
      2,
    );
    expect(run.port.replies.map((r) => `${r.key}:${r.reply.ok ? 'ok' : r.reply.code}`)).toEqual([
      'plan:0:split-refused',
      'plan:0:split-refused',
      'plan:0:split-refused',
      'plan:0:ok',
      'plan:1:ok',
    ]);
    expect(refusals(run).filter((d) => d.startsWith('split-refused: '))).toHaveLength(3);
  });

  it('accepted first time: the journal is the same as without the precheck', async () => {
    const shape = (run: Run) =>
      run.lines
        .filter((l) => l.kind !== 'decision' || (l.data as { class: string }).class !== 'next')
        .map((l) =>
          l.kind === 'signal' ? `signal:${(l.data as { signal: string }).signal}` : l.kind,
        );
    const withPrecheck = await runPlan({ 'plan:0': [GOOD] });
    const without = await runPlan({ 'plan:0': [GOOD] }, false);
    expect(shape(withPrecheck)).toEqual(shape(without));
    expect(refusals(withPrecheck)).toEqual([]);
    expect(ofKind(withPrecheck, 'split.decided').map((l) => l.data.outcome)).toEqual(['accepted']);
  });
});
