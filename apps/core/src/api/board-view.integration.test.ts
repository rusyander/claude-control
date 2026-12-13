import { afterEach, describe, expect, it } from 'vitest';
import type { BoardReply } from '@agentdeck/contracts/core/board';
import {
  fieldsDraft,
  startBoardStand,
  type BoardStand,
} from '../bootstrap/__fixtures__/board-stand.ts';

/**
 * Вид доски панели `GET /v1/board?view=cards` (план board-ux §3.9 a) через настоящий API ядра:
 * карточки, пределы и подсказки те же, что у полного ответа, а записей с телами снимков нет;
 * без параметра и с чужим значением — полный ответ, как раньше (ассистент панели читает записи).
 */

const stands: BoardStand[] = [];
afterEach(async () => {
  for (const s of stands.splice(0)) await s.close();
});

describe('board view=cards, board-ux §3.9 a', () => {
  it('view=cards drops entries and keeps cards and limits byte-for-byte; no view or another view → full reply', async () => {
    const b = await startBoardStand();
    stands.push(b);
    await b.setBoard({ paused: true });
    const made = await b.entries('inbox', [
      fieldsDraft(b.repo, 'Export button'),
      fieldsDraft(b.repo, 'Second'),
    ]);
    expect(made.status).toBe(200);

    const full = (await (await b.s.get('/v1/board')).json()) as BoardReply;
    expect(full.entries).toHaveLength(2);
    const res = await b.s.get('/v1/board?view=cards');
    expect(res.status).toBe(200);
    const slim = (await res.json()) as Partial<BoardReply>;
    expect('entries' in slim).toBe(false);
    expect(slim.cards).toEqual(full.cards);
    expect(slim.limits).toEqual(full.limits);
    // Стенд держит и свою задачу; записи «Входящих» — обе на месте.
    expect(slim.cards?.filter((c) => c.column === 'inbox').map((c) => c.title)).toEqual([
      'Export button',
      'Second',
    ]);

    const other = (await (await b.s.get('/v1/board?view=full')).json()) as BoardReply;
    expect(other.entries).toHaveLength(2);
  });
});
