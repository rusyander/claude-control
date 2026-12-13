import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AppStore } from '../../../lib/app-store/app-store.ts';
import type { ServerContext } from '../../../context.ts';
import { registerIntegrationsRoutes } from '../../integrations-routes/integrations-routes.ts';
import { registerProjectRoutes } from '../../project-routes/project-routes.ts';
import { HARNESS_ORIGIN, manageHarness, type ManageHarness } from '../manage-test-harness.ts';

/**
 * Два сайта Jira глазами агента панели (P207) — настоящие маршруты интеграций и два настоящих
 * http-стаба своей установки на loopback (`127.0.0.1` и `localhost`: подключение выбирается по
 * хосту). Видно: список подключений без маски ключа, чтение второго сайта по `connection`,
 * пропавший сайт — отказ без соседнего, удаление дополнительного карточкой, основное не
 * удаляется, закрепление привязки на подключении и отказ на незнакомом.
 */
const TOKEN_A = 'ATLASSIAN-PAT-FIRST-SITE-Qx81';
const TOKEN_B = 'ATLASSIAN-PAT-SECOND-SITE-Zr42';

async function startJira(host: string, summary: string) {
  const calls: string[] = [];
  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://stub');
    calls.push(`${request.method} ${url.pathname}`);
    request.resume();
    request.on('end', () => {
      const issue = url.pathname === '/rest/api/2/issue/PRJ-7';
      const myself = url.pathname.endsWith('/myself') || url.pathname.endsWith('/serverInfo');
      response.writeHead(issue || myself ? 200 : 404, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify(
          issue
            ? {
                key: 'PRJ-7',
                fields: { summary, status: { name: 'Open' }, issuetype: { name: 'Bug' } },
              }
            : myself
              ? { displayName: 'QA', name: 'qa', deploymentType: 'Server', version: '9.12.0' }
              : { errorMessages: ['Issue does not exist'] },
        ),
      );
    });
  });
  await new Promise<void>((done) => server.listen(0, host, done));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://${host}:${port}`,
    calls,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

describe('panel-agent actions: integration connections (P207)', () => {
  let root: string;
  let project: string;
  let first: Awaited<ReturnType<typeof startJira>>;
  let second: Awaited<ReturnType<typeof startJira>>;
  let h: ManageHarness;
  const results: string[] = [];

  const put = (url: string, payload: Record<string, unknown>) =>
    h.app.inject({ method: 'PUT', url, headers: { origin: HARNESS_ORIGIN }, payload });

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'cc-agent-conn-'));
    const appData = join(root, 'agentdeck');
    project = join(root, 'shop');
    mkdirSync(appData, { recursive: true });
    mkdirSync(project, { recursive: true });
    const mcpConfig = join(root, '.claude.json');
    writeFileSync(mcpConfig, '{}\n');
    first = await startJira('127.0.0.1', 'Задача основного сайта');
    second = await startJira('localhost', 'Задача второго сайта');
    results.length = 0;
    const store = new AppStore(appData);
    store.addProject({ id: 'p-shop', name: 'shop', path: project });
    const ctx = {
      store,
      backupDir: join(root, 'backups'),
      location: { paths: { root, appData, mcpConfig } },
    } as unknown as ServerContext;
    h = await manageHarness(ctx, (app) => {
      registerIntegrationsRoutes(app, ctx, 'http://127.0.0.1:5178');
      registerProjectRoutes(app, ctx);
    });
    const site = (baseUrl: string) => ({ enabled: true, baseUrl, email: '', deployment: 'server' });
    expect(
      (await put('/api/integrations/jira', { settings: site(first.url), token: TOKEN_A }))
        .statusCode,
    ).toBe(200);
    expect(
      (
        await put('/api/integrations/connections/jira/second-site', {
          settings: { label: 'Второй', ...site(second.url) },
          token: TOKEN_B,
        })
      ).statusCode,
    ).toBe(200);
  });

  afterEach(async () => {
    await h.close();
    await first.close();
    await second.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const call = async (name: string, input: unknown) => {
    const result = await h.call(name, input);
    results.push(JSON.stringify(result));
    return result;
  };

  it('lists both sites without a token mask; connection reads the second site, a gone one is refused', async () => {
    const listed = await call('list_integration_connections', { kind: 'jira' });
    expect(listed.outcome).toBe('done');
    const rows = (listed.result as { connections: Array<Record<string, unknown>> }).connections;
    expect(rows.map((r) => `${String(r.id)}:${String(r.primary)}`)).toEqual([
      'jira:true',
      'second-site:false',
    ]);
    expect(rows.every((r) => !('maskedToken' in r))).toBe(true);

    const picked = await call('jira_issue', { key: 'PRJ-7', connection: 'second-site' });
    expect(picked.outcome).toBe('done');
    expect(picked.result).toMatchObject({ summary: 'Задача второго сайта' });
    expect(first.calls.filter((c) => c.includes('/issue/'))).toEqual([]);

    const auto = await call('jira_issue', { key: 'PRJ-7' });
    expect(auto.result).toMatchObject({ summary: 'Задача основного сайта' });

    const before = first.calls.length + second.calls.length;
    const gone = await call('jira_issue', { key: 'PRJ-7', connection: 'gone-site' });
    expect(gone.outcome).toBe('failed');
    expect(first.calls.length + second.calls.length).toBe(before);

    const joined = results.join('\n');
    expect(joined).not.toContain(TOKEN_A);
    expect(joined).not.toContain(TOKEN_B);
    expect(joined).not.toContain('PAT');
  });

  it('check: a change card naming the site; the live check goes to the second site only', async () => {
    const before = first.calls.length;
    const checked = await h.decided('check_integration_connection', {
      kind: 'jira',
      connection: 'second-site',
    });
    expect(checked.card.risk).toBe('change');
    expect(JSON.stringify(checked.card.preview)).toContain('Второй');
    expect(checked.result.outcome).toBe('done');
    expect(checked.result.result).toMatchObject({ id: 'second-site' });
    expect(JSON.stringify(checked.result.result)).not.toContain('maskedToken');
    expect(second.calls.length).toBeGreaterThan(0);
    expect(first.calls.length).toBe(before);
  });

  it('removing: the primary is refused before a card; the extra goes by a danger card', async () => {
    await expect(
      h.decided('remove_integration_connection', { kind: 'jira', connection: 'jira' }),
    ).rejects.toThrow(/primary/);
    const removed = await h.decided('remove_integration_connection', {
      kind: 'jira',
      connection: 'second-site',
    });
    expect(removed.card.risk).toBe('danger');
    expect(removed.result.outcome).toBe('done');
    const left = await call('list_integration_connections', { kind: 'jira' });
    expect(
      (left.result as { connections: Array<{ id: string }> }).connections.map((c) => c.id),
    ).toEqual(['jira']);
  });

  it('a link pin is saved by the card; an unknown connection id is refused', async () => {
    const pinned = await h.decided('save_integration_link', {
      path: project,
      jiraIssueKey: 'PRJ-7',
      jiraConnection: 'second-site',
    });
    expect(pinned.card.preview.diff).toContain('second-site');
    expect(pinned.result.outcome).toBe('done');
    const read = await call('list_integration_links', { path: project });
    expect(read.result).toMatchObject({ project: { jiraConnection: 'second-site' } });

    const unknown = await h.decided('save_integration_link', {
      path: project,
      jiraConnection: 'nope-site',
    });
    expect(unknown.result.outcome).toBe('failed');
  });

  it('catalog of an unknown connection is refused, the GitLab boards catalog is a schema refusal', async () => {
    expect(
      (
        await call('integration_catalog', {
          kind: 'gitlab',
          connection: 'gitlab',
          catalog: 'boards',
        })
      ).outcome,
    ).toBe('invalid');
    const missing = await call('integration_catalog', {
      kind: 'jira',
      connection: 'gone-site',
      catalog: 'projects',
    });
    expect(missing.outcome).toBe('failed');
  });
});
