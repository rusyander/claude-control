import type { BoardEntry } from '@agentdeck/contracts/core/board';
import { REVIEW_LINK_PRESET } from '@agentdeck/contracts/core/review-link';
import { describe, expect, it } from 'vitest';
import { newId } from '../../lib/ids/uuidv7.ts';
import { startEntry, type StartDeps } from './start.ts';

/**
 * Старт записи-ссылки на MR, связанной ходом `group` (P231): ревью по ссылке получает `groupId` записи
 * рядом с её `boardEntry`; запись без группы его не несёт.
 */

function linkEntry(over: Partial<BoardEntry> = {}): BoardEntry {
  return {
    entryId: newId(),
    state: 'starting',
    rank: 0,
    stop: 'mr',
    preset: REVIEW_LINK_PRESET,
    source: { kind: 'forge', key: 'g/app!5', title: 'MR five' },
    launch: {
      kind: 'link',
      mrUrl: 'https://forge.example.com/g/app/-/merge_requests/5',
      repo: 'C:/repos/app',
    },
    proof: { kind: 'human', cmdId: newId(), at: 1 },
    cmdId: newId(),
    createdAt: 1,
    ...over,
  };
}

async function openedExtra(entry: BoardEntry): Promise<Record<string, unknown>> {
  let got: Record<string, unknown> = {};
  const deps = {
    split: () => ({}) as never,
    openLink: async (_body: unknown, _env: unknown, extra: Record<string, unknown>) => {
      got = extra;
      return { status: 200, reply: { taskId: newId() } };
    },
  } as unknown as StartDeps;
  expect(await startEntry(entry, deps)).toMatchObject({ taskId: expect.any(String) });
  return got;
}

describe('start of an MR link entry in a group, P231', () => {
  it('hands the entry group to the review as groupId next to boardEntry', async () => {
    const extra = await openedExtra(linkEntry({ group: 'group-abc' }));
    expect(extra.groupId).toBe('group-abc');
    expect(extra.boardEntry).toMatchObject({ source: 'forge', stop: 'mr' });
  });

  it('carries no groupId for an entry outside a group', async () => {
    const extra = await openedExtra(linkEntry());
    expect('groupId' in extra).toBe(false);
  });
});
