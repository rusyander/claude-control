import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { JournalDataV1 } from '@agentdeck/contracts/core/journal';
import { tierDecisionBody } from '../../../economy/records.ts';
import { decideTier } from '../../../economy/tier.ts';
import { deps, FIRST_ROUND, SOLO_UNIT } from '../../../journal/__fixtures__/journal-harness.ts';
import { resume, type LiveTask } from '../../../journal/resume.ts';
import { newId } from '../../../lib/ids/uuidv7.ts';
import { ensureDir } from '../../../platform/safe-io/files.ts';

/**
 * Прогон с двумя руками для чисел по рукам (N2): настоящий писатель журнала в `<runDir>/task/`, суд
 * ступени — настоящий `decideTier` и тело строки `tierDecisionBody`, как их пишет `routeStep`.
 * Единица A — автор понижен (поданная модель Sonnet), шаг первого круга `done`, ревью нашло одно
 * blocking, одно major и одно minor. Единица B — автор на потолке (Opus), первый круг `failed`,
 * переделка `done`, ревью нашло одно major. Ревью обеих — на потолке. Каждый шаг тратит одни и те
 * же токены, поэтому цена руки считается в тесте по формуле, а не списывается с ответа.
 *
 * Запуск отдельно (тест сборщика `tools/qa/proof/collect-records.test.mjs`):
 *   node --experimental-strip-types arms-fixture.ts <runDir>   → id задачи последней строкой
 */

export const ARMS_TOKENS = {
  input: 100,
  cacheRead: 1_000,
  cacheWrite: 200,
  cacheWrite1h: 50,
  output: 40,
};
export const SONNET = 'claude-sonnet-5-5';
export const OPUS = 'claude-opus-5-5';

const LADDER = { claude: { models: [SONNET, OPUS], efforts: [] } };
const ROUTE = {
  adapter: 'claude',
  route: { kind: 'stub' as const, id: 'stub-1' },
  modelPattern: '*',
};

type Severity = 'blocking' | 'major' | 'minor' | 'nit';

function step(
  task: LiveTask,
  o: {
    unitId: string;
    kind: string;
    round: number;
    lowered: boolean;
    served: string;
    outcome: 'done' | 'failed';
    findings?: Severity[];
  },
): void {
  const stepId = newId();
  task.append({
    kind: 'step.started',
    actor: 'core',
    unitId: o.unitId,
    stepId,
    data: {
      stepId,
      unitId: o.unitId,
      stepKind: o.kind,
      budgetMs: 600_000,
      ...FIRST_ROUND,
      round: o.round,
    },
  });
  task.append({
    kind: 'step.transition',
    actor: 'core',
    stepId,
    data: { stepId, event: 'start', from: 'queued', to: 'running' },
  });
  const tier = decideTier({
    taskId: task.taskId,
    unitId: o.unitId,
    stepId,
    stepModel: { tier: o.lowered ? 'lower-if-mechanical' : 'ceiling' },
    allowed: [ROUTE],
    ceiling: OPUS,
    overrides: [],
    stepKind: o.kind,
    ladders: LADDER,
  });
  task.append({
    kind: 'decision',
    actor: 'core',
    unitId: o.unitId,
    stepId,
    data: { decisionId: newId(), ...tierDecisionBody(tier) },
  });
  const sessionId = newId();
  const session: JournalDataV1['session.started'] = {
    sessionId,
    stepId,
    adapter: 'claude',
    cliVersion: '1',
    route: { kind: 'stub', id: 'stub-1' },
    hops: [],
    credentialKind: 'none',
    modelAsked: tier.ok ? tier.model : null,
    modelServed: o.served,
    effort: null,
    hostPid: process.pid,
    hostStart: `start-${process.pid}`,
    cliPid: null,
    cliStart: null,
    cwd: '/w',
    argv: [],
    resumeOf: null,
    cacheAgeMs: null,
  };
  task.append({ kind: 'session.started', actor: 'core', stepId, sessionId, data: session });
  task.append({
    kind: 'turn.usage',
    actor: 'core',
    sessionId,
    data: {
      sessionId,
      messageId: 'm1',
      ...ARMS_TOKENS,
      routeId: 'stub-1',
      model: o.served,
      subagent: false,
      parentSessionId: null,
      remainder: false,
    },
  });
  if (o.findings)
    task.append({
      kind: 'step.claimed',
      actor: 'core',
      stepId,
      sessionId,
      data: {
        stepId,
        sessionId,
        claim: {
          stepId,
          outcome: 'done',
          requirements: [],
          summary: 'review',
          findings: o.findings.map((severity, i) => ({
            file: 'src/a.ts',
            line: i + 1,
            severity,
            text: `finding ${i + 1}`,
          })),
        },
      },
    });
  task.append({
    kind: 'step.ended',
    actor: 'core',
    stepId,
    data: { stepId, outcome: o.outcome, basis: 'core', reason: 'fixture' },
  });
}

function unit(task: LiveTask): string {
  const unitId = newId();
  task.append({
    kind: 'unit.created',
    actor: 'core',
    unitId,
    data: {
      unitId,
      repoKey: 'r1',
      branch: `agentdeck/${unitId.slice(0, 8)}`,
      ownedPaths: ['src/a.ts'],
      ...SOLO_UNIT,
      role: 'mechanical',
    },
  });
  return unitId;
}

/** Журнал двух рук в `<runDir>/task/`; возвращает id задачи. */
export async function writeArmsRun(runDir: string): Promise<string> {
  const taskId = newId();
  const dir = join(runDir, 'task');
  ensureDir(dir);
  const opened = await resume(dir, taskId, deps());
  if (!opened.ok) throw new Error(opened.reason);
  const task = opened.task;
  const a = unit(task);
  step(task, { unitId: a, kind: 'work', round: 0, lowered: true, served: SONNET, outcome: 'done' });
  step(task, {
    unitId: a,
    kind: 'review',
    round: 0,
    lowered: false,
    served: OPUS,
    outcome: 'done',
    findings: ['blocking', 'major', 'minor'],
  });
  const b = unit(task);
  step(task, {
    unitId: b,
    kind: 'work',
    round: 0,
    lowered: false,
    served: OPUS,
    outcome: 'failed',
  });
  step(task, { unitId: b, kind: 'fix', round: 1, lowered: false, served: OPUS, outcome: 'done' });
  step(task, {
    unitId: b,
    kind: 'review',
    round: 0,
    lowered: false,
    served: OPUS,
    outcome: 'done',
    findings: ['major'],
  });
  return taskId;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const runDir = process.argv[2];
  if (!runDir) throw new Error('usage: arms-fixture.ts <runDir>');
  console.log(await writeArmsRun(runDir));
}
