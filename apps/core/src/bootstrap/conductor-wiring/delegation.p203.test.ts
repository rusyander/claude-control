import { delegationOf } from '@agentdeck/contracts/core/lead-resolve';
import type { LeadSection } from '@agentdeck/contracts/core/lead';
import { describe, expect, it } from 'vitest';
import { launchSet } from '../../conductor/run/__fixtures__/delegation-lanes.ts';

/**
 * P203 (этап 18, §3.3/§3.11): делегирование включает только человек на уровне 2, и только он
 * его выключает. Нигде не записано — выключено; запись проекта целиком перекрывает запись машины;
 * профиль «Максимум качества» держит его выключенным и называет причину; файлы репозитория
 * (уровень 4) не участвуют вовсе — у `delegationOf` нет входа для них, а набор запуска их
 * расширением не принимает (см. P199). Выключенное делегирование не читает и свои разрешения.
 */

const ON = { enabled: true, implement: false, allow: [], capabilities: [], keepDraft: false };
const OFF = { ...ON, enabled: false };
const GRANT = [{ adapter: 'qwen', roles: ['mechanical'] }];
const section = (s: unknown): LeadSection => s as LeadSection;

describe('stage 18 P203: effective delegation is the human writing at level 2, nothing else', () => {
  it('nothing written: off, from the profile, not forced', () => {
    for (const s of [
      undefined,
      section({}),
      section({ defaults: {} }),
      section({ projects: {} }),
    ]) {
      expect(delegationOf({ section: s, repoKey: 'r1' })).toMatchObject({
        delegation: { enabled: false },
        source: 'profile',
        forcedOff: null,
      });
    }
  });

  it('defaults written: they act for every project that writes nothing, named «defaults»', () => {
    const s = section({ defaults: { delegation: ON } });
    expect(delegationOf({ section: s, repoKey: 'r1' })).toMatchObject({
      delegation: { enabled: true },
      source: 'defaults',
    });
    expect(delegationOf({ section: s, repoKey: null })).toMatchObject({ source: 'defaults' });
  });

  it('the project row replaces the machine row whole, in both directions', () => {
    const on = section({ defaults: { delegation: OFF }, projects: { r1: { delegation: ON } } });
    expect(delegationOf({ section: on, repoKey: 'r1' })).toMatchObject({
      delegation: { enabled: true },
      source: 'project',
    });
    // Другой проект машинной записи не наследует чужую.
    expect(delegationOf({ section: on, repoKey: 'r2' })).toMatchObject({
      delegation: { enabled: false },
      source: 'defaults',
    });
    const off = section({ defaults: { delegation: ON }, projects: { r1: { delegation: OFF } } });
    expect(delegationOf({ section: off, repoKey: 'r1' })).toMatchObject({
      delegation: { enabled: false },
      source: 'project',
    });
    // Без репозитория проектные строки не читаются.
    expect(delegationOf({ section: off, repoKey: null })).toMatchObject({
      delegation: { enabled: true },
      source: 'defaults',
    });
  });

  it('max-quality keeps it off wherever the profile is written, and names why; a written «off» is not «forced»', () => {
    const inDefaults = section({ defaults: { profile: 'max-quality', delegation: ON } });
    const inProject = section({
      defaults: { delegation: ON },
      projects: { r1: { profile: 'max-quality' } },
    });
    for (const s of [inDefaults, inProject]) {
      const got = delegationOf({ section: s, repoKey: 'r1' });
      expect(got.delegation.enabled).toBe(false);
      expect(got.forcedOff).toContain('max-quality');
    }
    const written = delegationOf({
      section: section({ defaults: { profile: 'max-quality', delegation: OFF } }),
      repoKey: 'r1',
    });
    expect(written).toMatchObject({ delegation: { enabled: false }, forcedOff: null });
  });

  it('F-200 profile × source: a project switch ON under a machine max-quality profile stays off; a project profile below max-quality over a max-quality machine lifts the block', () => {
    const projectOn = delegationOf({
      section: section({
        defaults: { profile: 'max-quality' },
        projects: { r1: { delegation: ON } },
      }),
      repoKey: 'r1',
    });
    expect(projectOn.delegation.enabled).toBe(false);
    expect(projectOn.forcedOff).toContain('max-quality');
    const lifted = delegationOf({
      section: section({
        defaults: { profile: 'max-quality', delegation: ON },
        projects: { r1: { profile: 'balanced' } },
      }),
      repoKey: 'r1',
    });
    expect(lifted.delegation.enabled).toBe(true);
    expect(lifted.forcedOff).toBeNull();
  });

  it('what the set of a launch receives follows the effective value: no grant is read while it is off', () => {
    const grants = (s: LeadSection, repoKey: string | null) => {
      const { delegation } = delegationOf({ section: s, repoKey });
      const set = launchSet({ ...delegation, allow: GRANT });
      if (set.kind !== 'set') throw new Error(set.reasons.join('; '));
      return set.allowedRoutes.find((r) => r.adapter === 'qwen')?.roles;
    };
    expect(grants(section({ defaults: { delegation: ON } }), 'r1')).toEqual([
      'mechanical',
      'cross-review',
    ]);
    expect(grants(section({}), 'r1')).toEqual(['cross-review']);
    expect(
      grants(
        section({ defaults: { delegation: ON }, projects: { r1: { delegation: OFF } } }),
        'r1',
      ),
    ).toEqual(['cross-review']);
    expect(grants(section({ defaults: { profile: 'max-quality', delegation: ON } }), 'r1')).toEqual(
      ['cross-review'],
    );
  });
});
