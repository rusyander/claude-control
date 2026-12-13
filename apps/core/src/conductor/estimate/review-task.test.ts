import { describe, expect, it } from 'vitest';
import { reviewRequestOf, type ReviewTaskInput } from './review-task.ts';

/** Запрос задачи ревью по ссылке называет MR его заголовком; пустой заголовок — ветками MR. */

const input = (title: string): ReviewTaskInput => ({
  cmdId: 'c',
  repo: '/r',
  remote: 'origin',
  forge: 'gitlab',
  mr: {
    id: 'g-7',
    iid: 7,
    url: 'https://tracker.example.com/r/-/merge_requests/7',
    sourceBranch: 'feat/limit',
    targetBranch: 'main',
    title,
  },
});

describe('review-link request text', () => {
  it('names the MR by its title; a blank title falls back to the MR branches', () => {
    expect(reviewRequestOf(input('Add the transfer limit'))).toContain(
      '(!7, feat/limit → main) — «Add the transfer limit».',
    );
    expect(reviewRequestOf(input('  '))).toContain(
      '(!7, feat/limit → main) — «feat/limit → main».',
    );
  });
});
