import { estimateFieldsSchema } from '@agentdeck/contracts/core/estimate';
import { JOURNAL_DATA_V1 } from '@agentdeck/contracts/core/journal';
import { reviewLinkBodySchema } from '@agentdeck/contracts/core/review-link';
import { describe, expect, it } from 'vitest';

/**
 * Поля режима ревью в договорах (S2): запуск называет только форму или слова, у слов есть само
 * слово; журнал несёт закреплённый режим и метку запуска субагента, старые строки читаются.
 */

const FIELDS = {
  title: 't',
  request: 'сделай строгое ревью',
  repos: [{ path: 'C:/work/p', baseRef: null }],
  scenario: { preset: 'review-only' },
  launchPolicy: 'confirm',
  ciWait: false,
};

const fieldsWith = (reviewMode: unknown) =>
  estimateFieldsSchema.safeParse({ ...FIELDS, reviewMode }).success;

describe('review mode contract fields', () => {
  it('estimate fields: no claim, form, words with its word pass', () => {
    expect(estimateFieldsSchema.safeParse(FIELDS).success).toBe(true);
    expect(fieldsWith({ mode: 'fast', source: 'form' })).toBe(true);
    expect(fieldsWith({ mode: 'strict', source: 'words', word: 'строгое' })).toBe(true);
  });

  it('estimate fields: words without the word, a lower source, an unknown mode are refused', () => {
    expect(fieldsWith({ mode: 'strict', source: 'words' })).toBe(false);
    expect(fieldsWith({ mode: 'strict', source: 'project' })).toBe(false);
    expect(fieldsWith({ mode: 'deep', source: 'form' })).toBe(false);
    expect(fieldsWith({ mode: 'strict', source: 'words', word: '' })).toBe(false);
  });

  it('task.created: the pin with any of the five sources; an old line without it parses', () => {
    const created = JOURNAL_DATA_V1['task.created'];
    const base = created.safeParse({}).error?.issues.length ?? 0;
    const issues = (reviewMode: unknown) =>
      (created.safeParse({ reviewMode }).error?.issues ?? []).filter(
        (i) => i.path[0] === 'reviewMode',
      );
    for (const source of ['form', 'words', 'project', 'defaults', 'profile'])
      expect(issues({ mode: 'mixed', source })).toEqual([]);
    expect(issues({ mode: 'mixed', source: 'chat' })).not.toEqual([]);
    expect(issues({ mode: 'mixed', source: 'form', extra: 1 })).not.toEqual([]);
    // Без поля — ни одной жалобы на reviewMode среди прочих недостающих полей.
    expect(
      (created.safeParse({}).error?.issues ?? []).some((i) => i.path[0] === 'reviewMode'),
    ).toBe(false);
    expect(base).toBeGreaterThan(0);
  });

  it('agent.spawned: label optional and nullable, capped at 200', () => {
    const spawned = JOURNAL_DATA_V1['agent.spawned'];
    const line = {
      sessionId: '01a1c962-7a25-7000-9fe9-de6d8f12aaf6',
      toolUseId: 'tu1',
      parentToolUseId: null,
      cliTaskId: 'c1',
      kind: 'subagent',
      subagentType: 'lane-high',
      model: 'sonnet',
      effort: null,
      background: true,
      depth: 1,
      briefExcerpt: null,
    };
    expect(spawned.safeParse(line).success).toBe(true);
    expect(spawned.safeParse({ ...line, label: null }).success).toBe(true);
    expect(spawned.safeParse({ ...line, label: 'deep-review r1 lane Z1' }).success).toBe(true);
    expect(spawned.safeParse({ ...line, label: 'x'.repeat(201) }).success).toBe(false);
  });

  it('review link: mode optional, only the three', () => {
    const body = (mode?: string) => ({
      cmdId: '01a1c962-7a25-7000-9fe9-de6d8f12aaf6',
      fields: { url: 'https://x/mr/1', repo: 'C:/work/p', ...(mode ? { mode } : {}) },
      proof: { kind: 'none' },
    });
    const modeIssues = (mode?: string) =>
      (reviewLinkBodySchema.safeParse(body(mode)).error?.issues ?? []).filter(
        (i) => i.path.join('.') === 'fields.mode',
      );
    expect(modeIssues()).toEqual([]);
    expect(modeIssues('strict')).toEqual([]);
    expect(modeIssues('deep')).not.toEqual([]);
  });
});
