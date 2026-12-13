import { describe, expect, it } from 'vitest';
import {
  connectionBody,
  connectionIdFor,
  extraDraftFrom,
  extraKindOf,
  extraMissing,
} from './extraConnection';

describe('extra connections in Settings (P207)', () => {
  it('only the four multi-connection systems get the block; Telegram, TMS and webhook stay single', () => {
    expect(['jira', 'confluence', 'gitlab', 'github'].map(extraKindOf)).toEqual([
      'jira',
      'confluence',
      'gitlab',
      'github',
    ]);
    expect(extraKindOf('telegram')).toBeNull();
    expect(extraKindOf('testit')).toBeNull();
    expect(extraKindOf('webhook')).toBeNull();
  });

  it('id: latin slug of the label, else of the host; never the kind itself, never a taken one', () => {
    expect(connectionIdFor('jira', 'Ops Site', '', [])).toBe('ops-site');
    // кириллица в имени — id из хоста
    expect(connectionIdFor('jira', 'Эксплуатация', 'https://ops.example.com:8443/jira', [])).toBe(
      'ops-example-com-8443',
    );
    // занятое — -2, -3; имя вида — занято всегда (основное подключение)
    expect(connectionIdFor('jira', 'ops', '', ['ops'])).toBe('ops-2');
    expect(connectionIdFor('jira', 'ops', '', ['ops', 'ops-2'])).toBe('ops-3');
    expect(connectionIdFor('gitlab', 'GitLab', '', [])).toBe('gitlab-2');
    // ни имени, ни адреса — от вида
    expect(connectionIdFor('github', '', '', [])).toBe('github-2');
    // id укладывается в шаблон хранилища: 63 знака, с буквы или цифры
    const long = connectionIdFor('jira', `-${'a'.repeat(80)}`, '', []);
    expect(long).toMatch(/^[a-z0-9][a-z0-9-]{0,62}$/);
  });

  it('draft from a stored row and back: the PUT body carries exactly the fields of its system', () => {
    const jira = extraDraftFrom('jira', {
      id: 'ops',
      label: 'Ops',
      enabled: true,
      baseUrl: 'https://ops.example.com',
      email: 'me@example.com',
      deployment: 'server',
    });
    expect(connectionBody('jira', jira, true)).toEqual({
      label: 'Ops',
      enabled: true,
      baseUrl: 'https://ops.example.com',
      email: 'me@example.com',
      deployment: 'server',
    });
    const gitlab = extraDraftFrom('gitlab', undefined);
    expect(
      connectionBody('gitlab', { ...gitlab, label: ' Ops GL ', repo: 'g/app' }, false),
    ).toEqual({ label: 'Ops GL', enabled: false, baseUrl: '', repo: 'g/app' });
  });

  it('missing: an Atlassian site needs its address (as the primary card); a forge may stay on the cloud', () => {
    expect(extraMissing('jira', extraDraftFrom('jira', undefined))).toEqual(['baseUrl']);
    expect(
      extraMissing('confluence', { ...extraDraftFrom('confluence', undefined), baseUrl: ' x ' }),
    ).toEqual([]);
    expect(extraMissing('github', extraDraftFrom('github', undefined))).toEqual([]);
  });
});
