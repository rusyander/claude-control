import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EstimateFields } from '@agentdeck/contracts/core/estimate';
import { JOURNAL_DATA_V1, type JournalLine } from '@agentdeck/contracts/core/journal';
import type { LeadSection } from '@agentdeck/contracts/core/lead';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CREATED, deps } from '../../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import { layoutOf } from '../../platform/core-home.ts';
import { estimateBody, gitRepo, testEnv, type TestEnv } from '../split/__fixtures__/split-stand.ts';
import { createTaskRegistry, type TaskRegistry } from '../tasks.ts';
import type { TierLadder } from '../../economy/tier.types.ts';
import { estimateTask } from './estimate.ts';
import { PLAN_FLOOR_SIGNAL, planFloorOfDetail, planFloorReply } from './plan-floor.ts';

/**
 * Закреплённый пол модели шага плана (P213, D2): настоящая оценка над временным git-репозиторием
 * пишет `task.created.planFloor` у КАЖДОЙ задачи — профиль, умолчания машины, правка проекта; ответ
 * оценки называет пол на каждом CLI задачи, только если в сценарии есть шаг плана.
 */

let root: string;
let registry: TaskRegistry;
let env: TestEnv;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'core-plan-floor-'));
  const layout = layoutOf(join(root, 'home'));
  registry = createTaskRegistry(layout.tasks, deps());
  env = testEnv(layout.scenarios);
});
afterAll(() => {
  registry.closeAll();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const withLead = (section: LeadSection | undefined): TestEnv => ({
  ...env,
  leadConfig: () => ({ section }),
});

const createdOf = (taskId: string) => {
  const { lines } = readJournalLines(join(registry.tasksDir, taskId), taskId);
  return (lines.find((l) => l.kind === 'task.created') as JournalLine<'task.created'>).data;
};

const floorSignals = (taskId: string) =>
  readJournalLines(join(registry.tasksDir, taskId), taskId).lines.filter(
    (l) => l.kind === 'signal' && (l as JournalLine<'signal'>).data.signal === PLAN_FLOOR_SIGNAL,
  );

async function created(repo: string, over: Partial<EstimateFields>, at: TestEnv = env) {
  const out = await estimateTask(
    estimateBody([repo], { scenario: { preset: 'review-only' }, ...over }),
    registry,
    at,
  );
  if (out.status === 422) throw new Error(out.problems.join('; '));
  return { reply: out.reply, created: createdOf(out.reply.taskId) };
}

describe('plan floor pin at task creation (P213)', () => {
  it('no lead port → standard from the profile, pinned even on a scenario without a lead', async () => {
    const got = await created(gitRepo(root, 'plain'), {});
    expect(got.created.planFloor).toEqual({ choice: 'standard', source: 'profile' });
  });

  it('precedence: profile < machine defaults < project patch', async () => {
    const repo = gitRepo(root, 'prec');
    const first = await created(repo, {}, withLead({ defaults: { planFloor: 'strongest' } }));
    expect(first.created.planFloor).toEqual({ choice: 'strongest', source: 'defaults' });
    const repoKey = first.created.repos[0]!.repoKey;
    const project = await created(
      repo,
      {},
      withLead({
        defaults: { planFloor: 'strongest' },
        projects: { [repoKey]: { profile: 'economy', planFloor: 'standard' } },
      }),
    );
    expect(project.created.planFloor).toEqual({ choice: 'standard', source: 'project' });
  });

  it('task.created parses with and without the pin; a foreign choice is refused', () => {
    const schema = JOURNAL_DATA_V1['task.created'];
    expect(schema.safeParse(CREATED).success).toBe(true);
    expect(
      schema.safeParse({ ...CREATED, planFloor: { choice: 'strongest', source: 'project' } })
        .success,
    ).toBe(true);
    expect(
      schema.safeParse({ ...CREATED, planFloor: { choice: 'max', source: 'project' } }).success,
    ).toBe(false);
  });
});

const LADDERS: Record<string, TierLadder> = {
  claude: {
    models: ['haiku', 'sonnet', 'opus'],
    efforts: ['low', 'medium', 'high', 'xhigh'],
    planFloor: { standard: 'opus', strongest: 'fable', effort: 'xhigh' },
  },
  codex: { models: ['gpt-mini', 'gpt'], efforts: ['low', 'high'] },
};

const route = (adapter: string) => ({
  adapter,
  route: { kind: 'stub' as const, id: `r-${adapter}` },
  modelPattern: '*',
});

describe('plan floor block of the estimate reply (P213)', () => {
  const STANDARD = { choice: 'standard', source: 'profile' } as const;

  it('no plan-role step → no block; a split step is a plan step too', () => {
    expect(planFloorReply(STANDARD, ['work', 'review', 'report'], ['claude'], LADDERS)).toBeNull();
    expect(planFloorReply(STANDARD, ['split'], ['claude'], LADDERS)?.floors).toEqual([
      { adapter: 'claude', model: 'opus', effort: 'xhigh' },
    ]);
  });

  it('one floor per distinct CLI in first-seen order; no ladder or no floor → CLI default', () => {
    const block = planFloorReply(
      { choice: 'strongest', source: 'project' },
      ['plan', 'work'],
      ['codex', 'claude', 'codex', 'aider'],
      LADDERS,
    );
    expect(block).toEqual({
      choice: 'strongest',
      source: 'project',
      floors: [
        { adapter: 'codex', model: null, effort: null },
        { adapter: 'claude', model: 'fable', effort: 'xhigh' },
        { adapter: 'aider', model: null, effort: null },
      ],
    });
  });

  it('the journal detail reads back; a broken or foreign detail gives no block', () => {
    const block = planFloorReply(STANDARD, ['plan'], ['claude'], LADDERS);
    expect(planFloorOfDetail(JSON.stringify(block))).toEqual(block);
    expect(planFloorOfDetail('{not json')).toBeUndefined();
    expect(planFloorOfDetail(JSON.stringify({ choice: 'standard' }))).toBeUndefined();
    expect(planFloorOfDetail(JSON.stringify({ choice: 1, floors: [] }))).toBeUndefined();
  });

  const withFloor = (section?: LeadSection): TestEnv => ({
    ...env,
    leadConfig: () => ({ section }),
    allowedRoutes: () => ({ routes: [route('claude'), route('codex')], level: 2 }),
    ladders: () => LADDERS,
  });

  it('a lead task answers the block, journals it once, and a replay of the cmdId answers the same', async () => {
    const repo = gitRepo(root, 'reply');
    const body = estimateBody([repo], { scenario: { preset: 'lead' } });
    const first = await estimateTask(
      body,
      registry,
      withFloor({ defaults: { planFloor: 'strongest' } }),
    );
    if (first.status === 422) throw new Error(first.problems.join('; '));
    const expected = {
      choice: 'strongest',
      source: 'defaults',
      floors: [
        { adapter: 'claude', model: 'fable', effort: 'xhigh' },
        { adapter: 'codex', model: null, effort: null },
      ],
    };
    expect(first.reply.planFloor).toEqual(expected);
    expect(floorSignals(first.reply.taskId)).toHaveLength(1);
    // Повтор под другими лестницами и настройками отвечает записанным блоком, а не пересчётом.
    const again = await estimateTask(body, registry, { ...withFloor(), ladders: () => ({}) });
    if (again.status === 422) throw new Error(again.problems.join('; '));
    expect(again.status).toBe(200);
    expect(again.reply.replayed).toBe(true);
    expect(again.reply.planFloor).toEqual(expected);
  });

  it('a chat task and a scenario without a plan step answer no block', async () => {
    const repo = gitRepo(root, 'none');
    for (const preset of ['chat', 'review-only'] as const) {
      const out = await estimateTask(
        estimateBody([repo], { scenario: { preset } }),
        registry,
        withFloor(),
      );
      if (out.status === 422) throw new Error(out.problems.join('; '));
      expect(out.reply.planFloor, preset).toBeUndefined();
      expect(floorSignals(out.reply.taskId), preset).toHaveLength(0);
    }
  });
});
