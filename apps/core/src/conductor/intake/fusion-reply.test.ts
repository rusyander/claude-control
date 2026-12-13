import { describe, expect, it } from 'vitest';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { LeadSection } from '@agentdeck/contracts/core/lead';
import { kindKeyOf } from '../../economy/learned/derive.ts';
import type { LearnedTable } from '../../economy/learned/learned.types.ts';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { fusionReplyOf, fusionVerdictOf } from './fusion-reply.ts';

/**
 * Строка слияния планов в ответе оценки (этап 18, P229d): планировщики набора задачи, лишние сеансы
 * плана, токены по выученному p90 шага плана проекта, локальные маршруты — ноль окна, без истории —
 * «не оценено» с названием, потолок минут. Вердикт судьи — только тот, за которым пошло заявление
 * его шага (строка без заявления — обрыв между двумя строками, она пуста).
 */

const D = {
  adapter: 'claude',
  route: { kind: 'cli-login', id: 'cli-login:claude' },
  modelPattern: '*',
};
const QWEN = {
  adapter: 'qwen',
  route: { kind: 'local', id: 'local:own' },
  modelPattern: 'qwen-coder',
  roles: ['plan'],
};
const CODEX = {
  adapter: 'codex',
  route: { kind: 'cli-login', id: 'cli-login:codex' },
  modelPattern: '*',
  roles: ['plan'],
};

const state = (pinned: boolean) =>
  ({
    taskId: 't1',
    overrides: [],
    created: {
      repos: [{ repoKey: 'r1' }],
      defaultAdapter: 'claude',
      allowedRoutes: [D, QWEN, CODEX],
      lead: { profile: 'balanced', ...(pinned ? { fusion: true } : {}) },
    },
  }) as unknown as TaskFoldState;

const ON = {
  defaults: { fusion: { enabled: true, planners: [{ adapter: 'codex' }] } },
} as LeadSection;

const learned = (p90Tokens: number): LearnedTable =>
  ({
    byKey: {},
    byKind: {
      [kindKeyOf({ project: 'r1', stepKind: 'plan' })]: {
        runs: 4,
        failures: 0,
        loweredFailures: 0,
        p90Tokens,
        p90Minutes: 6,
        medianTurns: 9,
      },
    },
    tasks: [],
    skipped: 0,
  }) as LearnedTable;

const JUDGE = '01920000-0000-7000-8000-0000000000d1';
const judged = (verdict: string): JournalLine =>
  ({
    kind: 'fusion.judged',
    stepId: JUDGE,
    data: {
      judgeStepId: JUDGE,
      verdict,
      picked: null,
      from: ['C1', 'C2'],
      reasons: ['both halves'],
      candidates: [],
      failed: [],
    },
  }) as unknown as JournalLine;
const claimed = {
  kind: 'step.claimed',
  stepId: JUDGE,
  data: { stepId: JUDGE },
} as unknown as JournalLine;

describe('stage 18 P229d estimate: the fusion line', () => {
  it('nothing written and not pinned: no field', () => {
    expect(fusionReplyOf(state(false), { section: undefined })).toBeUndefined();
  });

  it('written but the task was created before: named as off, no planners', () => {
    expect(fusionReplyOf(state(false), { section: ON })).toMatchObject({
      enabled: false,
      pinned: false,
      planners: [],
      slots: 0,
    });
  });

  it('pinned: planners of the set, the local one offline, the login priced by the learned p90', () => {
    expect(fusionReplyOf(state(true), { section: undefined }, [], learned(30_000))).toEqual({
      enabled: true,
      pinned: true,
      planners: ['qwen/local:own/qwen-coder', 'codex/cli-login:codex/*'],
      slots: 2,
      classes: ['L', 'XL'],
      cost: {
        sessions: 2,
        tokens: 30_000,
        unpriced: [],
        offline: ['qwen/local:own/qwen-coder'],
        minutesMax: 40,
      },
    });
  });

  it('no history: the login is unpriced and named, tokens unknown', () => {
    const got = fusionReplyOf(state(true), { section: undefined });
    expect(got?.cost).toMatchObject({ tokens: null, unpriced: ['codex/cli-login:codex/*'] });
  });

  it('F-231 pinned with no planner in the set is named off; a learned row with 0 runs prices nothing', () => {
    const base = state(true) as unknown as { created: Record<string, unknown> };
    const bare = {
      ...base,
      created: { ...base.created, allowedRoutes: [D] },
    } as unknown as TaskFoldState;
    // F-101: «закреплено, кандидатов нет» отличимо от «выключено у задачи» — по `pinned`.
    expect(fusionReplyOf(bare, { section: undefined })).toMatchObject({
      enabled: false,
      pinned: true,
      planners: [],
      slots: 0,
    });
    const zero = learned(30_000);
    for (const row of Object.values(zero.byKind)) (row as { runs: number }).runs = 0;
    expect(fusionReplyOf(state(true), { section: undefined }, [], zero)?.cost).toMatchObject({
      tokens: null,
      unpriced: ['codex/cli-login:codex/*'],
    });
  });

  it('F-231 an older claimed verdict stands when a newer one has no claim after it', () => {
    expect(fusionVerdictOf([judged('own'), claimed, judged('merge')])).toMatchObject({
      verdict: 'own',
    });
  });

  it('the verdict shows only once its claim followed it', () => {
    expect(fusionVerdictOf([judged('merge')])).toBeUndefined();
    expect(fusionVerdictOf([judged('own'), judged('merge'), claimed])).toEqual({
      verdict: 'merge',
      picked: null,
      from: ['C1', 'C2'],
      reasons: ['both halves'],
    });
    expect(
      fusionReplyOf(state(true), { section: undefined }, [judged('merge'), claimed])?.verdict
        ?.verdict,
    ).toBe('merge');
  });
});
