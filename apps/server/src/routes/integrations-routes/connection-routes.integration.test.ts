import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startStubTracker, type StubTracker } from '@agentdeck/stub-tracker';
import { startStubForge, type StubForge } from '../../../../../packages/stub-forge/src/index.mjs';
import type { ServerContext } from '../../context.ts';
import { AppStore } from '../../lib/app-store/app-store.ts';
import { registerIntegrationsRoutes } from './integrations-routes.ts';

/**
 * Несколько подключений и каталоги через HTTP (P207, P208, P212) против ДВУХ заглушек трекера и
 * заглушки форжа по настоящему loopback HTTP.
 *
 * Главное: ключ подключения A уходит только на хост A (след заглушки B называет только свою
 * учётку); ни один ответ панели не несёт ни одного ключа; отказы системы — коды
 * (`unauthorized`, `forbidden`, `unsupported`, `rate-limited` с `retryAfterMs`), а не текст чужого
 * ответа; удачный каталог 60 с не ходит в систему повторно.
 */

const KEY_A = ['tracker', 'a', 'secret', '11'].join('-');
const KEY_B = ['tracker', 'b', 'secret', '22'].join('-');

describe('connection-routes: два трекера и фордж', () => {
  let app: FastifyInstance;
  let dir = '';
  let a: StubTracker;
  let b: StubTracker;
  let forge: StubForge;
  const secrets = (): string[] => [KEY_A, KEY_B, forge.tokens.publisher!];

  const inject = (method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, payload?: unknown) =>
    app.inject({ method, url, ...(payload === undefined ? {} : { payload: payload as object }) });

  /** Ответ панели без единого ключа — проверяется у КАЖДОГО ответа этого файла. */
  async function call(method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, payload?: unknown) {
    const response = await inject(method, url, payload);
    for (const secret of secrets()) expect(response.body).not.toContain(secret);
    return response;
  }

  beforeEach(async () => {
    a = await startStubTracker({
      users: [{ name: 'alice', email: 'alice@a.example', token: KEY_A }],
      projects: [
        { id: '1', key: 'ALPHA', name: 'Alpha' },
        { id: '2', key: 'BETA', name: 'Beta' },
      ],
      boards: [{ id: 7, name: 'Alpha board', filterId: 70 }],
    });
    b = await startStubTracker({
      deployment: 'server',
      users: [{ name: 'bob', email: 'bob@b.example', token: KEY_B }],
      projects: [{ id: '9', key: 'OPS', name: 'Operations' }],
      agile: false,
    });
    forge = await startStubForge({
      projects: [
        { id: 301, path: 'team/api', labels: ['backend'] },
        { id: 302, path: 'team/web' },
      ],
    });
    dir = mkdtempSync(join(tmpdir(), 'cc-conn-routes-'));
    const mcpConfig = join(dir, '.claude.json');
    writeFileSync(mcpConfig, '{}', 'utf8');
    app = Fastify();
    registerIntegrationsRoutes(
      app,
      {
        store: new AppStore(dir),
        backupDir: undefined,
        location: {
          paths: {
            appData: dir,
            mcpConfig,
            settings: join(dir, 'settings.json'),
            settingsLocal: join(dir, 'settings.local.json'),
            secretsEnv: join(dir, '.mcp-secrets.env'),
          },
        },
      } as unknown as ServerContext,
      'http://127.0.0.1:5178',
    );
    await app.ready();

    const primary = await call('PUT', '/api/integrations/jira', {
      settings: { enabled: true, baseUrl: a.url, email: 'alice@a.example', deployment: 'cloud' },
      token: KEY_A,
    });
    expect(primary.statusCode).toBe(200);
    const extra = await call('PUT', '/api/integrations/connections/jira/ops', {
      settings: { label: 'Ops', enabled: true, baseUrl: b.url, email: '', deployment: 'server' },
      token: KEY_B,
    });
    expect(extra.statusCode).toBe(200);
    const gitlab = await call('PUT', '/api/integrations/connections/gitlab/gitlab', {
      settings: { label: '', enabled: true, baseUrl: forge.url, repo: '' },
      token: forge.tokens.publisher,
    });
    expect(gitlab.statusCode).toBe(200);
  });

  afterEach(async () => {
    await app.close();
    await Promise.all([a.stop(), b.stop(), forge.stop()]);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  /** Каждый запрос заглушки — ключом её собственной учётки (P208). */
  function ownAuthOnly(): void {
    expect(a.requests.length).toBeGreaterThan(0);
    expect(b.requests.length).toBeGreaterThan(0);
    expect(new Set(a.requests.map((r) => r.tokenId))).toEqual(new Set(['alice']));
    expect(new Set(b.requests.map((r) => r.tokenId))).toEqual(new Set(['bob']));
  }

  it('список подключений: оба Jira и GitLab, маска вместо ключа, хост с портом', async () => {
    const response = await call('GET', '/api/integrations/connections?kind=jira');
    expect(response.statusCode).toBe(200);
    const listed = response.json() as { id: string; host: string; hasToken: boolean }[];
    expect(listed.map((c) => [c.id, c.host, c.hasToken])).toEqual([
      ['jira', new URL(a.url).host, true],
      ['ops', new URL(b.url).host, true],
    ]);
    expect((await call('GET', '/api/integrations/connections?kind=nope')).statusCode).toBe(404);
  });

  it('каталоги Jira: каждый на своём хосте своим ключом; обрезки нет', async () => {
    const own = await call('GET', '/api/integrations/jira/jira/catalog/projects');
    expect(own.json()).toEqual({
      items: [
        { id: 'ALPHA', name: 'Alpha' },
        { id: 'BETA', name: 'Beta' },
      ],
      truncated: false,
    });
    const ops = await call('GET', '/api/integrations/jira/ops/catalog/projects?q=oper');
    expect(ops.json()).toEqual({ items: [{ id: 'OPS', name: 'Operations' }], truncated: false });
    const boards = await call('GET', '/api/integrations/jira/jira/catalog/boards');
    expect(boards.json()).toEqual({ items: [{ id: '7', name: 'Alpha board' }], truncated: false });
    const labels = await call('GET', '/api/integrations/jira/ops/catalog/labels?projects=OPS');
    expect(labels.statusCode).toBe(200);
    ownAuthOnly();
  });

  it('`?connection=ops` у маршрутов Jira — тот же выбор: чтение на хосте ops', async () => {
    const response = await call('GET', '/api/integrations/jira/projects?connection=ops');
    expect(response.statusCode).toBe(200);
    expect((response.json() as { key: string }[]).map((p) => p.key)).toEqual(['OPS']);
    expect(a.requests).toEqual([]);
    const gone = await call('GET', '/api/integrations/jira/projects?connection=gone');
    expect(gone.statusCode).toBe(404);
    expect(gone.json()).toMatchObject({ messageCode: 'integration-not-connected' });
  });

  it('отказы — коды: нет agile ⇒ unsupported, 401, 403, 429 с retryAfterMs', async () => {
    const boards = await call('GET', '/api/integrations/jira/ops/catalog/boards');
    expect(boards.json()).toEqual({
      items: [],
      truncated: false,
      problem: { code: 'unsupported' },
    });

    a.fault({ kind: 'status', status: 401, path: '/rest/api/3/project/search' });
    expect((await call('GET', '/api/integrations/jira/jira/catalog/projects?q=a')).json()).toEqual({
      items: [],
      truncated: false,
      problem: { code: 'unauthorized' },
    });
    a.clearFaults();
    a.fault({ kind: 'status', status: 403, path: '/rest/api/3/project/search' });
    expect(
      (await call('GET', '/api/integrations/jira/jira/catalog/projects?q=b')).json(),
    ).toMatchObject({ problem: { code: 'forbidden' } });
    a.clearFaults();
    a.fault({ kind: 'status', status: 429, retryAfter: 1, path: '/rest/agile/1.0/board' });
    expect((await call('GET', '/api/integrations/jira/jira/catalog/boards')).json()).toEqual({
      items: [],
      truncated: false,
      problem: { code: 'rate-limited', retryAfterMs: 1000 },
    });
  });

  it('удачный каталог 60 с не ходит в систему снова; правка подключения кэш сбрасывает', async () => {
    await call('GET', '/api/integrations/jira/ops/catalog/projects');
    const after = b.requests.length;
    await call('GET', '/api/integrations/jira/ops/catalog/projects');
    expect(b.requests.length).toBe(after);
    await call('PUT', '/api/integrations/connections/jira/ops', {
      settings: { label: 'Ops 2', enabled: true, baseUrl: b.url, email: '', deployment: 'server' },
    });
    await call('GET', '/api/integrations/jira/ops/catalog/projects');
    expect(b.requests.length).toBeGreaterThan(after);
  });

  it('каталоги GitLab: проекты постранично с поиском, метки названных проектов', async () => {
    const projects = await call('GET', '/api/integrations/gitlab/gitlab/catalog/projects');
    expect(projects.json()).toEqual({
      items: [
        { id: 'team/api', name: 'api' },
        { id: 'team/web', name: 'web' },
      ],
      truncated: false,
    });
    const search = await call('GET', '/api/integrations/gitlab/gitlab/catalog/projects?q=web');
    expect((search.json() as { items: { id: string }[] }).items.map((p) => p.id)).toEqual([
      'team/web',
    ]);
    const labels = await call(
      'GET',
      '/api/integrations/gitlab/gitlab/catalog/labels?projects=team/api',
    );
    expect(labels.json()).toEqual({
      items: [{ id: 'backend', name: 'backend' }],
      truncated: false,
    });
    expect(new Set(forge.requests.map((r) => r.tokenId))).toEqual(new Set(['publisher']));
    forge.fault({ kind: 'status', status: 401, path: '/api/v4/projects' });
    const refused = await call('GET', '/api/integrations/gitlab/gitlab/catalog/projects?q=x');
    expect(refused.json()).toMatchObject({ problem: { code: 'unauthorized' } });
  });

  it('неизвестное подключение и каталог — 404; основное не удаляется, дополнительное — да', async () => {
    expect((await call('GET', '/api/integrations/jira/gone/catalog/projects')).statusCode).toBe(
      404,
    );
    expect((await call('GET', '/api/integrations/jira/ops/catalog/sprints')).statusCode).toBe(404);
    expect((await call('PUT', '/api/integrations/connections/jira/Bad_Id', {})).statusCode).toBe(
      404,
    );
    const primary = await call('DELETE', '/api/integrations/connections/jira/jira');
    expect(primary.statusCode).toBe(409);
    expect((await call('DELETE', '/api/integrations/connections/jira/ops')).statusCode).toBe(200);
    expect((await call('GET', '/api/integrations/jira/ops/catalog/projects')).statusCode).toBe(404);
  });

  it('проверка дополнительного — на его хосте его ключом, вид установки записан', async () => {
    const checked = await call('POST', '/api/integrations/connections/jira/ops/check');
    expect(checked.statusCode).toBe(200);
    expect(checked.json()).toMatchObject({ id: 'ops', state: 'ok', account: expect.any(String) });
    expect(new Set(b.requests.map((r) => r.tokenId))).toEqual(new Set(['bob']));
    expect(a.requests).toEqual([]);
  });
});
