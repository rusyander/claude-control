import { describe, expect, it } from 'vitest';
import type { IntegrationConnection } from '@agentdeck/contracts';
import { pinOptions, withPin } from './linkPins';

const conn = (
  kind: IntegrationConnection['kind'],
  id: string,
  label = '',
  host = `${id}.example.com`,
) =>
  ({
    kind,
    id,
    label,
    host,
    primary: id === kind,
    enabled: true,
    hasToken: true,
    maskedToken: '',
    state: 'ok',
  }) as IntegrationConnection;

const missing = (id: string) => `${id} — удалено`;

describe('link pins (P207)', () => {
  it('a choice appears only with two connections of the field system; a removed pin stays visible', () => {
    const one = [conn('jira', 'jira'), conn('gitlab', 'gitlab')];
    expect(pinOptions(one, 'jiraConnection', undefined, missing)).toEqual([]);
    expect(pinOptions(one, 'jiraConnection', 'jira', missing)).toEqual([]);
    expect(pinOptions(one, 'jiraConnection', 'ops', missing)).toEqual([
      { value: 'jira', label: 'jira.example.com' },
      { value: 'ops', label: 'ops — удалено' },
    ]);

    const two = [
      conn('jira', 'jira'),
      conn('jira', 'ops', 'Ops'),
      conn('confluence', 'confluence'),
    ];
    expect(pinOptions(two, 'jiraConnection', undefined, missing)).toEqual([
      { value: 'jira', label: 'jira.example.com' },
      { value: 'ops', label: 'Ops' },
    ]);
    expect(pinOptions(two, 'confluenceConnection', undefined, missing)).toEqual([]);
  });

  it('forge pins list GitLab and GitHub together and name the system', () => {
    const forges = [conn('gitlab', 'gitlab', 'Work'), conn('github', 'github')];
    expect(pinOptions(forges, 'forgeConnection', undefined, missing)).toEqual([
      { value: 'gitlab', label: 'Work · GitLab' },
      { value: 'github', label: 'github.example.com · GitHub' },
    ]);
  });

  it('a pin change drops what was picked on the other site; same pin and the forge repo stay', () => {
    const link = {
      jiraIssueKey: 'PRJ-1',
      jiraIssueTitle: 'Эпик',
      jiraProjectKey: 'PRJ',
      confluencePageId: '42',
      forgeRepo: 'g/app',
    };
    expect(withPin(link, 'jiraConnection', 'ops')).toEqual({
      jiraConnection: 'ops',
      confluencePageId: '42',
      forgeRepo: 'g/app',
    });
    const pinned = { ...link, jiraConnection: 'ops' };
    expect(withPin(pinned, 'jiraConnection', 'ops')).toBe(pinned);
    expect(withPin(link, 'confluenceConnection', 'wiki2')).toEqual({
      jiraIssueKey: 'PRJ-1',
      jiraIssueTitle: 'Эпик',
      jiraProjectKey: 'PRJ',
      confluenceConnection: 'wiki2',
      forgeRepo: 'g/app',
    });
    expect(withPin({ forgeConnection: 'gl2', forgeRepo: 'g/app' }, 'forgeConnection', '')).toEqual({
      forgeRepo: 'g/app',
    });
  });
});
