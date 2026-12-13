import { describe, expect, it } from 'vitest';
import type { LeadSection } from '@agentdeck/contracts/core/lead';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { leadSettingsFor, pinnedLeadSection } from './flow.ts';

/**
 * Профиль проекта задачи, приколотый при создании (`task.created.lead.profile`): всё, что судит
 * настройку «как для этой задачи» (профиль, делегирование в ответе оценки), читает его, а не живой
 * профиль проекта — иначе строка оценки разошлась бы с прогоном. Свёртка задана ровно теми полями,
 * которые читает суд: репозитории и приколотый профиль.
 */

const stateOf = (repoKeys: string[], profile?: 'economy' | 'balanced' | 'max-quality') =>
  ({
    created: {
      repos: repoKeys.map((repoKey) => ({ repoKey })),
      ...(profile ? { lead: { profile } } : {}),
    },
  }) as unknown as TaskFoldState;

const SECTION: LeadSection = {
  defaults: { profile: 'balanced' },
  projects: { r1: { profile: 'economy' }, r2: { profile: 'economy' } },
};

describe('pinnedLeadSection', () => {
  it('lays the pinned profile over the profile of the first repository only, keeping the rest of the section', () => {
    const got = pinnedLeadSection(stateOf(['r1', 'r2'], 'max-quality'), SECTION);
    expect(got).toEqual({
      defaults: { profile: 'balanced' },
      projects: { r1: { profile: 'max-quality' }, r2: { profile: 'economy' } },
    });
    // Живая настройка не тронута: строка берётся копией, а не правкой на месте.
    expect(SECTION.projects?.r1?.profile).toBe('economy');
  });

  it('keeps the other settings of the project row and builds the row when the section has none', () => {
    const withRow: LeadSection = { projects: { r1: { profile: 'economy', parallelism: 3 } } };
    expect(pinnedLeadSection(stateOf(['r1'], 'balanced'), withRow)?.projects?.r1).toEqual({
      profile: 'balanced',
      parallelism: 3,
    });
    expect(pinnedLeadSection(stateOf(['r1'], 'balanced'), undefined)).toEqual({
      projects: { r1: { profile: 'balanced' } },
    });
  });

  it('returns the section itself when nothing is pinned, there is no repository, or no task', () => {
    expect(pinnedLeadSection(stateOf(['r1']), SECTION)).toBe(SECTION);
    // Без репозитория ключа проекта нет: приколотому профилю некуда лечь, строка `null` не пишется.
    expect(pinnedLeadSection(stateOf([], 'max-quality'), SECTION)).toBe(SECTION);
    expect(pinnedLeadSection(null, SECTION)).toBe(SECTION);
    expect(pinnedLeadSection(null, undefined)).toBeUndefined();
  });
});

describe('leadSettingsFor', () => {
  it('judges the task by its pinned profile, not by the live profile of its project', () => {
    const read = { section: SECTION };
    expect(leadSettingsFor(stateOf(['r1'], 'max-quality'), read).settings.profile).toBe(
      'max-quality',
    );
    expect(leadSettingsFor(stateOf(['r1']), read).settings.profile).toBe('economy');
    expect(leadSettingsFor(null, read).settings.profile).toBe('balanced');
  });
});
