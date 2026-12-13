import { afterEach, describe, expect, it } from 'vitest';
import { RICH_GITLAB_MARKDOWN, startStubForge, UPLOAD_HEX, type StubForge } from './index.mjs';

/**
 * Карточка задачи GitLab по настоящему HTTP: задача с вехой, весом и сроком, нити задачи
 * страницами с заголовками GitLab, MR с исполнителями и конвейером головы, байты загрузки по
 * 32-hex сегменту и имени.
 */

let stub: StubForge | undefined;
afterEach(async () => {
  await stub?.stop();
  stub = undefined;
});

describe('stub-forge: карточка задачи GitLab', () => {
  it('задача, нити страницами, загрузка, MR с head_pipeline', async () => {
    stub = await startStubForge({ projects: [{ id: 301, path: 'team/api' }] });
    const s = stub;
    const get = (path: string) =>
      fetch(`${s.url}/api/v4${path}`, { headers: { 'PRIVATE-TOKEN': s.tokens.publisher! } });
    s.act('reviewer', {
      type: 'issue-open',
      title: 'Cart total is wrong',
      body: RICH_GITLAB_MARKDOWN,
      assignees: ['publisher'],
      labels: ['bug'],
      milestone: { title: 'M1', dueDate: '2026-12-31' },
      weight: 3,
      dueDate: '2026-12-20',
    });
    for (let i = 1; i <= 23; i += 1)
      s.act(i % 2 ? 'reviewer' : 'publisher', { type: 'issue-note', iid: 1, body: `note ${i}` });
    s.act('reviewer', { type: 'issue-note', iid: 1, body: 'changed the label', system: true });

    const issue = (await (await get('/projects/301/issues/1')).json()) as Record<string, unknown>;
    expect(issue).toMatchObject({ weight: 3, due_date: '2026-12-20', milestone: { title: 'M1' } });
    expect(String(issue.description)).toContain(`/uploads/${UPLOAD_HEX}/a.png`);

    const first = await get('/projects/301/issues/1/discussions?per_page=20');
    expect(first.headers.get('x-total')).toBe('24');
    expect(first.headers.get('x-next-page')).toBe('2');
    const second = await get('/projects/301/issues/1/discussions?per_page=20&page=2');
    expect(second.headers.get('x-next-page')).toBe('');
    const notes = (await second.json()) as { notes: { system: boolean; body: string }[] }[];
    expect(notes.at(-1)!.notes[0]).toMatchObject({ system: true, body: 'changed the label' });

    const upload = await get(`/projects/301/uploads/${UPLOAD_HEX}/a.png`);
    expect(upload.headers.get('content-type')).toBe('image/png');
    expect((await upload.arrayBuffer()).byteLength).toBeGreaterThan(60);
    expect((await get(`/projects/301/uploads/${UPLOAD_HEX}/b.png`)).status).toBe(404);

    s.act('publisher', { type: 'push', ref: 'feat', sha: 'a'.repeat(40) });
    s.act('publisher', {
      type: 'mr-open',
      sourceBranch: 'feat',
      targetBranch: 'main',
      title: 'Fix cart',
      draft: true,
      assignees: ['reviewer'],
    });
    s.act('publisher', { type: 'pipeline', sha: 'a'.repeat(40), ref: 'feat', status: 'running' });
    const mr = (await (await get('/projects/301/merge_requests/1')).json()) as {
      draft: boolean;
      assignees: { username: string }[];
      head_pipeline: unknown;
    };
    expect(mr.draft).toBe(true);
    expect(mr.assignees[0]!.username).toBe('reviewer');
    expect(mr.head_pipeline).toMatchObject({ status: 'running' });
    const threads = await get('/projects/301/merge_requests/1/discussions');
    expect(threads.headers.get('x-total')).toBe('0');
  });
});
