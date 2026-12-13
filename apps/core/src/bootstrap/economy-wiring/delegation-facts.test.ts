import { describe, expect, it } from 'vitest';
import type { Fact } from '@agentdeck/contracts/core/facts';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { LeadRole, LeadSection, TaskClass } from '@agentdeck/contracts/core/lead';
import type { CheckEntry, CheckRegistry } from '@agentdeck/contracts/core/records';
import type { StepDef } from '@agentdeck/contracts/core/scenario';
import { decideDelegation } from '../../economy/delegate/index.ts';
import { initialState } from '../../journal/reduce/reduce.ts';
import type { StepRecord, TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { delegationFactsOf, type DelegationFactsDeps } from './delegation-facts.ts';
import { checkRegistryCache, pieceCoverageOf, type PlanPiece } from './piece-facts.ts';

/**
 * Факты суда `delegate` по КУСКУ (этап 18, WP3, A1, P221): риск — `decideRisk` по своим путям
 * куска, покрытие — проверка договора куска и её замыкание в реестре, класс задачи механику не
 * держит. Свёртка — `initialState` с полями, которые пишет настоящий журнал; суд — настоящий.
 */

const UNIT = '0190a000-0000-7000-8000-000000000001';
const PLAN = '0190a000-0000-7000-8000-000000000002';
const WORK = '0190a000-0000-7000-8000-000000000003';
const SPLIT = '0190a000-0000-7000-8000-000000000004';

const check = (id: string, more: Partial<CheckEntry> = {}): CheckEntry =>
  ({
    id,
    class: 'test-runner',
    argv: ['vitest', 'run'],
    cwd: '',
    unit: 'package',
    requiredAt: ['publish'],
    baseDependent: false,
    inputs: [],
    envAllow: [],
    needs: [],
    source: 'detected',
    ...more,
  }) as CheckEntry;

const REGISTRY: CheckRegistry = {
  units: {
    app: { paths: ['src'], consumes: [] },
    contracts: { paths: ['packages/contracts'], consumes: [] },
  },
  machinery: [],
  checks: [check('unit-tests'), check('lint', { class: 'static', unit: 'project', cwd: 'src' })],
  rejected: [],
};

const lead = (more: Record<string, unknown> = {}): LeadSection =>
  ({
    defaults: {
      delegation: {
        enabled: true,
        implement: false,
        allow: [],
        capabilities: [],
        keepDraft: false,
        ...more,
      },
    },
  }) as LeadSection;

interface Setup {
  taskClass?: TaskClass;
  role?: LeadRole;
  ownedPaths?: string[];
  piece?: Partial<PlanPiece> | null;
  taskCovered?: boolean;
  registry?: Fact<CheckRegistry> | 'unwired';
  implement?: boolean;
  title?: string;
  /** Прошлый шаг единицы ушёл делегату и закончился неудачей с этой причиной (F-61). */
  prior?: { reason: string; session: boolean };
}

const PRIOR = '0190a000-0000-7000-8000-000000000005';

function stepRec(more: Partial<StepRecord>): StepRecord {
  return {
    state: 'running',
    unitId: UNIT,
    stepKind: 'implement',
    stepDefId: 'work',
    round: 0,
    startedSeq: 1,
    budgetMs: 1,
    workAtStart: 0,
    extensions: 0,
    reminders: 0,
    remindedTurns: [],
    stops: [],
    ...more,
  } as StepRecord;
}

function facts(s: Setup = {}) {
  const ownedPaths = s.ownedPaths ?? ['src/a.ts'];
  const piece: PlanPiece | null =
    s.piece === null
      ? null
      : ({
          name: 'piece',
          ownedPaths,
          check: 'unit-tests',
          spec: { files: ownedPaths, interface: 'export const a: number', check: 'unit-tests' },
          ...s.piece,
        } as PlanPiece);
  const state: TaskFoldState = {
    ...initialState('0190a000-0000-7000-8000-0000000000ff'),
    created: {
      title: s.title ?? 'rename a constant',
      defaultAdapter: 'claude',
      repos: [{ repoKey: 'r1', path: '/repo', baseRef: 'main' }],
      lead: { profile: 'balanced', class: s.taskClass ?? 'L' },
    } as unknown as TaskFoldState['created'],
    units: {
      [UNIT]: {
        state: 'running',
        branch: 'b',
        name: 'piece',
        repoKey: 'r1',
        ownedPaths,
        after: [],
        contract: false,
        splitId: SPLIT,
        createdSeq: 3,
        role: s.role ?? 'mechanical',
      } as TaskFoldState['units'][string],
    },
    steps: {
      [PLAN]: stepRec({
        unitId: null as unknown as string,
        stepKind: 'plan',
        stepDefId: 'plan',
        state: 'done',
        ...(piece ? { claim: { seq: 2, call: { units: [piece] } as never } } : {}),
      }),
      [WORK]: stepRec({}),
      ...(s.prior
        ? {
            [PRIOR]: stepRec({
              state: 'failed',
              startedSeq: 0,
              outcome: 'failed',
              reason: s.prior.reason,
            } as Partial<StepRecord>),
          }
        : {}),
    },
    sessions: s.prior?.session
      ? ({ s1: { state: 'ended', stepId: PRIOR } } as unknown as TaskFoldState['sessions'])
      : {},
    splits: { [SPLIT]: { state: 'accepted', by: 'plan', units: [UNIT] } },
  };
  const lines = [
    ...(s.prior
      ? [
          {
            kind: 'decision',
            stepId: PRIOR,
            data: { class: 'tier', output: { delegated: true }, numbers: {} },
          },
        ]
      : []),
    {
      kind: 'split.proposed',
      data: { splitId: SPLIT, stepId: PLAN, by: 'plan', units: [] },
    },
    {
      kind: 'decision',
      data: {
        class: 'classify',
        output: { class: s.taskClass ?? 'L', signals: { checkCovered: s.taskCovered ?? true } },
      },
    },
  ] as unknown as JournalLine[];
  const registry = s.registry ?? { value: REGISTRY };
  const deps: DelegationFactsDeps = {
    leadSection: () => lead({ implement: s.implement ?? false }),
    ...(registry === 'unwired' ? {} : { checkRegistry: () => registry }),
  };
  const step = {
    stepId: WORK,
    unitId: UNIT,
    def: { id: 'work', kind: 'work' } as unknown as StepDef,
  };
  return delegationFactsOf(state, lines, step, deps);
}

const judge = (s: Setup = {}, capability: 'standard' | 'strong' = 'standard') => {
  const f = facts(s);
  if (!f) throw new Error('no facts');
  return decideDelegation({
    ...f,
    delegates: [{ label: 'claude/local:own/qwen', capability }],
    top: 'frontier',
  });
};

describe('stage 18 WP3: delegation facts per piece (P221)', () => {
  it('A1: a mechanical piece of an L task at R1 under its own check is delegated', () => {
    const d = judge({ taskClass: 'L' });
    expect(d.reasons).toEqual([
      'trivial piece, floor light: delegates meeting it claude/local:own/qwen',
    ]);
    expect(d.verdict).toBe('delegate');
    expect(d.signals).toMatchObject({ risk: 'R1', checkCovered: true, taskClass: 'L' });
  });

  it('a piece on a contracts path is R2 by decideRisk and kept with the rule named', () => {
    const d = judge({ taskClass: 'S', ownedPaths: ['packages/contracts/src/x.ts'] });
    expect(d.verdict).toBe('keep');
    expect(d.reasons.join('\n')).toMatch(
      /^risk R2 above R1: .*path packages\/contracts\/src\/x\.ts is public-contract/m,
    );
  });

  it('a piece outside its check closure is kept even when the task is covered', () => {
    const d = judge({ taskClass: 'S', taskCovered: true, ownedPaths: ['tools/x.ts'] });
    expect(d.verdict).toBe('keep');
    expect(d.reasons).toContain(
      'piece is not covered by its contract check: contract check unit-tests does not reach tools/x.ts',
    );
  });

  it('a project check reaches only its own directory', () => {
    const d = judge({ taskClass: 'S', piece: { check: 'lint' }, ownedPaths: ['lib/b.ts'] });
    expect(d.reasons).toContain(
      'piece is not covered by its contract check: contract check lint does not reach lib/b.ts',
    );
    expect(judge({ taskClass: 'S', piece: { check: 'lint' } }).verdict).toBe('delegate');
  });

  it('unknown coverage keeps the piece with the cause named', () => {
    expect(judge({ registry: 'unwired' }).reasons).toContain(
      'check coverage of the piece is unknown: check registry of r1 unread: check registry not wired',
    );
    expect(judge({ registry: { unknown: 'profile unreadable' } }).reasons).toContain(
      'check coverage of the piece is unknown: check registry of r1 unread: profile unreadable',
    );
    expect(judge({ piece: null }).reasons).toContain(
      'check coverage of the piece is unknown: the piece names no contract check (no plan piece found)',
    );
    expect(judge({ piece: { check: 'gone', spec: { check: 'gone' } } }).reasons).toContain(
      'piece is not covered by its contract check: contract check gone is not in the check registry of r1',
    );
  });

  it('unknown risk (no owned paths) is R2 and keeps the piece', () => {
    const d = judge({ ownedPaths: [] });
    expect(d.verdict).toBe('keep');
    expect(d.reasons.join('\n')).toMatch(
      /^risk R2 above R1: unknown: the unit names no owned paths/m,
    );
  });

  it('task text words raise the piece through decideRisk', () => {
    const d = judge({ title: 'add a database migration for users' });
    expect(d.verdict).toBe('keep');
    expect(d.signals).toMatchObject({ risk: 'R3' });
  });

  it('implement: flag on, class S, R1, complete contract ⇒ routine, floor strong', () => {
    const d = judge({ taskClass: 'S', role: 'implement', implement: true }, 'strong');
    expect(d).toMatchObject({ verdict: 'delegate', difficulty: 'routine', floor: 'strong' });
  });

  it('implement: flag off keeps the piece and says so', () => {
    const d = judge({ taskClass: 'S', role: 'implement' }, 'strong');
    expect(d.verdict).toBe('keep');
    expect(d.reasons).toEqual(['implement pieces are not delegated: delegation.implement is off']);
  });

  it('implement: an incomplete plan spec is an incomplete contract', () => {
    const d = judge(
      { taskClass: 'S', role: 'implement', implement: true, piece: { spec: undefined } },
      'strong',
    );
    expect(d.reasons).toContain('plan contract incomplete: files, interface or check missing');
  });
});

describe('stage 18 F-61: the delegate judge counts a delegate failure as failureOf does', () => {
  it('a human stop and a refusal before the session are not a delegated failure', () => {
    for (const prior of [
      { reason: 'budget: human stop', session: true },
      { reason: 'budget: route cli-login:x exhausted, human stop', session: true },
      { reason: 'hook: refused', session: false },
    ]) {
      expect(facts({ prior })?.priorFailure).toBeNull();
      expect(judge({ prior }).reasons.join('\n')).toContain('unit was delegated once');
    }
  });

  it('a delegate that ran and ended without an outcome is a delegated failure', () => {
    const prior = { reason: 'no-outcome: no edits, no step_done', session: true };
    expect(facts({ prior })?.priorFailure).toBe('delegated-failure');
    expect(judge({ prior }).reasons.join('\n')).toContain('unit already had a delegated-failure');
  });
});

describe('stage 18 WP3: piece coverage over the registry closure', () => {
  it('a package check reaches a consumed unit through the consumer closure', () => {
    const registry: CheckRegistry = {
      ...REGISTRY,
      units: {
        web: { paths: ['apps/web'], consumes: ['ui'] },
        ui: { paths: ['packages/ui'], consumes: [] },
      },
    };
    expect(
      pieceCoverageOf({
        registry: { value: registry },
        repoKey: 'r1',
        check: 'unit-tests',
        ownedPaths: ['packages/ui/**', 'apps/web/x.ts'],
      }),
    ).toEqual({
      covered: true,
      why: 'contract check unit-tests (test-runner) reaches every owned path',
    });
  });

  it('a whole-repo piece is reached only by a whole-repo check', () => {
    const at = (c: string) =>
      pieceCoverageOf({
        registry: { value: REGISTRY },
        repoKey: 'r1',
        check: c,
        ownedPaths: ['**'],
      });
    expect(at('unit-tests').covered).toBe(false);
    const whole = { ...REGISTRY, checks: [check('all', { unit: 'project', cwd: '' })] };
    expect(
      pieceCoverageOf({
        registry: { value: whole },
        repoKey: 'r1',
        check: 'all',
        ownedPaths: ['**'],
      }).covered,
    ).toBe(true);
  });

  it('a registry unit consuming an unknown unit leaves coverage unknown, not covered', () => {
    const broken = { ...REGISTRY, units: { app: { paths: ['src'], consumes: ['nope'] } } };
    expect(
      pieceCoverageOf({
        registry: { value: broken },
        repoKey: 'r1',
        check: 'unit-tests',
        ownedPaths: ['src/a.ts'],
      }).covered,
    ).toBeNull();
  });

  it('the registry cache answers the last read and refreshes in the background', async () => {
    let reads = 0;
    let clock = 0;
    const port = checkRegistryCache(
      () => async () => {
        reads++;
        return { value: REGISTRY };
      },
      { now: () => clock, refreshMs: 100 },
    );
    const repo = { repoKey: 'r1', path: '/repo' };
    expect(port(repo)).toEqual({ unknown: 'not read yet' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(port(repo)).toEqual({ value: REGISTRY });
    expect(reads).toBe(1);
    clock = 150;
    port(repo);
    expect(reads).toBe(2);
    expect(checkRegistryCache(() => null)(repo)).toEqual({
      unknown: 'check registry reader not wired',
    });
  });
});
