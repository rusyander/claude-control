import { describe, expect, it } from 'vitest';
import { journalLines } from '../../observer/__fixtures__/selftest.ts';
import type { GoldenIds, GoldenRow } from './__fixtures__/agents-golden.ts';
import { agentTreeOf, foldAgents } from './agents-view.ts';

/**
 * Какая модель стоит у узла субагента, когда ходов несколько: ответившая на ПОСЛЕДНЕМ ходу
 * (`calls.ts`: каждый ход перезаписывает). Справка («Задачи ядра», «Чат») и комментарий
 * `coreAgents.ts` называют именно это; тест держит текст и код вместе.
 */

const IDS: GoldenIds = {
  taskId: '01900000-0000-7000-8000-000000000000',
  stepId: '01900000-0000-7000-8000-0000000000c1',
  unitId: '01900000-0000-7000-8000-0000000000e1',
  sessionId: '01900000-0000-7000-8000-0000000000d1',
};
const SUB = 'toolu_latest_sub';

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

const spawned = (asked: string | null, background = false): GoldenRow => ({
  kind: 'agent.spawned',
  sessionId: IDS.sessionId,
  data: {
    sessionId: IDS.sessionId,
    toolUseId: SUB,
    parentToolUseId: null,
    cliTaskId: 'cli-latest-sub',
    kind: 'subagent',
    subagentType: 'general-purpose',
    model: asked,
    effort: null,
    background,
    depth: 1,
    briefExcerpt: 'brief',
  },
});

const usage = (messageId: string, model: string, remainder = false): GoldenRow => ({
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
    subagent: true,
    parentSessionId: null,
    remainder,
    parentToolUseId: SUB,
  },
});

const subModel = (rows: GoldenRow[]) =>
  agentTreeOf(foldAgents(IDS.taskId, journalLines([...head, ...rows]))).nodes.find(
    (n) => n.nodeId === SUB,
  )?.model;

describe('agents view: with several turns the node shows the model of the latest one', () => {
  it('sonnet then opus on a live node: opus', () => {
    const rows = [
      spawned(null),
      usage('msg_1', 'claude-sonnet-5-5'),
      usage('msg_2', 'claude-opus-5-5'),
    ];
    expect(subModel(rows)).toBe('claude-opus-5-5');
  });

  it('spend that arrived before the spawn line: the latest turn wins there too', () => {
    const rows = [
      usage('msg_1', 'claude-sonnet-5-5'),
      usage('msg_2', 'claude-opus-5-5'),
      spawned(null),
    ];
    expect(subModel(rows)).toBe('claude-opus-5-5');
  });

  it('a call that named a model shows it before the first turn, the first turn replaces it', () => {
    expect(subModel([spawned('opus')])).toBe('opus');
    expect(subModel([spawned('opus'), usage('msg_1', 'claude-sonnet-5-5')])).toBe(
      'claude-sonnet-5-5',
    );
  });

  it('F-62 r3: a later turn without a model name (`unknown`) or a remainder row after a named turn keeps the named model', () => {
    const named = [spawned(null), usage('msg_1', 'claude-opus-5-5')];
    expect(subModel([...named, usage('msg_2', 'unknown')])).toBe('claude-opus-5-5');
    expect(subModel([...named, usage('msg_2', 'claude-sonnet-5-5', true)])).toBe('claude-opus-5-5');
  });

  it('F-62 r3: a background node shows the latest turn too, an `unknown` turn after it changes nothing', () => {
    const rows = [
      spawned(null, true),
      usage('msg_1', 'claude-sonnet-5-5'),
      usage('msg_2', 'claude-opus-5-5'),
    ];
    expect(subModel(rows)).toBe('claude-opus-5-5');
    expect(subModel([...rows, usage('msg_3', 'unknown')])).toBe('claude-opus-5-5');
  });
});
