import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StepDoneCall } from '@agentdeck/contracts/core/model-tools';
import type { StepDef } from '@agentdeck/contracts/core/scenario';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deps } from '../../journal/__fixtures__/journal-harness.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { layoutOf } from '../../platform/core-home.ts';
import { estimateTask } from '../estimate/index.ts';
import { applyExtraction } from '../requirements/extraction.ts';
import { presetOf } from '../scenario/index.ts';
import { createTaskRegistry, type TaskRegistry } from '../tasks.ts';
import { estimateBody, gitRepo, testEnv, type TestEnv } from './__fixtures__/split-stand.ts';
import { precheckSplitPoint, runSplitPoint } from './flow.ts';
import { proposalHash } from './precheck.ts';

/**
 * Суд деления всухую (P219) — тот же суд, что у конца шага: на настоящей задаче оценки (репозиторий
 * git, `estimateTask`) предпроверка ДО `step.claimed` и конец шага ПОСЛЕ него (заявление и
 * извлечение в журнале) дают один вердикт и одни причины. Отпечаток предложения (P220) — от
 * содержания, не от порядка ключей.
 */

type Units = NonNullable<StepDoneCall['units']>;

const R1 = '0190f0a0-0000-7000-8000-0000000000a1';
const R2 = '0190f0a0-0000-7000-8000-0000000000a2';

let root: string;
let registry: TaskRegistry;
let env: TestEnv;
let n = 0;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'core-precheck-'));
  const layout = layoutOf(join(root, 'home'));
  registry = createTaskRegistry(layout.tasks, deps());
  env = testEnv(layout.scenarios);
  env.checksOf = async () => ['unit:web', 'unit:api'];
});
afterAll(() => {
  registry.closeAll();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

async function planStep(preset: 'lead' | 'feature', seed = true) {
  n += 1;
  const repo = gitRepo(root, `r${n}`, { 'web/page.ts': 'x', 'api/route.ts': 'y' });
  const body = estimateBody([repo], { scenario: { preset }, launchPolicy: 'confirm' });
  const out = await estimateTask(body, registry, env);
  if (out.status === 422) throw new Error(out.problems.join('; '));
  const task = registry.live(out.reply.taskId)!;
  // Без строк «из запроса» первое заявление само извлекает пункты (extractedBefore пуст).
  (seed ? [R1, R2] : []).forEach((requirementId, i) =>
    task.append({
      kind: 'requirement.extracted',
      actor: 'core',
      data: { requirementId, ordinal: i + 1, text: `r${i + 1}`, source: 'request', stepId: null },
    }),
  );
  const steps = presetOf({ id: preset, version: 1 })!.steps;
  const def = steps.find((s) => s.kind === 'plan') as StepDef;
  const unitId = Object.keys(task.state.units)[0]!;
  const stepId = newId();
  task.append({
    kind: 'step.started',
    actor: 'core',
    unitId,
    stepId,
    data: {
      stepId,
      unitId,
      stepKind: def.kind,
      stepDefId: def.id,
      round: 0,
      scenario: task.state.created!.scenario,
      budgetMs: 600_000,
    },
  });
  task.append({
    kind: 'step.transition',
    actor: 'core',
    stepId,
    data: { stepId, event: 'start', from: 'queued', to: 'running' },
  });
  return { task, step: { stepId, def }, scenario: { id: preset, steps } };
}

/** Предпроверка до заявления, затем конец шага прежним путём — вердикты и причины обоих. */
async function bothWays(
  preset: 'lead' | 'feature',
  over: Partial<StepDoneCall> & { units: Units },
  seed = true,
) {
  const { task, step, scenario } = await planStep(preset, seed);
  const claim: StepDoneCall = {
    stepId: step.stepId,
    outcome: 'done',
    requirements: [],
    summary: 'plan',
    ...over,
  };
  const dry = await precheckSplitPoint(task, step, claim, scenario, env, {});
  const proposedBefore = task.state.splits ? Object.keys(task.state.splits).length : 0;
  const sessionId = newId();
  task.append({
    kind: 'step.claimed',
    actor: `session:${sessionId}`,
    stepId: step.stepId,
    sessionId,
    data: { stepId: step.stepId, sessionId, claim },
  });
  applyExtraction(task, step.stepId, claim);
  const real = await runSplitPoint(task, step, claim, scenario, env, {});
  return { dry, real: real!.outcome.decision, proposedBefore, task };
}

const piece = (name: string, path: string, acRefs: string[], check = 'unit:web') => ({
  name,
  ownedPaths: [path],
  role: 'implement' as const,
  check,
  acRefs,
});

describe('split precheck: the same judge as the end of step (P219)', () => {
  it.each<
    [
      string,
      'lead' | 'feature',
      Partial<StepDoneCall> & { units: Units },
      'accepted' | 'refused',
      (string | RegExp)[],
    ]
  >([
    [
      'shared path and dep cycle (feature)',
      'feature',
      {
        units: [
          { name: 'x', ownedPaths: ['web/**'], deps: ['y'] },
          { name: 'y', ownedPaths: ['web/page.ts'], deps: ['x'] },
        ],
      },
      'refused',
      [/shared|cycle/],
    ],
    [
      'disjoint units (feature)',
      'feature',
      {
        units: [
          { name: 'x', ownedPaths: ['web/**'] },
          { name: 'y', ownedPaths: ['api/**'] },
        ],
      },
      'accepted',
      [],
    ],
    [
      'led plan: unknown check and an uncovered requirement',
      'lead',
      { units: [piece('web', 'web/**', [R1], 'unit:nope'), piece('api', 'api/**', [])] },
      'refused',
      // Куски плана ведущего доходят до суда: без них проверка и ссылки на пункты не видны вовсе.
      ['unit:nope', new RegExp(`uncovered-requirement.*${R2}`)],
    ],
    [
      'led plan: every piece traced, every check in the registry',
      'lead',
      { units: [piece('web', 'web/**', [R1]), piece('api', 'api/**', [R2], 'unit:api')] },
      'accepted',
      [],
    ],
  ])(
    '%s: the dry verdict and reasons equal the end-of-step ones',
    async (_name, preset, over, expected, named) => {
      const { dry, real, proposedBefore } = await bothWays(preset, over);
      expect(proposedBefore).toBe(0);
      expect(dry).not.toBeNull();
      // Таблица держит оба исхода, ожидание стоит в строке, а не выводится из её имени (F-286).
      expect(real.verdict).toBe(expected);
      expect(dry!.verdict).toBe(real.verdict);
      expect(dry!.reasons).toEqual(real.reasons);
      const all = real.reasons.join('; ');
      for (const part of named) {
        if (typeof part === 'string') expect(all).toContain(part);
        else expect(all).toMatch(part);
      }
    },
  );

  it('a requirement the same call adds (added:<n>) counts as the end of step counts it: covered → accepted, uncovered → refused naming added:0', async () => {
    const review = { complete: false, added: [{ text: 'r3: export as csv' }] };
    const covered = await bothWays('lead', {
      requirementsReview: review,
      units: [piece('web', 'web/**', [R1, 'added:0']), piece('api', 'api/**', [R2], 'unit:api')],
    });
    expect(covered.dry!.verdict).toBe('accepted');
    expect(covered.real.verdict).toBe('accepted');
    const uncovered = await bothWays('lead', {
      requirementsReview: review,
      units: [piece('web', 'web/**', [R1]), piece('api', 'api/**', [R2], 'unit:api')],
    });
    expect(uncovered.real.verdict).toBe('refused');
    expect(uncovered.dry!.verdict).toBe('refused');
    expect(uncovered.dry!.reasons.join('; ')).toMatch(/uncovered-requirement.*added:0/);
  });

  it('F-155 a requirement of the same call extracted: the refusal names its text and the way to cite it', async () => {
    const out = await bothWays(
      'lead',
      {
        extracted: [{ text: 'export the report as csv', source: 'request' }],
        units: [piece('web', 'web/**', [R1]), piece('api', 'api/**', [R2], 'unit:api')],
      },
      false,
    );
    expect(out.dry!.verdict).toBe('refused');
    const all = out.dry!.reasons.join('; ');
    expect(all).toMatch(/extracted:0 «export the report as csv»/);
    expect(all).toMatch(/requirementsReview\.added/);
  });

  it('no units, or a step that is not the split point: no dry verdict', async () => {
    const { task, step, scenario } = await planStep('feature');
    const claim: StepDoneCall = {
      stepId: step.stepId,
      outcome: 'done',
      requirements: [],
      summary: 's',
    };
    expect(await precheckSplitPoint(task, step, claim, scenario, env, {})).toBeNull();
    const work = scenario.steps.find((s) => s.kind === 'work')!;
    const withUnits = { ...claim, units: [{ name: 'x', ownedPaths: ['web/**'] }] };
    expect(
      await precheckSplitPoint(task, { ...step, def: work }, withUnits, scenario, env, {}),
    ).toBeNull();
    expect(task.state.task).toBe('estimating');
  });
});

describe('proposal fingerprint (P220)', () => {
  const units: Units = [{ name: 'x', ownedPaths: ['web/**'], deps: ['y'] }];
  it('key order does not matter; any judged field does', () => {
    const base = proposalHash({ units });
    expect(base).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(proposalHash({ units: [{ deps: ['y'], ownedPaths: ['web/**'], name: 'x' }] })).toBe(
      base,
    );
    expect(proposalHash({ units: [{ name: 'x', ownedPaths: ['web/**'] }] })).not.toBe(base);
    expect(proposalHash({ units, requirementsReview: { complete: true, added: [] } })).not.toBe(
      base,
    );
    expect(proposalHash({ units, extracted: [{ text: 'a', source: 'request' }] })).not.toBe(base);
    // F-287: цели ревью заявления — тоже вход суда.
    expect(
      proposalHash({ units, reviewTargets: [{ name: 't', ownedPaths: ['web/**'] }] as never }),
    ).not.toBe(base);
  });
});
