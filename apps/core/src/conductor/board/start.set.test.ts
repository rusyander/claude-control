import type { BoardEntry } from '@agentdeck/contracts/core/board';
import type { LeadSection } from '@agentdeck/contracts/core/lead';
import { describe, expect, it, vi } from 'vitest';
import { newId } from '../../lib/ids/uuidv7.ts';
import type { CreateSeed } from '../estimate/estimate.types.ts';
import { startEntry, type StartDeps } from './start.ts';

/**
 * Старт записи доски (F-63): запись, стартующая задачу ведущего, несёт `boardEntry` поверх посева
 * приёма, но набор задачи доходит до него: слияние закрепляется по набору, как у задачи из формы.
 */

const captured: { seed?: CreateSeed } = {};

vi.mock('../estimate/estimate.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../estimate/estimate.ts')>()),
  estimateTask: vi.fn(
    async (_body: unknown, _registry: unknown, _env: unknown, seed: CreateSeed) => {
      captured.seed = seed;
      return { status: 200, reply: { taskId: 'task-1' } };
    },
  ),
}));

const section = {
  defaults: { fusion: { enabled: true, planners: [{ adapter: 'qwen' }] } },
} as unknown as LeadSection;
vi.mock('../classify/flow.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../classify/flow.ts')>()),
  leadConfigOf: () => ({ section }),
}));

const D = {
  adapter: 'claude',
  route: { kind: 'cli-login' as const, id: 'cli-login:claude' },
  modelPattern: '*',
};

const entry: BoardEntry = {
  entryId: newId(),
  state: 'starting',
  rank: 0,
  stop: 'mr',
  preset: 'feature',
  source: { kind: 'telegram', key: 'tg:1:2', title: 'by hand' },
  launch: {
    kind: 'fields',
    fields: {
      request: 'do the thing',
      repos: [{ path: 'C:/repos/app', baseRef: null }],
      scenario: { id: 'lead', version: 2 },
    },
  },
  proof: { kind: 'human', cmdId: newId(), at: 1 },
  cmdId: newId(),
  createdAt: 1,
} as unknown as BoardEntry;

const deps = {
  registry: { mask: (text: string) => ({ text }) },
  layout: { config: 'unused' },
  split: () => ({}),
} as unknown as StartDeps;

describe('board start: the task set reaches the intake seed (F-63)', () => {
  it('no planner in the set: the entry pins no fusion, and still carries its board entry', async () => {
    expect(await startEntry(entry, deps)).toEqual({ taskId: 'task-1' });
    const created = captured.seed?.created?.([{ repoKey: 'r1' } as never], {
      routes: [D],
      defaultAdapter: 'claude',
    });
    expect(created?.boardEntry).toMatchObject({ source: 'telegram', stop: 'mr' });
    expect(created?.lead?.fusion).toBeUndefined();
  });

  it('a planner in the set: the entry pins the fusion', async () => {
    await startEntry(entry, deps);
    const created = captured.seed?.created?.([{ repoKey: 'r1' } as never], {
      routes: [
        D,
        {
          adapter: 'qwen',
          route: { kind: 'cli-login' as const, id: 'cli-login:qwen' },
          modelPattern: '*',
          roles: ['plan' as const],
        },
      ],
      defaultAdapter: 'claude',
    });
    expect(created?.lead?.fusion).toBe(true);
  });
});
