import {
  INBOX_CHANGED_QUEUED_REASON,
  INBOX_CHANGED_REASON,
  INBOX_NO_REPO_PREFIX,
} from '@agentdeck/contracts/core/inbox';
import { describe, expect, it } from 'vitest';
import { noRepoOf, reasonView } from './entryReason';

const NO_REPO = `${INBOX_NO_REPO_PREFIX}PROJ: add it to repos of inbox source jira-main`;

describe('entry reason on the human language', () => {
  it('«no local repository» becomes a project and a source to open; the prose stays raw only', () => {
    const view = reasonView(NO_REPO);
    expect(view).toEqual({
      parts: [{ kind: 'no-repo', project: 'PROJ', source: 'jira-main' }],
      raw: NO_REPO,
    });
    expect(noRepoOf(view)).toEqual({ kind: 'no-repo', project: 'PROJ', source: 'jira-main' });
  });

  it('a GitLab project path survives as the project', () => {
    const view = reasonView(
      `${INBOX_NO_REPO_PREFIX}group/sub/app: add it to repos of inbox source gl`,
    );
    expect(view!.parts[0]).toEqual({ kind: 'no-repo', project: 'group/sub/app', source: 'gl' });
  });

  it('«ticket changed» joined with the entry reason splits into both parts', () => {
    const view = reasonView(`${INBOX_CHANGED_REASON}; ${NO_REPO}`);
    expect(view!.parts.map((p) => p.kind)).toEqual(['changed', 'no-repo']);
  });

  it('the queued variant of «ticket changed» is known too', () => {
    expect(reasonView(INBOX_CHANGED_QUEUED_REASON)!.parts).toEqual([{ kind: 'changed-queued' }]);
  });

  it('unknown prose stays one raw part even with «; » inside; empty is null', () => {
    expect(reasonView('rate-limited; retry later')!.parts).toEqual([
      { kind: 'raw', text: 'rate-limited; retry later' },
    ]);
    expect(reasonView(undefined)).toBeNull();
    expect(reasonView('  ')).toBeNull();
    expect(noRepoOf(reasonView('rate-limited'))).toBeNull();
  });

  it('an older no-repo line without the source tail still names the project', () => {
    expect(reasonView(`${INBOX_NO_REPO_PREFIX}PROJ: something else`)!.parts[0]).toEqual({
      kind: 'no-repo',
      project: 'PROJ',
      source: null,
    });
  });
});
