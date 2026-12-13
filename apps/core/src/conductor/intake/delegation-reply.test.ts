import { describe, expect, it } from 'vitest';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { LeadSection } from '@agentdeck/contracts/core/lead';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { delegationReplyOf } from './delegation-reply.ts';

/**
 * Строка делегирования оценки (этап 18, §5): включено ли по настройке проекта задачи и её
 * приколотому профилю, и какие маршруты набора несут механику (кроме входа CLI самого D).
 */

const D = {
  adapter: 'claude',
  route: { kind: 'cli-login', id: 'claude-login' },
  modelPattern: '*',
};
const OWN = {
  adapter: 'claude',
  route: { kind: 'local', id: 'local:own' },
  modelPattern: '*',
  roles: ['mechanical'],
};
const QWEN = {
  adapter: 'qwen',
  route: { kind: 'cli-login', id: 'qwen-login' },
  modelPattern: '*',
  roles: ['cross-review'],
};

const state = (
  routes: unknown[] = [D, OWN, QWEN],
  profile: string = 'balanced',
  overrides: unknown[] = [],
) =>
  ({
    taskId: 't1',
    overrides,
    created: {
      repos: [{ repoKey: 'r1' }],
      lead: { profile },
      defaultAdapter: 'claude',
      allowedRoutes: [{ ...D, roles: ['mechanical', 'implement', 'cross-review'] }, ...routes],
    },
  }) as unknown as TaskFoldState;

const on = (more: Record<string, unknown> = {}): LeadSection =>
  ({
    defaults: {
      delegation: {
        enabled: true,
        implement: false,
        allow: [],
        capabilities: [],
        keepDraft: false,
      },
      ...more,
    },
  }) as LeadSection;

describe('estimate: the delegation line (stage 18)', () => {
  it('nothing written — no field', () => {
    expect(delegationReplyOf(state(), { section: undefined })).toBeUndefined();
  });

  it('on: own-model routes with the mechanical role, never the CLI login of D itself', () => {
    expect(delegationReplyOf(state(), { section: on() })).toEqual({
      enabled: true,
      forcedOff: null,
      routes: ['claude/local:own/*'],
    });
  });

  it('on with no delegate in the task set names an empty list', () => {
    expect(delegationReplyOf(state([QWEN]), { section: on() })?.routes).toEqual([]);
  });

  it('the pinned max-quality profile forces it off and names why, as does the written one', () => {
    const pinned = delegationReplyOf(state(undefined, 'max-quality'), { section: on() });
    expect(pinned).toMatchObject({
      enabled: false,
      forcedOff: expect.stringContaining('max-quality'),
    });
    const written = delegationReplyOf(state(undefined, 'max-quality'), {
      section: on({ profile: 'max-quality' }),
    });
    expect(written).toMatchObject({
      enabled: false,
      forcedOff: expect.stringContaining('max-quality'),
    });
  });

  it('F-46 judged by the PINNED profile both ways, as the run does: a live max-quality does not switch a balanced task off', () => {
    expect(delegationReplyOf(state(), { section: on({ profile: 'max-quality' }) })).toMatchObject({
      enabled: true,
      forcedOff: null,
    });
    expect(
      delegationReplyOf(state(undefined, 'max-quality'), { section: on({ profile: 'balanced' }) }),
    ).toMatchObject({ enabled: false, forcedOff: expect.stringContaining('max-quality') });
  });

  it('F-45 mechanical routes drop the login of the D the step judge uses (set-cli default over created)', () => {
    const CODEX = {
      adapter: 'codex',
      route: { kind: 'cli-login', id: 'codex-login' },
      modelPattern: '*',
      roles: ['mechanical'],
    };
    const row = {
      seq: 1,
      scope: 'task',
      scopeId: 't1',
      field: 'defaultAdapter',
      value: 'codex',
      timing: 'now',
    };
    // F-257: метка маршрута — `routeLabel`, как у строк журнала и планировщиков (id без вида получает `вид:`).
    expect(delegationReplyOf(state([OWN, CODEX]), { section: on() })?.routes).toEqual([
      'claude/local:own/*',
      'codex/cli-login:codex-login/*',
    ]);
    expect(
      delegationReplyOf(state([OWN, CODEX], 'balanced', [row]), { section: on() })?.routes,
    ).toEqual(['claude/cli-login:claude-login/*', 'claude/local:own/*']);
  });

  it('F-257 a registry route id already carrying its kind is not prefixed twice', () => {
    const REGISTRY = {
      adapter: 'qwen',
      route: { kind: 'cli-login', id: 'cli-login:qwen' },
      modelPattern: '*',
      roles: ['mechanical'],
    };
    expect(delegationReplyOf(state([REGISTRY]), { section: on() })?.routes).toEqual([
      'qwen/cli-login:qwen/*',
    ]);
  });

  it('F-258 the login of D with a model template is a delegate (the launch set keeps it); only the `*` login of D drops', () => {
    const D_MODEL = { ...D, modelPattern: 'sonnet', roles: ['mechanical'] };
    expect(delegationReplyOf(state([D_MODEL, OWN]), { section: on() })?.routes).toEqual([
      'claude/cli-login:claude-login/sonnet',
      'claude/local:own/*',
    ]);
  });

  it('recorded verdicts of the judge become pieces with the expected saving total (§5)', () => {
    const U = '0193a000-0000-7000-8000-000000000001';
    const U2 = '0193a000-0000-7000-8000-000000000002';
    const decided = (seq: number, unitId: string, output: Record<string, unknown>) =>
      ({
        seq,
        kind: 'decision',
        unitId,
        stepId: `0193a000-0000-7000-8000-0000000000a${seq}`,
        data: { class: 'delegate', reasons: ['why'], output },
      }) as unknown as JournalLine;
    const lines = [
      {
        seq: 1,
        kind: 'unit.created',
        data: { unitId: U, name: 'Rename', ownedPaths: [] },
      } as unknown as JournalLine,
      decided(2, U, {
        verdict: 'delegate',
        difficulty: 'trivial',
        floor: 'light',
        signals: { expectedSaving: 900 },
      }),
      decided(3, U2, {
        verdict: 'keep',
        difficulty: 'hard',
        floor: 'strong',
        signals: { expectedSaving: null },
      }),
    ];
    const got = delegationReplyOf(state(), { section: on() }, lines);
    expect(got?.pieces?.map((p) => [p.unitId, p.verdict, p.expectedSaving])).toEqual([
      [U, 'delegate', 900],
      [U2, 'keep', null],
    ]);
    expect(got?.pieces?.[0]?.name).toBe('Rename');
    expect(got?.expectedSaving).toBe(900);
  });

  it('verdicts recorded but none priced — expected saving is null, never zero', () => {
    const lines = [
      {
        seq: 2,
        kind: 'decision',
        unitId: '0193a000-0000-7000-8000-000000000001',
        stepId: '0193a000-0000-7000-8000-0000000000a2',
        data: {
          class: 'delegate',
          reasons: [],
          output: { verdict: 'delegate', difficulty: 'trivial', floor: 'light', signals: {} },
        },
      } as unknown as JournalLine,
    ];
    expect(delegationReplyOf(state(), { section: on() }, lines)?.expectedSaving).toBeNull();
  });

  it('written off stays off with no forced reason', () => {
    const off = {
      defaults: {
        delegation: {
          enabled: false,
          implement: false,
          allow: [],
          capabilities: [],
          keepDraft: false,
        },
      },
    } as LeadSection;
    expect(delegationReplyOf(state(), { section: off })).toMatchObject({
      enabled: false,
      forcedOff: null,
    });
  });
});
