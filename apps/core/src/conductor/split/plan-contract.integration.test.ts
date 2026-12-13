import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { parseStepDone, type StepDoneCall } from '@agentdeck/contracts/core/model-tools';
import type { StepDef } from '@agentdeck/contracts/core/scenario';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { leadHooksWith } from '../../bootstrap/conductor-wiring/lead.ts';
import { splitHooksWith } from '../../bootstrap/conductor-wiring/split.ts';
import type { ConductorWiringDeps } from '../../bootstrap/conductor-wiring/conductor-wiring.types.ts';
import { deps } from '../../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { layoutOf } from '../../platform/core-home.ts';
import { integrationBaseOf } from '../copy/integration-base.ts';
import { estimateTask } from '../estimate/index.ts';
import { isIntegrationUnit } from '../gates/integrated.ts';
import { applyExtraction } from '../requirements/extraction.ts';
import type { ConductorHooks, StepCtx } from '../run/run.types.ts';
import { presetOf } from '../scenario/index.ts';
import { createTaskRegistry, type TaskRegistry } from '../tasks.ts';
import { estimateBody, gitRepo, testEnv, type TestEnv } from './__fixtures__/split-stand.ts';

/**
 * Договор плана ведущего (этап 11, W2-9) на настоящем пути: задача создана оценкой на настоящем
 * репозитории, план сдаётся крючком конца шага (`splitHooksWith`, как его зовёт исполнитель),
 * реестр проверок — порт `checksOf` среды деления. Каждый пробел плана назван в ОДНОМ отказе.
 */

const R1 = '0190f0a0-0000-7000-8000-000000000001';
const R2 = '0190f0a0-0000-7000-8000-000000000002';

let root: string;
let registry: TaskRegistry;
let env: TestEnv;
let hooks: ConductorHooks;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'core-plan-contract-'));
  const layout = layoutOf(join(root, 'home'));
  registry = createTaskRegistry(layout.tasks, deps());
  env = testEnv(layout.scenarios);
  // Реестр профиля репозитория: две узкие проверки.
  env.checksOf = async () => ['unit:web', 'unit:api'];
  hooks = splitHooksWith(
    { registry, layout, note: () => undefined } as unknown as ConductorWiringDeps,
    env,
  );
});
afterAll(() => {
  registry.closeAll();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const of = <K extends JournalLine['kind']>(task: LiveTask, kind: K): JournalLine<K>[] =>
  readJournalLines(task.dir, task.taskId).lines.filter((l): l is JournalLine<K> => l.kind === kind);

function planDef(preset: string): StepDef {
  const def = presetOf({ id: preset, version: 1 })?.steps.find((s) => s.kind === 'plan');
  if (!def) throw new Error(`${preset} has no plan step`);
  return def;
}

function ctx(task: LiveTask, def: StepDef): StepCtx {
  const unit = Object.keys(task.state.units)[0] ?? '';
  return {
    taskId: task.taskId,
    unitId: unit,
    repoKey: task.state.units[unit]?.repoKey ?? '',
    copyDir: null,
    stepId: newId(),
    def,
    round: 0,
    sessionId: null,
  };
}

async function estimated(name: string, preset: 'lead' | 'feature'): Promise<LiveTask> {
  const repo = gitRepo(root, name, { 'web/page.ts': 'x', 'api/route.ts': 'y' });
  // `auto` — принятое деление запускается сразу: единицы и их роли видны строками `unit.created`.
  const body = estimateBody([repo], { scenario: { preset }, launchPolicy: 'auto' });
  const out = await estimateTask(body, registry, env);
  if (out.status === 422) throw new Error(out.problems.join('; '));
  const task = registry.live(out.reply.taskId);
  if (!task || task.state.task !== 'estimating') throw new Error('not estimating');
  // Требования — строками `requirement.extracted`, как их пишет извлечение (G3).
  [R1, R2].forEach((requirementId, i) =>
    task.append({
      kind: 'requirement.extracted',
      actor: 'core',
      data: {
        requirementId,
        ordinal: i + 1,
        text: `r${i + 1}`,
        source: 'request',
        stepId: null,
      },
    }),
  );
  return task;
}

/** Заявление шага в журнале, как его пишет `step_done` до крючка конца шага. */
function inJournal(task: LiveTask, s: StepCtx, claim: StepDoneCall): void {
  const { stepId, unitId, def } = s;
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
  const sessionId = newId();
  task.append({
    kind: 'step.claimed',
    actor: `session:${sessionId}`,
    stepId,
    sessionId,
    data: { stepId, sessionId, claim },
  });
}

/** Часть `plan-handoff` брифа шага вида `kind` единицы деления `name` (крючки ведущего). */
async function workBrief(task: LiveTask, name: string, kind = 'work'): Promise<string> {
  const lead = leadHooksWith({ registry } as unknown as ConductorWiringDeps, () => env);
  const def = presetOf({ id: 'lead', version: 1 })!.steps.find((s) => s.kind === kind)!;
  const unitId = Object.entries(task.state.units).find(
    ([, u]) => u.name === name && u.splitId !== null,
  )![0];
  const got = await lead.preStep?.({ ...ctx(task, def), unitId });
  return got?.sections.find((p) => p.id === 'plan-handoff')?.text ?? '';
}

const claimOf = (stepId: string, units: NonNullable<StepDoneCall['units']>): StepDoneCall => ({
  stepId,
  outcome: 'done',
  requirements: [],
  units,
  summary: 'plan',
});

/** План с тремя пробелами: проверка вне реестра, R2 не покрыт, вход не от зависимости. */
const GAPPED: NonNullable<StepDoneCall['units']> = [
  { name: 'api', ownedPaths: ['api/**'], check: 'unit:nope', role: 'implement', acRefs: [R1] },
  {
    name: 'web',
    ownedPaths: ['web/**'],
    check: 'unit:web',
    role: 'implement',
    inputs: [{ from: 'api', iface: 'ReportApi' }],
  },
];

/** Тот же план, все три пробела закрыты; механика без полной спецификации понижена. */
const FIXED: NonNullable<StepDoneCall['units']> = [
  { name: 'api', ownedPaths: ['api/**'], check: 'unit:api', role: 'implement', acRefs: [R1] },
  {
    name: 'web',
    ownedPaths: ['web/**'],
    deps: ['api'],
    check: 'unit:web',
    role: 'mechanical',
    acRefs: [R2],
    inputs: [{ from: 'api', iface: 'ReportApi' }],
  },
];

/**
 * Каждый случай создаёт настоящие репозитории и гонит оценку на них: это десятки процессов git, а
 * Windows берёт плату за каждый. Замер 13.12: один случай 1,4–2,8 с в одиночку, 7–13 с при шести
 * параллельных прогонах ядра, самый тяжёлый (два репозитория) — до 19,1 с и дважды красный на
 * общем 20 с при нагрузке мутационных прогонов. Зависание ловит запас в 60 с, как у остальных
 * тестов на настоящем git (`REAL_PUBLISH_TIMEOUT_MS`), а не повтор.
 */
const REAL_GIT_TIMEOUT_MS = 60_000;

describe('lead plan contract through the split hook', { timeout: REAL_GIT_TIMEOUT_MS }, () => {
  it('3 gaps → one refusal naming all 3; the fixed plan → accepted, roles on unit.created', async () => {
    const task = await estimated('lead-gapped', 'lead');
    const plan = ctx(task, planDef('lead'));
    const bad = await hooks.postStep?.(plan, claimOf(plan.stepId, GAPPED));
    expect(bad?.verdict).toMatchObject({ ok: false, stop: 'step', code: 'split-refused' });
    const reason = bad?.verdict.ok === false ? bad.verdict.reason : '';
    expect(reason).toMatch(/unknown-check/);
    expect(reason).toMatch(/uncovered-requirement/);
    expect(reason).toMatch(/input-not-dep/);
    expect(of(task, 'split.decided').map((l) => l.data.outcome)).toEqual(['refused']);
    expect(task.state.task).toBe('estimating');

    const good = await hooks.postStep?.(plan, claimOf(plan.stepId, FIXED));
    expect(good?.verdict).toEqual({ ok: true });
    expect(of(task, 'split.decided').map((l) => l.data.outcome)).toEqual(['refused', 'accepted']);
    const decision = of(task, 'decision')
      .filter((l) => (l.data as { class?: string }).class === 'split-check')
      .at(-1)?.data.output as { roles?: Record<string, string>; demoted?: unknown[] };
    // `mechanical` без спецификации — `implement` с названной причиной, не отказ.
    expect(decision.roles).toEqual({ api: 'implement', web: 'implement' });
    expect(decision.demoted).toHaveLength(1);
    const units = of(task, 'unit.created').filter((l) => l.data.splitId !== null);
    expect(units.map((l) => [l.data.name, l.data.role])).toEqual([
      ['api', 'implement'],
      ['web', 'implement'],
    ]);
  });

  it('a requirement the plan adds in its own call is covered by added:<index> → accepted; an index past the added list leaves it uncovered', async () => {
    // Настоящий прогон этапа 13 (ts-s-01): план добавил два требования сверкой, id им ядро выдаёт
    // после вызова — сослаться по uuid в том же вызове нельзя, и круг кончался отказом деления.
    const task = await estimated('lead-added', 'lead');
    const plan = ctx(task, planDef('lead'));
    const call: StepDoneCall = {
      ...claimOf(plan.stepId, [
        { name: 'api', ownedPaths: ['api/**'], check: 'unit:api', acRefs: [R1, 'added:0'] },
        { name: 'web', ownedPaths: ['web/**'], check: 'unit:web', acRefs: [R2, 'added:1'] },
      ]),
      requirementsReview: {
        complete: true,
        added: [{ text: 'r3 by plan' }, { text: 'r4 by plan' }],
      },
    };
    expect(parseStepDone(call, 'plan')).toMatchObject({ ok: true });
    expect(
      parseStepDone({ ...call, units: [{ ...call.units![0], acRefs: ['added:x'] }] }, 'plan'),
    ).toMatchObject({ ok: false });
    const minted = applyExtraction(task, plan.stepId, call).filter((r) => r.source === 'review');
    expect(minted).toHaveLength(2);
    inJournal(task, plan, call);
    const done = await hooks.postStep?.(plan, call);
    expect(done?.verdict).toEqual({ ok: true });
    expect(of(task, 'split.decided').map((l) => l.data.outcome)).toEqual(['accepted']);
    // D7: исполнитель видит требование, добавленное сверкой, по тексту (id ему не назван).
    expect(await workBrief(task, 'web')).toContain('- closes requirements: R2, new "r4 by plan"');

    const other = await estimated('lead-added-past', 'lead');
    const step = ctx(other, planDef('lead'));
    const past: StepDoneCall = {
      ...claimOf(step.stepId, [
        { name: 'api', ownedPaths: ['api/**'], check: 'unit:api', acRefs: [R1, R2, 'added:1'] },
      ]),
      requirementsReview: { complete: true, added: [{ text: 'r3 by plan' }] },
    };
    const [r3] = applyExtraction(other, step.stepId, past).filter((r) => r.source === 'review');
    const bad = await hooks.postStep?.(step, past);
    const reason = bad?.verdict.ok === false ? bad.verdict.reason : '';
    expect(reason).toContain(`uncovered-requirement: no piece covers open requirement ${r3?.id}`);
  });

  it('D7 the plan handoff and the piece of each split unit reach the brief of its work step', async () => {
    const task = await estimated('lead-handoff', 'lead');
    const plan = ctx(task, planDef('lead'));
    const handoff =
      'Goal: report page. Done when: unit:web and unit:api green. Out of scope: export.';
    const call: StepDoneCall = { ...claimOf(plan.stepId, FIXED), handoff };
    inJournal(task, plan, call);
    expect((await hooks.postStep?.(plan, call))?.verdict).toEqual({ ok: true });
    const web = await workBrief(task, 'web');
    expect(web).toContain(`Plan handoff (plan step ${plan.stepId}):\n${handoff}`);
    expect(web).toContain('Your unit in that plan: web (mechanical)');
    expect(web).toContain('- check: unit:web');
    // Требование — как его называет секция требований (`R<n>`), не голый id.
    expect(web).toContain('- closes requirements: R2');
    expect(web).toContain('- takes: ReportApi from api');
    const api = await workBrief(task, 'api');
    expect(api).toContain('Your unit in that plan: api (implement)');
    expect(api).toContain('- closes requirements: R1');
    expect(api).not.toContain('ReportApi');
    // Ревью единицы читает своё: передачи плана в его брифе нет.
    expect(await workBrief(task, 'web', 'review')).toBe('');
  });

  it('a chain of integrate pieces (ts-s-01f) → units role implement, no core merge unit; the first copy keeps its own base', async () => {
    // Настоящий прогон этапа 13: дочерняя задача интеграции разложила работу на цепочку кусков
    // `integrate`; роль дошла до единиц, основа копии первой искалась как слияние голов её
    // предшественников («no open unit»), и задача упала, не начав ни одного куска.
    const task = await estimated('lead-integrate-chain', 'lead');
    const plan = ctx(task, planDef('lead'));
    const call = claimOf(plan.stepId, [
      {
        name: 'typecheck',
        ownedPaths: ['api/**'],
        check: 'unit:api',
        role: 'integrate',
        acRefs: [R1],
      },
      {
        name: 'lint',
        ownedPaths: ['web/**'],
        deps: ['typecheck'],
        check: 'unit:web',
        role: 'integrate',
        acRefs: [R2],
      },
      {
        name: 'test',
        ownedPaths: ['README.md'],
        deps: ['lint'],
        check: 'unit:api',
        role: 'integrate',
      },
    ]);
    inJournal(task, plan, call);
    expect((await hooks.postStep?.(plan, call))?.verdict).toEqual({ ok: true });
    const decision = of(task, 'decision')
      .filter((l) => (l.data as { class?: string }).class === 'split-check')
      .at(-1)?.data as { output: { roles?: Record<string, string> }; reasons: string[] };
    expect(decision.output.roles).toEqual({
      typecheck: 'implement',
      lint: 'implement',
      test: 'implement',
    });
    expect(
      decision.reasons.filter((r) => /integrate is the core's own merge unit/.test(r)),
    ).toHaveLength(3);
    const units = of(task, 'unit.created').filter((l) => l.data.splitId !== null);
    expect(units.map((l) => [l.data.name, l.data.role])).toEqual([
      ['typecheck', 'implement'],
      ['lint', 'implement'],
      ['test', 'implement'],
    ]);
    expect(Object.values(task.state.units).some((u) => isIntegrationUnit(u))).toBe(false);
    // Основа копии первого куска — как у любой единицы (`undefined`), не слияние голов `after`.
    const first = units[0]!.data.unitId;
    const repo = task.state.created!.repos[0]!.path;
    expect(await integrationBaseOf(task, first, repo)).toBeUndefined();
  });

  it('a task that is not led: the same 3-gap plan is judged by P39 alone and accepted', async () => {
    const task = await estimated('feature-gapped', 'feature');
    const plan = ctx(task, planDef('feature'));
    const done = await hooks.postStep?.(plan, claimOf(plan.stepId, GAPPED));
    expect(done?.verdict).toEqual({ ok: true });
    expect(of(task, 'split.decided').map((l) => l.data.outcome)).toEqual(['accepted']);
  });
});
