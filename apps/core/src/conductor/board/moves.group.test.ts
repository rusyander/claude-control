import { boardEntrySchema, type BoardEntry } from '@agentdeck/contracts/core/board';
import { describe, expect, it } from 'vitest';
import { newId } from '../../lib/ids/uuidv7.ts';
import { groupIdOf } from '../intake/group.ts';
import { allowedMoves, applyMove } from './moves.ts';
import { entryCard } from './stage.ts';
import type { BoardFile } from './store.types.ts';

/**
 * Ходы человека `group` и `ungroup` (P231): записи остаются отдельными, получают общий `group`; запись
 * другой группы, пункт группы, запись вне «Входящих» и очереди и неизвестная запись — отказ, файл не
 * тронут; номер группы цели переживает второй ход; сложение (`merge`) не уносит чужую группу.
 */

const DIGEST = 'a'.repeat(64);
function ticket(key: string, over: Partial<BoardEntry> = {}): BoardEntry {
  return {
    entryId: newId(),
    state: 'inbox',
    rank: 0,
    stop: 'mr',
    preset: 'tracker-ticket',
    source: {
      kind: 'tracker',
      system: 'jira-main',
      key,
      url: `https://tracker.example.com/browse/${key}`,
      title: key,
    },
    launch: {
      kind: 'fields',
      fields: {
        title: key,
        request: `${key} body`,
        source: {
          kind: 'tracker',
          key,
          title: key,
          body: `${key} body`,
          fetchedAt: 1,
          digest: DIGEST,
        },
      },
    },
    digest: DIGEST,
    createdAt: 1,
    ...over,
  };
}
const fileOf = (...entries: BoardEntry[]): BoardFile => ({ v: 1, entries, moves: [] });
const group = (entryId: string, entryIds: string[], cmdId = newId()) => ({
  cmdId,
  entryId,
  to: 'group' as const,
  entryIds,
});
const ungroup = (entryId: string) => ({ cmdId: newId(), entryId, to: 'ungroup' as const });

describe('board move group, P231', () => {
  it('gives the target and the named entries one group derived from the move key; entries stay separate', () => {
    const a = ticket('PROJ-1');
    const b = ticket('PROJ-2');
    const c = ticket('PROJ-3', { state: 'queued', rank: 0 });
    const d = ticket('PROJ-4');
    const file = fileOf(a, b, c, d);
    const cmdId = newId();
    expect(applyMove(file, group(a.entryId, [b.entryId, c.entryId], cmdId), 5)).toEqual({
      ok: true,
    });
    const id = groupIdOf(cmdId);
    expect(file.entries.map((e) => e.group)).toEqual([id, id, id, undefined]);
    expect(file.entries).toHaveLength(4);
    expect(file.entries.map((e) => e.state)).toEqual(['inbox', 'inbox', 'queued', 'inbox']);
    // Запись остаётся годной схеме хранилища, а карточка несёт группу.
    expect(boardEntrySchema.safeParse(file.entries[0]).success).toBe(true);
    expect(entryCard(file.entries[1]!)?.groupId).toBe(id);
    expect(entryCard(d)?.groupId).toBeUndefined();
  });

  it('a second group move keeps the target group id and adds the newcomer to it', () => {
    const a = ticket('PROJ-1');
    const b = ticket('PROJ-2');
    const c = ticket('PROJ-3');
    const file = fileOf(a, b, c);
    const first = newId();
    applyMove(file, group(a.entryId, [b.entryId], first), 5);
    expect(applyMove(file, group(a.entryId, [c.entryId, b.entryId]), 6)).toEqual({ ok: true });
    expect(new Set(file.entries.map((e) => e.group))).toEqual(new Set([groupIdOf(first)]));
  });

  it('refuses an entry that sits in another group and leaves every entry untouched', () => {
    const a = ticket('PROJ-1');
    const b = ticket('PROJ-2');
    const c = ticket('PROJ-3');
    const d = ticket('PROJ-4');
    const file = fileOf(a, b, c, d);
    applyMove(file, group(a.entryId, [b.entryId]), 5);
    const before = structuredClone(file.entries);
    const got = applyMove(file, group(c.entryId, [d.entryId, a.entryId]), 6);
    expect(got).toMatchObject({ ok: false, status: 409, code: 'move-not-allowed' });
    expect((got as { reason: string }).reason).toMatch(/another group; ungroup it first/);
    expect(file.entries).toEqual(before);
  });

  it('refuses a group of items, a rejected or started entry, an unknown entry and an empty list', () => {
    const items = ticket('PROJ-1', {
      source: { kind: 'tracker', system: 'jira-main', key: 'G', title: 'G' },
      launch: {
        kind: 'fields',
        fields: {
          title: 'G',
          request: 'g',
          sources: [
            {
              kind: 'group-item',
              key: 'i1',
              title: 'i1',
              body: 'one',
              fetchedAt: 1,
              digest: DIGEST,
            },
          ] as never,
        },
      },
    });
    const plain = ticket('PROJ-2');
    const rejected = ticket('PROJ-3', { state: 'rejected' });
    const started = ticket('PROJ-4', { state: 'started', taskId: newId() });
    const file = fileOf(items, plain, rejected, started);
    const before = structuredClone(file.entries);
    for (const other of [items, rejected, started]) {
      const got = applyMove(file, group(plain.entryId, [other.entryId]), 5);
      expect(got.ok).toBe(false);
      expect(file.entries).toEqual(before);
    }
    expect(applyMove(file, group(plain.entryId, [newId()]), 5)).toMatchObject({
      ok: false,
      status: 404,
      code: 'unknown-card',
    });
    expect(
      (applyMove(file, group(items.entryId, [plain.entryId]), 5) as { reason: string }).reason,
    ).toMatch(/already a group of items/);
    expect(applyMove(file, { cmdId: newId(), entryId: plain.entryId, to: 'group' }, 5).ok).toBe(
      false,
    );
    expect(file.entries).toEqual(before);
  });

  it('ungroup removes the group from one entry only, and only an entry in a group offers it', () => {
    const a = ticket('PROJ-1');
    const b = ticket('PROJ-2');
    const file = fileOf(a, b);
    expect(allowedMoves(a)).not.toContain('ungroup');
    expect(allowedMoves(a)).toContain('group');
    applyMove(file, group(a.entryId, [b.entryId]), 5);
    expect(allowedMoves(a)).toContain('ungroup');
    expect(applyMove(file, ungroup(a.entryId), 6)).toEqual({ ok: true });
    expect(a.group).toBeUndefined();
    expect(b.group).toBeDefined();
    expect(allowedMoves(a)).not.toContain('ungroup');
    // Без группы ход ничего не значит — отказ, а не тихое «ничего».
    expect(applyMove(file, ungroup(a.entryId), 7)).toMatchObject({ ok: false, status: 409 });
  });

  it('merge refuses a folded entry from another group and keeps the target group', () => {
    const a = ticket('PROJ-1');
    const b = ticket('PROJ-2');
    const c = ticket('PROJ-3');
    const d = ticket('PROJ-4');
    const file = fileOf(a, b, c, d);
    applyMove(file, group(a.entryId, [b.entryId]), 5);
    const merge = (target: BoardEntry, ids: string[]) =>
      applyMove(file, { cmdId: newId(), entryId: target.entryId, to: 'merge', entryIds: ids }, 6);
    expect(merge(c, [a.entryId])).toMatchObject({ ok: false, status: 409 });
    expect(file.entries).toHaveLength(4);
    expect(merge(a, [b.entryId])).toEqual({ ok: true });
    expect(merge(a, [d.entryId])).toEqual({ ok: true });
    expect(file.entries.map((e) => e.entryId)).toEqual([a.entryId, c.entryId]);
    expect(a.group).toBeDefined();
  });
});
