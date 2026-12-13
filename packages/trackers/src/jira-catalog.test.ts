import { afterEach, describe, expect, it } from 'vitest';
import {
  startStubTracker,
  type StubTracker,
  type StubTrackerOptions,
} from '../../stub-tracker/src/index.mjs';
import type { TrackerResponse } from './index.ts';
import { sendOver } from './client.ts';
import type { TrackerSite, TransportRequest } from './client.types.ts';
import { listProjects } from './jira.ts';
import { boardFilterId, harvestLabels, listBoards, listProjectsCapped } from './jira-catalog.ts';

/**
 * Каталоги Jira (P212) против заглушки трекера по настоящему HTTP: страницы проектов облака,
 * доски agile и их фильтры, метки из недавних задач, потолки с признаком `truncated`.
 */

const running: StubTracker[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((s) => s.stop()));
});

async function transport(request: TransportRequest): Promise<TrackerResponse> {
  const response = await fetch(request.url, { method: request.method, headers: request.headers });
  return { status: response.status, ok: response.ok, text: await response.text() };
}

async function siteOf(options: StubTrackerOptions = {}) {
  const stub = await startStubTracker(options);
  running.push(stub);
  const agent = stub.users[0]!;
  const site: TrackerSite = { baseUrl: stub.url, deployment: stub.deployment };
  const send = sendOver(transport, {
    deployment: stub.deployment,
    email: stub.deployment === 'cloud' ? agent.email : '',
    token: stub.tokens[agent.name]!,
  });
  return { stub, site, send };
}

const manyProjects = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ id: String(1000 + i), key: `K${i}`, name: `P ${i}` }));

/**
 * Jira, отвечающая формой, которой у заглушки нет (старый `/project/search` без `isLast`, доска
 * без id или без фильтра, пустое тело): подменена только сеть — ответ по пути запроса; клиент,
 * порт отправки и разбор настоящие. Путь без сценария — 404.
 */
function scriptedSite(answers: Record<string, unknown>) {
  const asked: string[] = [];
  const site: TrackerSite = { baseUrl: 'https://jira.example.com', deployment: 'cloud' };
  const send = sendOver(
    async (request) => {
      const path = request.url.slice(site.baseUrl.length);
      asked.push(path);
      if (!(path in answers)) return { status: 404, ok: false, text: '' };
      return { status: 200, ok: true, text: JSON.stringify(answers[path]) };
    },
    { deployment: 'cloud', email: 'agent@example.com', token: 'token' },
  );
  return { site, send, asked };
}

const projectPage = (from: number, n: number) => manyProjects(from + n).slice(from);

describe('trackers/jira-catalog', () => {
  // Дефект 10.11.2026: облако читалось одной страницей — 250 проектов давали 100.
  it('облако: проекты всех страниц, а не первой сотни', async () => {
    const { stub, site, send } = await siteOf({ projects: manyProjects(250) });
    const all = await listProjects(site, send);
    expect(all).toHaveLength(250);
    expect(all.at(-1)).toEqual({ id: '1249', key: 'K249', name: 'P 249' });
    const pages = stub.requests.filter((r) => r.path.includes('/project/search'));
    expect(pages.map((r) => r.path)).toEqual([
      '/rest/api/3/project/search?startAt=0&maxResults=100',
      '/rest/api/3/project/search?startAt=100&maxResults=100',
      '/rest/api/3/project/search?startAt=200&maxResults=100',
    ]);
  });

  it('потолок проектов: обрезано и названо `truncated`; своя установка — одним массивом', async () => {
    const cloud = await siteOf({ projects: manyProjects(150) });
    expect(await listProjectsCapped(cloud.site, cloud.send, 120)).toMatchObject({
      truncated: true,
      items: expect.arrayContaining([expect.objectContaining({ key: 'K119' })]),
    });
    expect((await listProjectsCapped(cloud.site, cloud.send, 120)).items).toHaveLength(120);
    expect((await listProjectsCapped(cloud.site, cloud.send)).truncated).toBe(false);

    const server = await siteOf({ deployment: 'server', projects: manyProjects(3) });
    expect(await listProjectsCapped(server.site, server.send, 2)).toEqual({
      items: manyProjects(2),
      truncated: true,
    });
  });

  it('доски: страницы agile, поиск по имени, фильтр доски; нет доски — undefined', async () => {
    const boards = Array.from({ length: 60 }, (_, i) => ({
      id: i + 1,
      name: i === 7 ? 'Team Alpha' : `Board ${i + 1}`,
      filterId: 20000 + i,
    }));
    const { site, send } = await siteOf({ boards });
    const all = await listBoards(site, send);
    expect(all.items).toHaveLength(60);
    expect(all.truncated).toBe(false);
    expect((await listBoards(site, send, { cap: 55 })).truncated).toBe(true);
    expect((await listBoards(site, send, { q: 'alpha' })).items).toEqual([
      { id: '8', name: 'Team Alpha' },
    ]);
    expect(await boardFilterId(site, send, '8')).toBe('20007');
    await expect(boardFilterId(site, send, '999')).rejects.toMatchObject({ code: 'not-found' });
    expect(await boardFilterId(site, send, '../x')).toBeUndefined();
  });

  it('Jira без Software: доски — отказ `not-found` (вызывающий говорит «не поддерживается»)', async () => {
    const { site, send } = await siteOf({ agile: false });
    await expect(listBoards(site, send)).rejects.toMatchObject({ code: 'not-found' });
  });

  it('облако без `isLast`: страницы считает `total`, без него — полная сотня значит «ещё»', async () => {
    const page = (startAt: number) =>
      `/rest/api/3/project/search?startAt=${startAt}&maxResults=100`;
    // `total` сказал «всё» — полная страница не ведёт за следующей.
    const byTotal = scriptedSite({ [page(0)]: { values: projectPage(0, 100), total: 100 } });
    expect(await listProjectsCapped(byTotal.site, byTotal.send)).toEqual({
      items: projectPage(0, 100),
      truncated: false,
    });
    expect(byTotal.asked).toEqual([page(0)]);

    // Ни `isLast`, ни `total`: полная страница — за следующей, неполная — конец.
    const bySize = scriptedSite({
      [page(0)]: { values: projectPage(0, 100) },
      [page(100)]: { values: projectPage(100, 30) },
    });
    expect(await listProjectsCapped(bySize.site, bySize.send)).toEqual({
      items: projectPage(0, 130),
      truncated: false,
    });
    expect(bySize.asked).toEqual([page(0), page(100)]);
  });

  it('доски: без id пропущена, без имени названа по id, ключ проекта сохранён; пустой ответ — конец', async () => {
    const page = (startAt: number) => `/rest/agile/1.0/board?startAt=${startAt}&maxResults=50`;
    const { site, send, asked } = scriptedSite({
      [page(0)]: {
        values: [
          { name: 'Без id' },
          { id: 5 },
          { id: 6, name: 'Команда', location: { projectKey: 'PROJ' } },
        ],
      },
      [page(3)]: null,
    });
    expect(await listBoards(site, send)).toEqual({
      items: [
        { id: '5', name: '5' },
        { id: '6', name: 'Команда', projectKey: 'PROJ' },
      ],
      truncated: false,
    });
    expect(asked).toEqual([page(0), page(3)]);
  });

  it('фильтр доски: нет фильтра, пустой или null id, пустой ответ — undefined; id 0 — «0»', async () => {
    const config = (board: number) => `/rest/agile/1.0/board/${board}/configuration`;
    const { site, send } = scriptedSite({
      [config(1)]: {},
      [config(2)]: { filter: { id: '' } },
      [config(3)]: { filter: { id: null } },
      [config(4)]: null,
      [config(5)]: { filter: { id: 0 } },
    });
    for (const board of ['1', '2', '3', '4'])
      expect(await boardFilterId(site, send, board), board).toBeUndefined();
    expect(await boardFilterId(site, send, '5')).toBe('0');
  });

  it('метки — из недавних задач названных проектов, с фильтром по подстроке', async () => {
    const { stub, site, send } = await siteOf({
      projects: [
        { id: '1', key: 'PROJ', name: 'A' },
        { id: '2', key: 'OPS', name: 'B' },
      ],
      issues: [
        { key: 'PROJ-1', summary: 'a', labels: ['ui', 'agentdeck'] },
        { key: 'OPS-1', summary: 'b', labels: ['infra'] },
      ],
    });
    expect(await harvestLabels(site, send, { projects: ['PROJ'] })).toEqual({
      items: ['agentdeck', 'ui'],
      truncated: true,
    });
    expect((await harvestLabels(site, send, { q: 'INF' })).items).toEqual(['infra']);
    expect(stub.requests.at(-1)?.jql).toBe('labels is not EMPTY ORDER BY updated DESC');
  });
});
