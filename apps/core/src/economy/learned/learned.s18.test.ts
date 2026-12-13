import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { DelegationDifficulty } from '@agentdeck/contracts/core/capability';
import type { LearnedKey } from '@agentdeck/contracts/core/economy';
import { LOWERING_DEFAULT, type Promotion } from '@agentdeck/contracts/core/lead';
import {
  FIRST_ROUND,
  SOLO_UNIT,
  openFresh,
  tempDir,
} from '../../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { decideTier } from '../tier.ts';
import { delegationDecisionBody, tierDecisionBody } from '../records.ts';
import type { AllowedRoute } from '../tier.types.ts';
import {
  LEARNED_CACHE_VERSION,
  delegateDemotionOf,
  keyOf,
  learnFrom,
  learnedPathsFor,
  learnedRaiseOf,
  loweringFor,
  readLearned,
  resetLearnedKey,
  samplesOfJournal,
  type CapabilityResolver,
  type JournalSamples,
  type LearnedTable,
  type LoweringQuery,
  type StepSample,
} from './index.ts';

/**
 * Этап 18 (§3.7, ref B1/B2): выученное из законченных журналов, написанных настоящим писателем
 * журнала и строкой `tier` самого суда. Проба несёт руку, класс способности, трудность, риск, модель
 * и версию CLI; пониженная проба — другая рука ключа, делегированная в кольцо D не входит; холодный
 * маршрут берёт совокупность класса; кэш пересобирается из журналов тем же.
 */

const ROUTE: AllowedRoute = {
  adapter: 'claude',
  route: { kind: 'stub', id: 'stub-1' },
  modelPattern: '*',
};

const PROMO: Promotion = { threshold: 0.85, window: 20, minSamples: 8 };

interface StepOpts {
  unitId?: string;
  outcome: 'done' | 'failed' | 'skipped';
  /** Шаг без `step.ended` — задача кончилась раньше него. */
  unended?: boolean;
  lowered?: boolean;
  reason?: string;
  /** Поля тела строки `tier` поверх того, что пишет суд (делегат, риск, класс). */
  out?: Record<string, unknown>;
  /** Строка суда `delegate` перед строкой `tier` — как её пишет `routeStep`. */
  delegate?: DelegationDifficulty;
  cliVersion?: string;
}

/** Шаг ровно в порядке ядра: решения с `stepId`, шаг, сеанс на выбранной модели, конец. */
function step(task: LiveTask, opts: StepOpts): { unitId: string; stepId: string } {
  const unitId = opts.unitId ?? newId();
  if (!task.state.units[unitId])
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
  const stepId = newId();
  const tier = decideTier({
    taskId: task.taskId,
    unitId,
    stepId,
    project: 'r1',
    stepModel: { tier: opts.lowered ? 'lower-if-mechanical' : 'ceiling' },
    allowed: [ROUTE],
    ceiling: 'model-b',
    overrides: [],
    stepKind: 'work',
    ladders: { claude: { models: ['model-a', 'model-b'], efforts: [] } },
  });
  if (!tier.ok) throw new Error('tier refused');
  if (opts.delegate)
    task.append({
      kind: 'decision',
      actor: 'core',
      unitId,
      stepId,
      data: {
        decisionId: newId(),
        ...delegationDecisionBody({
          verdict: 'delegate',
          difficulty: opts.delegate,
          floor: 'light',
          reasons: ['trivial piece'],
          signals: {},
        }),
      },
    });
  const body = tierDecisionBody(tier);
  Object.assign(body.output as Record<string, unknown>, opts.out ?? {});
  task.append({
    kind: 'decision',
    actor: 'core',
    unitId,
    stepId,
    data: { decisionId: newId(), ...body },
  });
  task.append({
    kind: 'step.started',
    actor: 'core',
    unitId,
    stepId,
    data: { stepId, unitId, stepKind: 'work', budgetMs: 600_000, ...FIRST_ROUND },
  });
  const sessionId = newId();
  task.append({
    kind: 'session.started',
    actor: 'core',
    stepId,
    sessionId,
    data: {
      sessionId,
      stepId,
      adapter: 'claude',
      cliVersion: opts.cliVersion ?? '1',
      route: { kind: 'stub', id: 'stub-1' },
      hops: [],
      credentialKind: 'none',
      modelAsked: tier.model,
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
  if (!opts.unended)
    task.append({
      kind: 'step.ended',
      actor: 'core',
      stepId,
      data: { stepId, outcome: opts.outcome, basis: 'core', reason: opts.reason ?? 'test' },
    });
  return { unitId, stepId };
}

function end(task: LiveTask): JournalSamples {
  task.append({ kind: 'task.ended', actor: 'core', data: { outcome: 'done' } });
  const samples = samplesOfJournal(task.taskId, readJournalLines(task.dir, task.taskId).lines)!;
  task.close();
  return samples;
}

async function finished(build: (task: LiveTask) => void): Promise<JournalSamples> {
  const { task } = await openFresh(tempDir('learned-s18-'));
  build(task);
  return end(task);
}

const CEILING_KEY: LearnedKey = {
  project: 'r1',
  stepKind: 'work',
  adapter: 'claude',
  route: 'stub-1',
  model: 'model-b',
  role: 'implement',
};

const RISK = { risk: { tier: 'R1', workKind: 'code-mechanical' } };

/** Нынешняя таблица классов: model-b — frontier, всё прочее — strong. */
const CLASSES: CapabilityResolver = (_a, _r, model) =>
  model === 'model-b' ? 'frontier' : 'strong';

const ringOf = (table: LearnedTable, key: LearnedKey) => table.firstPass?.[keyOf(key)] ?? [];

describe('stage 18 P223 lowered samples leave the ceiling ring (ref B1)', () => {
  it('8 failed lowered first passes then 12 passing ceiling ones on the same key: promotion rungs 0', async () => {
    const samples = await finished((task) => {
      for (let i = 0; i < 8; i += 1) step(task, { outcome: 'failed', lowered: true });
      for (let i = 0; i < 12; i += 1) step(task, { outcome: 'done' });
    });
    // Обе руки пишут один ключ базового выбора — ключ потолка (до понижения).
    expect(new Set(samples.steps.map((s) => keyOf(s.key)))).toEqual(new Set([keyOf(CEILING_KEY)]));
    expect(samples.steps.filter((s) => s.lowered)).toHaveLength(8);
    const table = learnFrom([samples]);
    const raise = learnedRaiseOf(table, { key: CEILING_KEY, class: null }, PROMO);
    expect(raise).toMatchObject({ rungs: 0, samples: 12, rate: 1 });
    expect(ringOf(table, CEILING_KEY).map((s) => s.arm)).toEqual([
      ...Array<string>(8).fill('lowered'),
      ...Array<string>(12).fill('ceiling'),
    ]);
    // Пониженная рука (роль `mechanical` стоит на ней всегда) поднимается по своим провалам.
    expect(
      learnedRaiseOf(table, { key: CEILING_KEY, class: null, arm: 'lowered' }, PROMO),
    ).toMatchObject({ rungs: 1, samples: 0, rate: null });
  });

  it('delegated samples never enter the D ring, even written under the D key', async () => {
    const samples = await finished((task) => {
      for (let i = 0; i < 8; i += 1)
        step(task, { outcome: 'failed', out: { delegated: true, capability: 'light' } });
    });
    const table = learnFrom([samples]);
    expect(ringOf(table, CEILING_KEY).map((s) => s.arm)).toEqual(Array(8).fill('delegated'));
    expect(learnedRaiseOf(table, { key: CEILING_KEY, class: null }, PROMO)).toBeNull();
    expect(
      learnedRaiseOf(table, { key: CEILING_KEY, class: null, arm: 'lowered' }, PROMO),
    ).toBeNull();
  });
});

describe('stage 18 P201 samples carry capability, difficulty, work kind, risk, version', () => {
  it('recorded class and difficulty of a delegated step; inferred class of the model that ran; none without a table', async () => {
    const samples = await finished((task) => {
      step(task, {
        outcome: 'done',
        delegate: 'trivial',
        out: { delegated: true, capability: 'light', ...RISK },
        cliVersion: '0.9.1',
      });
      step(task, { outcome: 'done' });
      step(task, { outcome: 'done', lowered: true });
    });
    const [delegated, ceiling, lowered] = samples.steps.map((s) => s.firstPass!);
    expect(delegated).toMatchObject({
      arm: 'delegated',
      capability: 'light',
      capabilityBasis: 'recorded',
      difficulty: 'trivial',
      workKind: 'code-mechanical',
      riskTier: 'R1',
      cliVersion: '0.9.1',
      served: 'model-b',
    });
    // Вклад журнала (то, что идёт в кэш) вывода класса не несёт.
    expect(ceiling).not.toHaveProperty('capability');
    expect(lowered).toMatchObject({ arm: 'lowered', served: 'model-a' });
    const inferred = ringOf(learnFrom([samples], 0, {}, { capabilityOf: CLASSES }), CEILING_KEY);
    expect(inferred.map((s) => [s.arm, s.capability, s.capabilityBasis])).toEqual([
      ['delegated', 'light', 'recorded'],
      ['ceiling', 'frontier', 'inferred'],
      // Пониженная проба — класс ступени ниже (model-a), не модели ключа.
      ['lowered', 'strong', 'inferred'],
    ]);
    const bare = ringOf(learnFrom([samples]), CEILING_KEY);
    expect(bare.map((s) => s.capability ?? null)).toEqual(['light', null, null]);
  });

  it('F-147 F-164: the class of a probe without a recorded one is asked by the project of its key, not by the machine alone', () => {
    const legacy: StepSample = {
      key: { ...CEILING_KEY, project: 'r7' },
      tokens: 0,
      activeMs: 0,
      turns: 0,
      outcome: 'done',
      lowered: false,
      firstPass: { sampleId: 'p', at: 1, passed: true, rung: 'model-b·x', class: null },
    };
    const j: JournalSamples = {
      steps: [legacy],
      task: {
        taskId: 't',
        projects: ['r7'],
        scenarioId: null,
        tokens: 0,
        activeMs: 0,
        outcome: 'done',
      },
      toolMs: {},
    };
    const asked: (string | null)[] = [];
    const resolver: CapabilityResolver = (_a, _r, _m, project) => {
      asked.push(project);
      return project === 'r7' ? 'light' : 'frontier';
    };
    const ring = ringOf(learnFrom([j], 0, {}, { capabilityOf: resolver }), {
      ...CEILING_KEY,
      project: 'r7',
    });
    expect(asked).toEqual(['r7']);
    expect(ring.map((p) => p.capability)).toEqual(['light']);
  });

  it('a pre-stage-18 contribution (no arm, no class) takes its arm from the step and its class from the current table', () => {
    const legacy: StepSample = {
      key: CEILING_KEY,
      tokens: 0,
      activeMs: 0,
      turns: 0,
      outcome: 'failed',
      lowered: true,
      firstPass: { sampleId: 'old', at: 1, passed: false, rung: 'model-a·x', class: null },
    };
    const j: JournalSamples = {
      steps: [legacy],
      task: {
        taskId: 't',
        projects: ['r1'],
        scenarioId: null,
        tokens: 0,
        activeMs: 0,
        outcome: 'done',
      },
      toolMs: {},
    };
    expect(ringOf(learnFrom([j], 0, {}, { capabilityOf: CLASSES }), CEILING_KEY)).toEqual([
      { ...legacy.firstPass, arm: 'lowered', capability: 'frontier', capabilityBasis: 'inferred' },
    ]);
  });

  it('a passing first attempt sent back for a second round is reworked; a tripwire end is catastrophic and not a pass', async () => {
    const samples = await finished((task) => {
      const first = step(task, { outcome: 'done', lowered: true });
      step(task, { outcome: 'done', unitId: first.unitId });
      step(task, {
        outcome: 'done',
        lowered: true,
        reason: 'tripwire: wrote .env outside owned paths',
      });
    });
    const probes = samples.steps.map((s) => s.firstPass);
    expect(probes[0]).toMatchObject({ passed: true, reworked: true });
    expect(probes[1]).toBeNull();
    expect(probes[2]).toMatchObject({
      passed: false,
      catastrophic: 'tripwire: wrote .env outside owned paths',
    });
  });

  it('F-314: a skipped step is no attempt: the next counted step of the def is the first pass and is not reworked', async () => {
    const samples = await finished((task) => {
      const skipped = step(task, { outcome: 'skipped' });
      step(task, { outcome: 'done', unitId: skipped.unitId });
    });
    const probes = samples.steps.map((s) => s.firstPass);
    expect(probes[0]).toBeNull();
    expect(probes[1]).toMatchObject({ passed: true });
    expect(probes[1]).not.toHaveProperty('reworked');
  });

  it('F-316 F-317: a retry that never ended by the end of the task does not mark the clean first pass reworked', async () => {
    const samples = await finished((task) => {
      const first = step(task, { outcome: 'done' });
      step(task, { outcome: 'done', unitId: first.unitId, unended: true });
    });
    // Не законченный шаг в образцы не входит; чистая первая попытка остаётся чистой.
    expect(samples.steps).toHaveLength(1);
    expect(samples.steps[0]?.firstPass).toMatchObject({ passed: true });
    expect(samples.steps[0]?.firstPass).not.toHaveProperty('reworked');
  });
});

/** Вклад одной пробы ключа: класс записан, рука потолка. */
function contribution(
  key: LearnedKey,
  pattern: string,
  from: number,
  cap: 'frontier' | 'light',
  difficulty?: DelegationDifficulty,
  arm: 'ceiling' | 'delegated' | 'lowered' = 'ceiling',
): JournalSamples {
  return {
    steps: [...pattern].map((c, i) => ({
      key,
      tokens: 0,
      activeMs: 0,
      turns: 0,
      outcome: c === 'P' ? ('done' as const) : ('failed' as const),
      lowered: false,
      firstPass: {
        sampleId: `${key.model}-${from + i}`,
        at: from + i,
        passed: c === 'P',
        rung: `${key.model}·x`,
        class: null,
        arm,
        capability: cap,
        capabilityBasis: 'recorded' as const,
        ...(difficulty ? { difficulty } : {}),
      },
    })),
    task: {
      taskId: `t${from}`,
      projects: [key.project],
      scenarioId: null,
      tokens: 0,
      activeMs: 0,
      outcome: 'done',
    },
    toolMs: {},
  };
}

describe('stage 18 P201 cold-start prior by (project, role, capability, difficulty)', () => {
  const warm = { ...CEILING_KEY, model: 'model-b' };
  const cold = { ...CEILING_KEY, model: 'model-c' };

  it('a cold key with a named class takes the class aggregate, tagged capability; without the class it stays its own', () => {
    const table = learnFrom([
      contribution(warm, 'FFFFFFFF', 0, 'frontier'),
      contribution(cold, 'PP', 100, 'frontier'),
    ]);
    expect(
      learnedRaiseOf(table, { key: cold, class: null, capability: 'frontier' }, PROMO),
    ).toMatchObject({
      rungs: 1,
      basis: 'capability',
    });
    expect(learnedRaiseOf(table, { key: cold, class: null }, PROMO)).toMatchObject({
      rungs: 0,
      basis: 'key',
    });
    // Другой класс или другая роль — совокупность пуста: холодный ключ судит себя.
    expect(
      learnedRaiseOf(table, { key: cold, class: null, capability: 'light' }, PROMO)?.basis,
    ).toBe('key');
    const otherRole = { ...cold, role: 'mechanical' as const };
    expect(
      learnedRaiseOf(table, { key: otherRole, class: null, capability: 'frontier' }, PROMO),
    ).toBeNull();
  });

  it('difficulty narrows the aggregate; a warm key ignores the prior', () => {
    const table = learnFrom([
      contribution(warm, 'FFFFFFFF', 0, 'frontier', 'routine'),
      contribution(cold, 'P', 100, 'frontier', 'trivial'),
    ]);
    expect(
      learnedRaiseOf(
        table,
        { key: cold, class: null, capability: 'frontier', difficulty: 'trivial' },
        PROMO,
      )?.basis,
    ).toBe('key');
    expect(
      learnedRaiseOf(
        table,
        { key: cold, class: null, capability: 'frontier', difficulty: 'routine' },
        PROMO,
      )?.basis,
    ).toBe('capability');
    expect(
      learnedRaiseOf(table, { key: warm, class: null, capability: 'frontier' }, PROMO)?.basis,
    ).toBe('key');
  });
});

describe('stage 18 delegate demotion per (project, role)', () => {
  const route = { adapter: 'qwen', route: 'local', model: 'qwen3.8-27b' };
  const key = (model = route.model): LearnedKey => ({
    project: 'r1',
    stepKind: 'work',
    adapter: 'qwen',
    route: 'local',
    model,
    role: 'mechanical',
  });
  const q = { project: 'r1', role: 'mechanical' as const, ...route };

  it('9/20 first passes is demoted with the named reason; 17/20 is kept; 7 samples are not judged', () => {
    const low = learnFrom([
      contribution(key(), 'PPPPPPPPPFFFFFFFFFFF', 0, 'light', undefined, 'delegated'),
    ]);
    expect(delegateDemotionOf(low, q, PROMO)).toEqual({
      demoted: true,
      rate: 0.45,
      passed: 9,
      samples: 20,
      basis: 'route',
      why: 'qwen3.8-27b on qwen/local: first pass 9/20 for mechanical in r1, below 0.85',
    });
    const ok = learnFrom([
      contribution(key(), 'PPPPPPPPPPPPPPPPPFFF', 0, 'light', undefined, 'delegated'),
    ]);
    expect(delegateDemotionOf(ok, q, PROMO)).toMatchObject({
      demoted: false,
      basis: 'route',
      rate: 0.85,
    });
    const few = learnFrom([contribution(key(), 'FFFFFFF', 0, 'light', undefined, 'delegated')]);
    expect(delegateDemotionOf(few, q, PROMO)).toMatchObject({
      demoted: false,
      basis: null,
      samples: 7,
    });
    expect(delegateDemotionOf(few, { ...q, role: 'implement' }, PROMO).samples).toBe(0);
  });

  it('a cold delegate model takes its class prior: peers of the same class below threshold demote it', () => {
    const table = learnFrom([
      contribution(key('qwen3.6'), 'PPFFFFFFFF', 0, 'light', undefined, 'delegated'),
    ]);
    const got = delegateDemotionOf(table, { ...q, capability: 'light' }, PROMO);
    expect(got).toMatchObject({ demoted: true, basis: 'capability', passed: 2, samples: 10 });
    expect(got.why).toContain('(light capability prior)');
    expect(delegateDemotionOf(table, q, PROMO).demoted).toBe(false);
  });

  it('lowered probes under the same key measure another model and stay out of the ring (F-57)', () => {
    const table = learnFrom([
      contribution(key(), 'PPPPPPPPPPPP', 0, 'light', undefined, 'delegated'),
      contribution(key(), 'FFFFFFFFF', 100, 'light', undefined, 'lowered'),
    ]);
    expect(delegateDemotionOf(table, q, PROMO)).toMatchObject({
      demoted: false,
      samples: 12,
      passed: 12,
    });
  });
});

const LOWER_Q: LoweringQuery = {
  key: CEILING_KEY,
  workKind: 'code-mechanical',
  riskTier: 'R1',
  class: null,
  lowerTo: { model: 'model-a', capability: 'strong' },
  ceilingHuman: false,
  promotionRungs: 0,
};

describe('stage 18 P224 lowering from finished journals; P223 rebuild equals cache', () => {
  it('12 clean lowered steps ⇒ lowered-default; a tripwire freezes; a human learned-reset thaws', async () => {
    const home = tempDir('learned-s18-home-');
    const tasksDir = join(home, 'tasks');
    mkdirSync(tasksDir, { recursive: true });
    const a = await openFresh(tasksDir);
    for (let i = 0; i < 12; i += 1) step(a.task, { outcome: 'done', lowered: true, out: RISK });
    end(a.task);
    const paths = learnedPathsFor(tasksDir);
    const table = async () => {
      const got = await readLearned(paths);
      if (!('value' in got)) throw new Error('learned unknown');
      return got.value;
    };
    expect(loweringFor(await table(), LOWER_Q, LOWERING_DEFAULT)).toMatchObject({
      state: 'lowered-default',
      clean: 12,
    });
    const b = await openFresh(tasksDir);
    step(b.task, { outcome: 'done', lowered: true, out: RISK, reason: 'tripwire: scope breach' });
    end(b.task);
    expect(loweringFor(await table(), LOWER_Q, LOWERING_DEFAULT).state).toBe('frozen');
    resetLearnedKey(paths.resetsFile, keyOf(CEILING_KEY), {
      at: Number.MAX_SAFE_INTEGER,
      cmdId: 'c1',
    });
    expect(loweringFor(await table(), LOWER_Q, LOWERING_DEFAULT)).toMatchObject({
      state: 'probing',
      clean: 0,
    });
  });

  it('the table read through the cache equals the table rebuilt from journals; a v3 cache is rebuilt, not trusted', async () => {
    const home = tempDir('learned-s18-cache-');
    const tasksDir = join(home, 'tasks');
    mkdirSync(tasksDir, { recursive: true });
    const a = await openFresh(tasksDir);
    for (let i = 0; i < 8; i += 1) step(a.task, { outcome: 'failed', lowered: true, out: RISK });
    for (let i = 0; i < 12; i += 1) step(a.task, { outcome: 'done' });
    step(a.task, {
      outcome: 'done',
      delegate: 'trivial',
      out: { delegated: true, capability: 'light' },
    });
    const v3Contribution = end(a.task);
    const paths = learnedPathsFor(tasksDir);
    const read = async () => {
      const got = await readLearned(paths, { capabilityOf: CLASSES });
      if (!('value' in got)) throw new Error('learned unknown');
      return got.value;
    };
    const fresh = await read();
    expect(JSON.parse(readFileSync(paths.cacheFile, 'utf8')).version).toBe(LEARNED_CACHE_VERSION);
    expect(readFileSync(paths.cacheFile, 'utf8')).not.toContain('inferred');
    expect(await read()).toEqual(fresh);
    rmSync(paths.cacheFile);
    expect(await read()).toEqual(fresh);
    // Кэш v3 прежней сборки: пробы без руки — пониженные провалы подняли бы потолок (B1).
    const stale = {
      ...v3Contribution,
      steps: v3Contribution.steps.map((s) => ({
        ...s,
        firstPass: s.firstPass && {
          sampleId: s.firstPass.sampleId,
          at: s.firstPass.at,
          passed: s.firstPass.passed,
          rung: s.firstPass.rung,
          class: s.firstPass.class,
        },
        lowered: false,
      })),
    };
    writeFileSync(
      paths.cacheFile,
      JSON.stringify({ version: 3, journals: { [a.taskId]: stale }, resets: {} }),
    );
    const rebuilt = await read();
    expect(rebuilt).toEqual(fresh);
    expect(learnedRaiseOf(rebuilt, { key: CEILING_KEY, class: null }, PROMO)?.rungs).toBe(0);
    expect(JSON.parse(readFileSync(paths.cacheFile, 'utf8')).version).toBe(LEARNED_CACHE_VERSION);
  });
});
