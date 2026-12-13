import { afterEach, describe, expect, it } from 'vitest';
import {
  BIG_FILE_SIZE,
  DEFAULT_ISSUES,
  PNG_1X1,
  RICH_ISSUE,
  SPRINT_FIELD_ID,
  SPRINT_SCHEMA,
  startStubTracker,
  type StubTracker,
} from './index.mjs';

/**
 * Богатая задача заглушки по настоящему HTTP: вложения с байтами, 303 облака и `redirect=false`,
 * `secure`-пути своей установки, `renderedFields`/`schema`, спринт в двух формах, комментарии
 * страницами. На этих формах держится карточка задачи панели — заглушка обязана их отдавать.
 */

let stub: StubTracker | undefined;
afterEach(async () => {
  await stub?.stop();
  stub = undefined;
});

/** Ответ задачи заглушки — ровно те части, которые проверяет этот файл. */
interface IssueJson {
  fields: Record<string, unknown[]> & {
    attachment: { filename: string; content: string }[];
    subtasks: { key: string }[];
  };
  renderedFields: Record<string, string>;
  schema: Record<string, { custom?: string }>;
  names: Record<string, string>;
}

const basic = (s: StubTracker) =>
  `Basic ${Buffer.from(`agent@tracker.example.com:${s.tokens.agent}`).toString('base64')}`;

async function start(deployment: 'cloud' | 'server') {
  stub = await startStubTracker({ deployment, issues: [...DEFAULT_ISSUES, RICH_ISSUE] });
  const auth = deployment === 'cloud' ? basic(stub) : `Bearer ${stub.tokens.agent}`;
  const api = deployment === 'cloud' ? '3' : '2';
  const get = (path: string, redirect: 'manual' | 'follow' = 'manual') =>
    fetch(`${stub!.url}${path}`, { headers: { Authorization: auth }, redirect });
  return { s: stub, get, api };
}

describe('stub-tracker: богатая задача', () => {
  it('облако: renderedFields с обеими вредными вставками, schema спринта, вложения', async () => {
    const { get } = await start('cloud');
    const res = await get(
      '/rest/api/3/issue/PROJ-7?fields=*all&expand=renderedFields,names,schema',
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as IssueJson;
    expect(body.renderedFields.description).toContain('<script>');
    expect(body.renderedFields.description).toContain('src="/rest/api/3/attachment/content/10001"');
    expect(body.schema[SPRINT_FIELD_ID]!.custom).toBe(SPRINT_SCHEMA);
    expect(body.fields[SPRINT_FIELD_ID]).toEqual([
      expect.objectContaining({ id: 5, name: 'Sprint 5', state: 'active' }),
    ]);
    expect(body.names.attachment).toBe('Attachment');
    expect(body.fields.attachment.map((a) => a.filename)).toEqual([
      'screen.png',
      'spec.pdf',
      'logo.svg',
      'dump.bin',
      'notes.txt',
    ]);
    expect(body.fields.subtasks[0]!.key).toBe('PROJ-3');
    expect(body.renderedFields.customfield_10100).toContain(
      '<li>the saved card is charged once</li>',
    );
  });

  it('облако: content по умолчанию 303, redirect=false — байты, вариант redirect — чужой адрес', async () => {
    const { s, get } = await start('cloud');
    const moved = await get('/rest/api/3/attachment/content/10001');
    expect(moved.status).toBe(303);
    const media = await fetch(moved.headers.get('location')!);
    expect(Buffer.from(await media.arrayBuffer())).toEqual(PNG_1X1);
    const direct = await get('/rest/api/3/attachment/content/10001?redirect=false');
    expect(direct.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await direct.arrayBuffer())).toEqual(PNG_1X1);
    const thumb = await get('/rest/api/3/attachment/thumbnail/10002?redirect=false');
    expect(thumb.status).toBe(404);
    s.upsertIssue({
      key: 'PROJ-8',
      attachments: [
        { id: '20001', filename: 'a.png', mimeType: 'image/png', redirect: 'http://127.0.0.1:9/x' },
      ],
    });
    const foreign = await get('/rest/api/3/attachment/content/20001?redirect=false');
    expect(foreign.status).toBe(303);
    expect(foreign.headers.get('location')).toBe('http://127.0.0.1:9/x');
  });

  it('облако: большой файл — Content-Length 30 МБ, поток до конца', async () => {
    const { get } = await start('cloud');
    const big = await get('/rest/api/3/attachment/content/10004?redirect=false');
    expect(Number(big.headers.get('content-length'))).toBe(BIG_FILE_SIZE);
    let total = 0;
    for await (const chunk of big.body!) total += (chunk as Uint8Array).length;
    expect(total).toBe(BIG_FILE_SIZE);
  });

  it('своя установка: content-ручки нет, байты по адресу secure, спринт строкой', async () => {
    const { get } = await start('server');
    expect((await get('/rest/api/2/attachment/content/10001')).status).toBe(404);
    const issue = (await (
      await get('/rest/api/2/issue/PROJ-7?fields=*all&expand=renderedFields')
    ).json()) as IssueJson;
    const png = issue.fields.attachment[0]!;
    expect(png.content).toMatch(/\/secure\/attachment\/10001\/screen\.png$/);
    expect(issue.renderedFields.description).toContain(`src="${png.content}"`);
    expect(String(issue.fields[SPRINT_FIELD_ID]![0])).toMatch(/Sprint@.*\[id=5,.*name=Sprint 5/);
    const file = await get(new URL(png.content).pathname);
    expect(Buffer.from(await file.arrayBuffer())).toEqual(PNG_1X1);
    const anon = await fetch(png.content);
    expect(anon.status).toBe(401);
    const meta = (await (await get('/rest/api/2/attachment/10005')).json()) as { size: number };
    expect(meta.size).toBe(18);
  });

  it('комментарии страницами: startAt/maxResults/total, renderedBody, порядок -created', async () => {
    const { get } = await start('cloud');
    const page = (await (
      await get('/rest/api/3/issue/PROJ-7/comment?startAt=20&maxResults=20&expand=renderedBody')
    ).json()) as { total: number; startAt: number; comments: { renderedBody: string }[] };
    expect(page.total).toBe(25);
    expect(page.startAt).toBe(20);
    expect(page.comments).toHaveLength(5);
    expect(page.comments[0]!.renderedBody).toBe('<p>Comment 21</p>');
    const first = (await (
      await get('/rest/api/3/issue/PROJ-7/comment?maxResults=1&expand=renderedBody')
    ).json()) as { comments: { renderedBody: string; body: unknown }[] };
    expect(first.comments[0]!.renderedBody).toContain('/rest/api/3/attachment/content/10001');
    const newest = (await (
      await get('/rest/api/3/issue/PROJ-7/comment?maxResults=1&orderBy=-created')
    ).json()) as { comments: { id: string }[] };
    expect(newest.comments[0]!.id).toBe('25');
  });
});
