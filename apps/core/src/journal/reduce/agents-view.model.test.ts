import { describe, expect, it } from 'vitest';
import { journalLines } from '../../observer/__fixtures__/selftest.ts';
import type { GoldenIds, GoldenRow } from './__fixtures__/agents-golden.ts';
import { agentTreeOf, foldAgents } from './agents-view.ts';

/**
 * Модель узла субагента — ответившая (имя сообщения его хода в расходе), а не параметр вызова:
 * параметра нет, когда модель выбрали frontmatter, env или наследование, и он может не совпасть
 * с ответившей. Просьба остаётся только до первого хода субагента.
 */

const IDS: GoldenIds = {
  taskId: '01900000-0000-7000-8000-000000000000',
  stepId: '01900000-0000-7000-8000-0000000000c1',
  unitId: '01900000-0000-7000-8000-0000000000e1',
  sessionId: '01900000-0000-7000-8000-0000000000d1',
};
const SUB = 'toolu_model_sub';

const head: GoldenRow[] = [
  {
    kind: 'step.started',
    stepId: IDS.stepId,
    data: { stepId: IDS.stepId, unitId: IDS.unitId, stepKind: 'work' },
  },
  {
    kind: 'session.started',
    sessionId: IDS.sessionId,
    stepId: IDS.stepId,
    data: {
      sessionId: IDS.sessionId,
      stepId: IDS.stepId,
      modelAsked: 'model-a',
      modelServed: null,
      effort: null,
      hostPid: 4242,
      hostStart: 'start-4242',
    },
  },
];

const spawned = (asked: string | null): GoldenRow => ({
  kind: 'agent.spawned',
  sessionId: IDS.sessionId,
  data: {
    sessionId: IDS.sessionId,
    toolUseId: SUB,
    parentToolUseId: null,
    cliTaskId: 'cli-model-sub',
    kind: 'subagent',
    subagentType: 'general-purpose',
    model: asked,
    effort: null,
    background: false,
    depth: 1,
    briefExcerpt: 'brief',
  },
});

const usage = (
  messageId: string,
  model: string,
  parent: string | null,
  remainder = false,
): GoldenRow => ({
  kind: 'turn.usage',
  sessionId: IDS.sessionId,
  data: {
    sessionId: IDS.sessionId,
    messageId,
    input: 10,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite1h: 0,
    output: 2,
    routeId: 'stub-1',
    model,
    subagent: parent !== null,
    parentSessionId: null,
    remainder,
    parentToolUseId: parent,
  },
});

const subModel = (rows: GoldenRow[], filter?: string) =>
  agentTreeOf(foldAgents(IDS.taskId, journalLines([...head, ...rows])), {
    ...(filter ? { model: filter } : {}),
  }).nodes.find((n) => n.nodeId === SUB)?.model;

describe('agents view: the node model is the served one', () => {
  it('a spawn with no model param shows the model its turns ran on and passes the model filter', () => {
    const rows = [spawned(null), usage('msg_1', 'claude-sonnet-5-5', SUB)];
    expect(subModel(rows)).toBe('claude-sonnet-5-5');
    expect(subModel(rows, 'claude-sonnet-5-5')).toBe('claude-sonnet-5-5');
    expect(subModel(rows, 'claude-opus-5-5')).toBeUndefined();
  });

  it('a param that differs from the served model shows the served one', () => {
    const rows = [spawned('haiku'), usage('msg_1', 'claude-opus-5-5', SUB)];
    expect(subModel(rows)).toBe('claude-opus-5-5');
    expect(subModel(rows, 'haiku')).toBeUndefined();
  });

  it('spend that arrived before the spawn line carries its model to the node', () => {
    const rows = [usage('msg_1', 'claude-sonnet-5-5', SUB), spawned(null)];
    expect(subModel(rows)).toBe('claude-sonnet-5-5');
  });

  it('the request stands until a turn names the model; session turns, remainders and unknown names do not move it', () => {
    const quiet = [
      spawned('haiku'),
      usage('msg_s', 'claude-opus-5-5', null),
      usage('msg_r', 'claude-opus-5-5', SUB, true),
      usage('msg_u', 'unknown', SUB),
    ];
    expect(subModel(quiet)).toBe('haiku');
    expect(subModel([spawned(null)])).toBeNull();
  });
});
