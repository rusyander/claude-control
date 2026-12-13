import type { JournalDataV1 } from '@agentdeck/contracts/core/journal';
import { leadSectionSchema } from '@agentdeck/contracts/core/lead';
import { resolveLeadSettings } from '@agentdeck/contracts/core/lead-resolve';
import { REVIEW_MODES, reviewModeTag } from '@agentdeck/contracts/review-mode';
import { describe, expect, it } from 'vitest';
import { briefWithReviewMode, reviewModeFor } from './review-mode.ts';

/**
 * Режим ревью в брифе сессии (S4, D4): шаг ревью получает строку всегда, прочие шаги и чат — только
 * не смешанный режим; закрепление задачи главнее настройки, чат читает настройку живой.
 */

const BRIEF = 'Do the step.';

const stateWith = (reviewMode?: JournalDataV1['task.created']['reviewMode']) => ({
  created: {
    repos: [{ repoKey: 'p-1', path: 'C:/work/p', baseRef: 'a'.repeat(40) }],
    ...(reviewMode ? { reviewMode } : {}),
  } as unknown as JournalDataV1['task.created'],
});

describe('review mode in the session brief', () => {
  it.each(REVIEW_MODES.map((m) => [m]))('a review step always carries the line: %s', (mode) => {
    const got = briefWithReviewMode(BRIEF, mode, 'review');
    expect(got.startsWith(`${BRIEF}\n\n`)).toBe(true);
    expect(got).toContain(reviewModeTag(mode));
  });

  it('work and chat in mixed get no line; strict and fast reach them', () => {
    expect(briefWithReviewMode(BRIEF, 'mixed', 'work')).toBe(BRIEF);
    expect(briefWithReviewMode(BRIEF, 'mixed', 'chat')).toBe(BRIEF);
    expect(briefWithReviewMode(BRIEF, 'mixed', undefined)).toBe(BRIEF);
    expect(briefWithReviewMode(BRIEF, 'strict', 'work')).toContain(reviewModeTag('strict'));
    expect(briefWithReviewMode(BRIEF, 'fast', 'chat')).toContain(reviewModeTag('fast'));
    expect(briefWithReviewMode('', 'fast', 'chat')).toBe(
      briefWithReviewMode('x', 'fast', 'chat').slice('x\n\n'.length),
    );
  });

  it('the task pin decides a task step; the live setting does not move it', () => {
    const section = leadSectionSchema.parse({ defaults: { reviewMode: 'fast' } });
    const pinned = stateWith({ mode: 'strict', source: 'profile' });
    expect(reviewModeFor(pinned, 'review', section)).toBe('strict');
    expect(reviewModeFor(pinned, 'work', section)).toBe('strict');
  });

  it('chat: a human choice holds, a setting-made pin is re-read live', () => {
    const section = leadSectionSchema.parse({ defaults: { reviewMode: 'fast' } });
    expect(reviewModeFor(stateWith({ mode: 'mixed', source: 'profile' }), 'chat', section)).toBe(
      'fast',
    );
    expect(
      reviewModeFor(
        stateWith({ mode: 'strict', source: 'words', word: 'строгое' }),
        'chat',
        section,
      ),
    ).toBe('strict');
    expect(reviewModeFor(stateWith({ mode: 'mixed', source: 'form' }), 'chat', section)).toBe(
      'mixed',
    );
  });

  it('no pin (a task from before the mode): the setting, project row first; nothing → mixed', () => {
    const section = leadSectionSchema.parse({
      defaults: { reviewMode: 'fast' },
      projects: { 'p-1': { reviewMode: 'strict' } },
    });
    expect(reviewModeFor(stateWith(), 'review', section)).toBe('strict');
    expect(reviewModeFor(null, 'review', section)).toBe('fast');
    expect(reviewModeFor(null, 'review', undefined)).toBe('mixed');
  });

  it('the mode never moves the review role row that decides the session tier', () => {
    const rows = REVIEW_MODES.map(
      (reviewMode) =>
        resolveLeadSettings({
          section: leadSectionSchema.parse({ defaults: { reviewMode } }),
          repoKey: null,
          machine: {},
        }).settings.roles.review,
    );
    expect(rows[1]).toEqual(rows[0]);
    expect(rows[2]).toEqual(rows[0]);
  });
});
