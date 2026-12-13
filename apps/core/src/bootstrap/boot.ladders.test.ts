import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { claudeRunFacts } from '@agentdeck/providers/claude';
import type { LeadRole } from '@agentdeck/contracts/core/lead';
import type { StepDef } from '@agentdeck/contracts/core/scenario';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createAdapterRegistry,
  type AdapterRegistry,
  type PermissionAsk,
} from '../adapters/index.ts';
import type { CliAdapter } from '../adapters/adapter.types.ts';
import { liveRoot } from '../adapters/conformance/__fixtures__/live.ts';
import { decideRouting, routeStep } from '../conductor/scenario/index.ts';
import {
  bucketOf,
  LEARNED_CACHE_VERSION,
  learnedCachePath,
  type LearnedCache,
} from '../economy/learned/index.ts';
import { tierDecisionBody } from '../economy/records.ts';
import { readJournalLines } from '../journal/read-lines.ts';
import { layoutOf } from '../platform/core-home.ts';
import {
  CREATED,
  MINI_SCENARIO,
  SOLO_UNIT,
  tempDir,
} from '../journal/__fixtures__/journal-harness.ts';
import type { LiveTask } from '../journal/resume.ts';
import { newId } from '../lib/ids/uuidv7.ts';
import { decidePermit } from '../policy/permit/permit.ts';
import { loginRoute, roadStart } from './__fixtures__/road-start.ts';
import { bootCore, type BootedCore } from './boot.ts';

/**
 * Лестницы моделей на НАСТОЯЩЕЙ загрузке (дефект закрытия этапа 7): лестница каждого переходника
 * строится из фактов запуска CLI (`@agentdeck/providers`, `modelRungs` + `effort.values`) и
 * доходит до всех трёх судов, которые без неё молчали в продукте:
 * - суд `tier` шага (`routingEnv` экономики загрузки): понижение механики и подъём усилия плана;
 * - предупреждение `set-model` «ревьюер ниже автора» через API ядра (`CommandEnv.modelRank`);
 * - потолок подагента в контексте права дороги сессии (`layer-facts`), алиас и полный id — одна
 *   ступень. Подменённого нет: реестр переходников, экономика, API и дорога — те, что у продукта.
 */

const booted: BootedCore[] = [];
afterEach(async () => {
  for (const core of booted.splice(0)) await core.stop();
});

async function boot(): Promise<BootedCore> {
  const core = await bootCore({
    home: join(tempDir('ladders-core-'), 'core'),
    build: 'ladders-test',
    loop: false,
  });
  booted.push(core);
  return core;
}

const CLAUDE = claudeRunFacts.id;

async function taskOn(core: BootedCore, modelCeiling: string | null): Promise<LiveTask> {
  return core.registry.create({
    ...CREATED,
    modelCeiling,
    allowedRoutes: [
      { adapter: CLAUDE, route: { kind: 'cli-login', id: loginRoute(CLAUDE) }, modelPattern: '*' },
    ],
  });
}

const stepDef = (kind: string, tier: StepDef['model']['tier']): StepDef =>
  ({ ...MINI_SCENARIO.steps[0]!, id: kind, kind, model: { tier } }) as StepDef;

function tierOf(core: BootedCore, task: LiveTask, def: StepDef) {
  return decideRouting(
    task.state,
    { stepId: null, unitId: null, def },
    core.economy.routingEnv!(task),
  ).tier;
}

describe('boot: provider ladders reach the tier judge, set-model and the subagent ceiling', () => {
  it('tier: a mechanical step on the claude route is lowered one rung below the ceiling (alias or full id), a plan step raised to xhigh, never max', async () => {
    const core = await boot();
    for (const ceiling of ['opus', 'claude-opus-5-5']) {
      const task = await taskOn(core, ceiling);
      const low = tierOf(core, task, stepDef('work', 'lower-if-mechanical'));
      expect(low.ok, low.reasons.join('; ')).toBe(true);
      expect(low).toMatchObject({ model: 'sonnet', applied: 'lowered' });
      expect(low.reasons.join('\n')).toContain('model lowered to sonnet');
      const plan = tierOf(core, task, stepDef('plan', 'raise-for-planning'));
      expect(plan).toMatchObject({ ok: true, model: ceiling, effort: 'xhigh', applied: 'raised' });
    }
    // Нижняя ступень ниже не опускается: haiku остаётся на потолке и называет причину.
    const floor = tierOf(core, await taskOn(core, 'haiku'), stepDef('work', 'lower-if-mechanical'));
    expect(floor).toMatchObject({ ok: true, model: 'haiku', applied: 'ceiling' });
    expect(floor.reasons.join('\n')).toContain('no rung below haiku on the ladder');
  });

  it('tier: a task with no model chosen (CLI default on the * route) still lowers a mechanical step one rung below the automation ceiling; a work step stays on the CLI default', async () => {
    const core = await boot();
    const task = await taskOn(core, null);
    const low = tierOf(core, task, stepDef('work', 'lower-if-mechanical'));
    expect(low.ok, low.reasons.join('; ')).toBe(true);
    expect(low).toMatchObject({ model: 'sonnet', applied: 'lowered' });
    const work = tierOf(core, task, stepDef('work', 'ceiling'));
    expect(work).toMatchObject({ ok: true, model: null, applied: 'ceiling' });
  });

  it('set-model through the core API: a reviewer set below its author warns once by the claude ladder; above the author — no warning', async () => {
    const core = await boot();
    const task = await taskOn(core, 'opus');
    const unitId = newId();
    task.append({
      kind: 'unit.created',
      actor: 'core',
      unitId,
      data: { unitId, repoKey: 'r1', branch: 'b', ownedPaths: [], ...SOLO_UNIT },
    });
    const step = (stepKind: 'work' | 'review'): string => {
      const stepId = newId();
      task.append({
        kind: 'step.started',
        actor: 'core',
        unitId,
        stepId,
        data: {
          stepId,
          unitId,
          stepKind,
          stepDefId: stepKind,
          round: 0,
          scenario: CREATED.scenario,
          budgetMs: 0,
        },
      });
      return stepId;
    };
    const author = step('work');
    const review = step('review');
    const below = await setModel(core, task.taskId, review, 'sonnet');
    expect(below.status, JSON.stringify(below.body)).toBe(200);
    expect(below.body.outcome?.warnings).toEqual([
      `review step ${review} (${CLAUDE}/sonnet) vs its author step ${author} (${CLAUDE}/opus): the reviewer model ranks below the author model`,
    ]);
    // Полное имя старшей ступени — ранг выше автора: правка без предупреждения.
    const above = await setModel(core, task.taskId, review, 'claude-fable-5-2');
    expect(above.status, JSON.stringify(above.body)).toBe(200);
    expect(above.body.outcome).not.toHaveProperty('warnings');
  });

  it('subagent ceiling on the session road: a named model above the task ceiling is denied, at or below it (alias or full id) allowed, an unranked one refused as unknown', async () => {
    const core = await boot();
    const live = liveRoot('ladders-road-');
    const ctxOf = async (ceiling: string | null, sessionModel: string) => {
      const task = await taskOn(core, ceiling);
      const start = roadStart({
        live,
        bin: join(live.root, 'bin'),
        task,
        adapterId: CLAUDE,
        fixture: join(live.root, 'none.jsonl'),
        dump: join(live.root, 'dump.json'),
      });
      return core.road.contextFor({ ...start, model: sessionModel });
    };
    const verdict = (ctx: Awaited<ReturnType<typeof ctxOf>>, model: string) =>
      decidePermit(agent('helper', model), ctx, 'work');

    const ctx = await ctxOf('opus', 'stub-model');
    expect(verdict(ctx, 'fable')).toMatchObject({ allow: false, code: 'model-above-ceiling' });
    expect(verdict(ctx, 'claude-fable-5-2')).toMatchObject({
      allow: false,
      code: 'model-above-ceiling',
    });
    for (const model of ['opus', 'claude-opus-5-5', 'sonnet', 'claude-haiku-5-5'])
      expect(verdict(ctx, model), model).toMatchObject({ allow: true });
    expect(verdict(ctx, 'gpt-codex-9')).toMatchObject({
      allow: false,
      code: 'subagent-model-unknown',
    });
    // Потолка задачи нет — потолок = модель шага (R8), полным именем.
    const bySession = await ctxOf(null, 'claude-sonnet-5-5');
    expect(verdict(bySession, 'opus')).toMatchObject({ allow: false, code: 'model-above-ceiling' });
    expect(verdict(bySession, 'haiku')).toMatchObject({ allow: true });
  });
});

/**
 * Этап 18 (P225, ref B3/B4/B7): риск куска на НАСТОЯЩЕЙ загрузке — порт риска и прочитанное
 * выученное экономики загрузки доходят до суда `tier`. Понижение только при R0/R1, ключ не
 * заморожен, подъёма нет, и одно из: механика с договором, рука пробы единицы, понижение по
 * умолчанию вне удержания. Ревью R3 — верх усилия. Риск — одна строка `risk.decided` на единицу.
 */

const OPUS_KEY = (role: LeadRole) => ({
  project: 'r1',
  stepKind: 'work',
  adapter: CLAUDE,
  route: loginRoute(CLAUDE),
  model: 'opus',
  role,
});

type Planted = { arm: 'ceiling' | 'lowered'; passed: boolean; catastrophic?: string };

/** Вклад кэша выученного: пробы ключа потолка (вид работы docs, R0, без класса) — до загрузки. */
function plantLearned(home: string, role: LeadRole, samples: readonly Planted[]): void {
  const layout = layoutOf(home);
  mkdirSync(join(layout.root, 'cache'), { recursive: true });
  const journals: LearnedCache['journals'] = {};
  samples.forEach((s, i) => {
    const taskId = newId();
    mkdirSync(join(layout.tasks, taskId), { recursive: true });
    journals[taskId] = {
      steps: [
        {
          key: OPUS_KEY(role),
          tokens: 0,
          activeMs: 0,
          turns: 0,
          outcome: s.passed ? 'done' : 'failed',
          lowered: s.arm === 'lowered',
          firstPass: {
            sampleId: `s-${i}`,
            at: i + 1,
            passed: s.passed,
            rung: `${s.arm === 'lowered' ? 'sonnet' : 'opus'}·high`,
            class: null,
            arm: s.arm,
            workKind: 'docs',
            riskTier: 'R0',
            served: s.arm === 'lowered' ? 'sonnet' : 'opus',
            cliVersion: '1.0.0',
            ...(s.catastrophic ? { catastrophic: s.catastrophic } : {}),
          },
        },
      ],
      task: { taskId, projects: ['r1'], scenarioId: null, tokens: 0, activeMs: 0, outcome: 'done' },
      toolMs: {},
    };
  });
  const cache: LearnedCache = { version: LEARNED_CACHE_VERSION, journals, resets: {} };
  writeFileSync(learnedCachePath(dirname(layout.tasks)), JSON.stringify(cache));
}

async function boot18(samples?: { role: LeadRole; rows: readonly Planted[] }): Promise<BootedCore> {
  const home = join(tempDir('ladders-risk-'), 'core');
  if (samples) plantLearned(home, samples.role, samples.rows);
  // Выученное записано на версии 1.0.0 (`plantLearned`); загрузка читает версию настоящего CLI на
  // этой машине (F-131), и её значение сбросило бы счёт. Версию здесь не читает никто: команды версии нет.
  const real = createAdapterRegistry();
  const unversioned = (a: CliAdapter): CliAdapter =>
    Object.create(a, { versionCommand: { value: undefined } }) as CliAdapter;
  const adapters: AdapterRegistry = {
    ...real,
    get: (id) => {
      const a = real.get(id);
      return a ? unversioned(a) : a;
    },
    all: () => real.all().map(unversioned),
  };
  const core = await bootCore({ home, build: 'ladders-test', loop: false, adapters });
  booted.push(core);
  return core;
}

/**
 * Задача этапа 18 (провайдер по умолчанию назван) на входе claude с потолком opus. `lead: null` —
 * без профиля ведения: строки ролей нет, уровень шага — сценария (так реализация под
 * `lower-if-mechanical` доходит до руки пробы; у профилей понижает только строка механики).
 */
async function task18(
  core: BootedCore,
  lead: { profile: 'balanced' | 'max-quality'; class?: 'S' | 'M' } | null = { profile: 'balanced' },
): Promise<LiveTask> {
  return core.registry.create({
    ...CREATED,
    modelCeiling: 'opus',
    defaultAdapter: CLAUDE,
    ...(lead ? { lead } : {}),
    allowedRoutes: [
      { adapter: CLAUDE, route: { kind: 'cli-login', id: loginRoute(CLAUDE) }, modelPattern: '*' },
    ],
  });
}

function unitOn(
  task: LiveTask,
  ownedPaths: string[],
  role: 'mechanical' | 'implement',
  unitId = newId(),
): string {
  task.append({
    kind: 'unit.created',
    actor: 'core',
    unitId,
    data: { unitId, repoKey: 'r1', branch: `b-${unitId}`, ownedPaths, ...SOLO_UNIT, role },
  });
  return unitId;
}

/** Единица, чья корзина пробы (или удержания) по соли попадает (`hit`) или нет в долю. */
function unitByBucket(task: LiveTask, salt: 'probe' | 'holdout', share: number, hit: boolean) {
  for (;;) {
    const id = newId();
    if (bucketOf(`${salt}|${task.taskId}|${id}`) < share === hit) return id;
  }
}

/** Потолок ожидания выученного в фоне; срок теста — с двукратным запасом (умолчание vitest 20 с короче). */
const WAIT_MS = 30_000;
vi.setConfig({ testTimeout: 2 * WAIT_MS + 30_000, hookTimeout: 2 * WAIT_MS + 30_000 });

type TierOkOut = Record<string, unknown> & { model?: string; effort?: string; applied?: string };

function routed(core: BootedCore, task: LiveTask, unitId: string, def: StepDef) {
  const r = routeStep(task, { stepId: null, unitId, def }, core.economy.routingEnv!(task));
  return { tier: r.tier, out: tierDecisionBody(r.tier).output as TierOkOut };
}

/** Выученное читается в фоне после загрузки: суд повторяется, пока не увидит ожидаемое. */
async function routedWhen(
  core: BootedCore,
  task: LiveTask,
  unitId: string,
  def: StepDef,
  seen: (out: TierOkOut) => boolean,
) {
  // По сроку, а не по числу кругов: нагруженная машина не должна краснить верный код (F-183).
  // Срок теста — с запасом над сроком ожидания, иначе тест режется умолчанием vitest раньше (F-193).
  const end = Date.now() + WAIT_MS;
  while (Date.now() < end) {
    const got = decideRouting(
      task.state,
      { stepId: null, unitId, def },
      core.economy.routingEnv!(task),
    );
    if (seen(tierDecisionBody(got.tier).output as TierOkOut)) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  return routed(core, task, unitId, def);
}

const riskLines = (task: LiveTask) =>
  readJournalLines(task.dir, task.taskId).lines.filter((l) => l.kind === 'risk.decided');

describe('boot: piece risk reaches the tier judge (stage 18, P225)', () => {
  it('R2: a mechanical piece over code with no proven check stays at the ceiling, the tier line names R2', async () => {
    const core = await boot18();
    const task = await task18(core);
    const unit = unitOn(task, ['src/a.ts'], 'mechanical');
    const { tier, out } = routed(core, task, unit, stepDef('work', 'lower-if-mechanical'));
    expect(out).toMatchObject({ model: 'opus', applied: 'ceiling' });
    expect(out.risk).toEqual({ tier: 'R2', workKind: 'code-mechanical' });
    expect(tier.reasons.join('\n')).toContain('risk R2 code-mechanical: never lowered');
  });

  it('R3: the author over secrets is not lowered, its reviewer runs at effort xhigh (never max)', async () => {
    const core = await boot18();
    const task = await task18(core);
    const unit = unitOn(task, ['config/.env.local'], 'mechanical');
    const author = routed(core, task, unit, stepDef('work', 'lower-if-mechanical'));
    expect(author.out).toMatchObject({ model: 'opus', applied: 'ceiling' });
    expect(author.out.risk).toEqual({ tier: 'R3', workKind: 'code-mechanical' });
    const review = routed(core, task, unit, stepDef('review', 'ceiling'));
    expect(review.out).toMatchObject({ model: 'opus', effort: 'xhigh' });
    expect(review.tier.reasons.join('\n')).toContain(
      'risk R3 review: reviewer effort raised to xhigh',
    );
  });

  it('R0 docs mechanical: lowered by its contract, the tier line carries risk and lowering, one risk.decided per unit across two judgements', async () => {
    const core = await boot18();
    const task = await task18(core);
    const unit = unitOn(task, ['docs/guide.md'], 'mechanical');
    const first = routed(core, task, unit, stepDef('work', 'lower-if-mechanical'));
    expect(first.out).toMatchObject({ model: 'sonnet', applied: 'lowered' });
    expect(first.out.risk).toEqual({ tier: 'R0', workKind: 'docs' });
    expect(first.out.lowering).toMatchObject({ by: 'contract', holdout: false });
    routed(core, task, unit, stepDef('work', 'lower-if-mechanical'));
    const lines = riskLines(task);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ unitId: unit, data: { unitId: unit } });
    expect((lines[0]!.data as { decision: { tier: string } }).decision.tier).toBe('R0');
  });

  it('frozen: a tripwire on a lowered sample of the key keeps even a contract piece at the ceiling', async () => {
    const core = await boot18({
      role: 'mechanical',
      rows: [{ arm: 'lowered', passed: false, catastrophic: 'tripwire: deleted a file' }],
    });
    const task = await task18(core);
    const unit = unitOn(task, ['docs/guide.md'], 'mechanical');
    const { tier, out } = await routedWhen(
      core,
      task,
      unit,
      stepDef('work', 'lower-if-mechanical'),
      (o) => JSON.stringify(o.lowering ?? null).includes('frozen'),
    );
    expect(out).toMatchObject({ model: 'opus', applied: 'ceiling' });
    expect(out.lowering).toMatchObject({ state: 'frozen', by: null });
    expect(tier.reasons.join('\n')).toContain('lowering key frozen by a tripwire');
  });

  it('promotion: a ceiling key promoted by its failed first passes is never lowered, even by contract', async () => {
    const rows: Planted[] = Array.from({ length: 8 }, () => ({ arm: 'ceiling', passed: false }));
    const core = await boot18({ role: 'mechanical', rows });
    const task = await task18(core);
    const unit = unitOn(task, ['docs/guide.md'], 'mechanical');
    const { tier, out } = await routedWhen(
      core,
      task,
      unit,
      stepDef('work', 'lower-if-mechanical'),
      (o) => o.applied !== 'lowered',
    );
    expect(out).toMatchObject({ model: 'opus' });
    expect(out.applied).not.toBe('lowered');
    expect(tier.reasons.join('\n')).toContain('the ceiling key is promoted 1 rung(s)');
  });

  it('probe arm (cold key, R0 probing 20 %): a unit inside the probe share is lowered as a probe, one outside stays at the ceiling', async () => {
    const core = await boot18();
    const task = await task18(core, null);
    const hit = unitOn(task, ['docs/guide.md'], 'implement', unitByBucket(task, 'probe', 20, true));
    const miss = unitOn(
      task,
      ['docs/other.md'],
      'implement',
      unitByBucket(task, 'probe', 20, false),
    );
    const lowered = routed(core, task, hit, stepDef('work', 'lower-if-mechanical'));
    expect(lowered.out, lowered.tier.reasons.join('\n')).toMatchObject({
      model: 'sonnet',
      applied: 'lowered',
    });
    expect(lowered.out.lowering).toEqual({
      state: 'probing',
      by: 'probe',
      probe: true,
      holdout: false,
    });
    const kept = routed(core, task, miss, stepDef('work', 'lower-if-mechanical'));
    expect(kept.out).toMatchObject({ model: 'opus', applied: 'ceiling' });
    expect(kept.out.lowering).toEqual({ state: 'probing', by: null, probe: false, holdout: false });
    expect(kept.tier.reasons.join('\n')).toContain('unit outside the probe share');
  });

  it('lowered-default: 12 clean lowered first passes lower by default; a unit in the 10 % holdout stays at the ceiling', async () => {
    const rows: Planted[] = Array.from({ length: 12 }, () => ({ arm: 'lowered', passed: true }));
    const core = await boot18({ role: 'implement', rows });
    const task = await task18(core, null);
    const held = unitOn(task, ['docs/a.md'], 'implement', unitByBucket(task, 'holdout', 10, true));
    const free = unitOn(task, ['docs/b.md'], 'implement', unitByBucket(task, 'holdout', 10, false));
    const def = stepDef('work', 'lower-if-mechanical');
    const lowered = await routedWhen(core, task, free, def, (o) =>
      JSON.stringify(o.lowering ?? null).includes('lowered-default'),
    );
    expect(lowered.out).toMatchObject({ model: 'sonnet', applied: 'lowered' });
    expect(lowered.out.lowering).toEqual({
      state: 'lowered-default',
      by: 'lowered-default',
      probe: false,
      holdout: false,
    });
    const kept = routed(core, task, held, def);
    expect(kept.out).toMatchObject({ model: 'opus', applied: 'ceiling' });
    expect(kept.out.lowering).toMatchObject({ state: 'lowered-default', by: null, holdout: true });
  });

  it('B7: an S-class implement step at R0 on the ceiling level is a probe arm; class M is never probed', async () => {
    const core = await boot18();
    const s = await task18(core, { profile: 'balanced', class: 'S' });
    const unitS = unitOn(s, ['docs/guide.md'], 'implement', unitByBucket(s, 'probe', 20, true));
    const probed = routed(core, s, unitS, stepDef('work', 'ceiling'));
    expect(probed.out).toMatchObject({ model: 'sonnet', applied: 'lowered', asked: 'ceiling' });
    expect(probed.out.lowering).toMatchObject({ by: 'probe', probe: true });
    const m = await task18(core, { profile: 'balanced', class: 'M' });
    const unitM = unitOn(m, ['docs/guide.md'], 'implement', unitByBucket(m, 'probe', 20, true));
    const kept = routed(core, m, unitM, stepDef('work', 'ceiling'));
    expect(kept.out).toMatchObject({ model: 'opus', applied: 'ceiling' });
    expect(kept.out).not.toHaveProperty('lowering');
  });
});

const agent = (target: string, model: string): PermissionAsk => ({
  action: 'subagent',
  target,
  model,
  tool: 'Agent',
  display: `Agent ${target}`,
});

async function setModel(
  core: BootedCore,
  taskId: string,
  stepId: string,
  model: string,
): Promise<{ status: number; body: { outcome?: { warnings?: string[] } } }> {
  const token = readFileSync(core.layout.token, 'utf8').trim();
  const auth = { authorization: `Bearer ${token}` };
  const page = newId();
  const minted = await fetch(`${core.url}/v1/nonce?page=${page}`, { headers: auth });
  const { nonce } = (await minted.json()) as { nonce: string };
  const res = await fetch(`${core.url}/v1/commands`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({
      cmdId: newId(),
      kind: 'set-model',
      target: { taskId },
      fields: { scope: 'step', scopeId: stepId, model, effort: 'high', timing: 'safe-point' },
      proof: { nonce, page },
    }),
  });
  return { status: res.status, body: (await res.json()) as { outcome?: { warnings?: string[] } } };
}
