import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { BoardEntry } from '@agentdeck/contracts/core/board';
import type { ReviewModePin } from '@agentdeck/contracts/review-mode';
import { newId } from '../../lib/ids/uuidv7.ts';
import {
  fieldsDraft,
  startBoardStand,
  type BoardStand,
} from '../../bootstrap/__fixtures__/board-stand.ts';
import { testEnv } from '../split/__fixtures__/split-stand.ts';
import { startEntry } from './start.ts';

/**
 * Режим ревью записи доски на настоящем старте (S3, D2/R2): `startEntry` — тот путь, которым доска
 * создаёт задачу; слово режима в тексте записи из Telegram закрепляется в `task.created` как слова
 * человека, тикет трекера с тем же текстом не закрепляет ничего (режим — по настройке). Настоящие
 * оценка, реестр и git стенда доски.
 */

const stands: BoardStand[] = [];
afterEach(async () => {
  for (const s of stands.splice(0)) await s.close();
});

function entryOf(repo: string, source: BoardEntry['source'], request: string): BoardEntry {
  const at = Date.now();
  const draft = fieldsDraft(repo, 'Fix the bug');
  if (draft.launch.kind !== 'fields') throw new Error('fields launch expected');
  return {
    entryId: newId(),
    state: 'starting',
    rank: 0,
    stop: 'mr',
    preset: 'feature',
    source,
    launch: { ...draft.launch, fields: { ...draft.launch.fields, request } },
    proof: { kind: 'human', cmdId: newId(), at },
    cmdId: newId(),
    createdAt: at,
    startedAt: at,
  };
}

describe('board start: the review mode pin on the real start road', () => {
  it('a Telegram entry pins its mode word in task.created; a tracker entry with the same text pins the setting', async () => {
    const pins: Record<string, ReviewModePin | undefined> = {};
    const b = await startBoardStand({
      seed: async ({ s, repo }) => {
        const env = testEnv(join(s.layout.root, 'start-scenarios'));
        const deps = { registry: s.registry, layout: s.layout, split: () => env };
        const text = 'почини баг и сделай строгое ревью';
        const sources: Record<string, BoardEntry['source']> = {
          telegram: { kind: 'telegram', key: 'tg:1:2', title: 'by hand' },
          tracker: { kind: 'tracker', key: 'PROJ-7', title: 'ticket' },
        };
        for (const [name, source] of Object.entries(sources)) {
          const out = await startEntry(entryOf(repo, source, text), deps);
          if (!('taskId' in out)) throw new Error(`${name} start refused: ${out.refused}`);
          pins[name] = s.registry.view(out.taskId)?.created?.reviewMode;
        }
      },
    });
    stands.push(b);
    expect(pins.telegram).toEqual({ mode: 'strict', source: 'words', word: 'строгое' });
    expect(pins.tracker?.source).not.toBe('words');
    expect(pins.tracker?.mode).toBe('mixed');
  });
});
