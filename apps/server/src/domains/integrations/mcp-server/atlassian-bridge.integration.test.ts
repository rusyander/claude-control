import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { LEGACY_BRAND_SLUG } from '../../../lib/brand.mjs';
import { atlassianMcpScript } from './mcp-server.ts';

/** Переменные панели под обоими именами: новым и прежним (`legacyEnvName` в brand.mjs). */
const PANEL_ENV = new RegExp(`^(AGENTDECK|${LEGACY_BRAND_SLUG.replace('-', '_')})_`, 'i');

/**
 * Переходник MCP `tools/mcp/atlassian.mjs` по-настоящему (P207): процесс node по stdio, клиент MCP
 * SDK, вместо панели — заглушка HTTP на loopback. Проверяется то, что видит агент: `connection`
 * доходит до панели запросом `?connection=` и не уезжает в тело записи, `jira_connections` отдаёт
 * сайты без маски токена, `qa_links` несёт закрепления. Настоящих Jira и панели нет; дом процесса —
 * временный каталог, токен удалённого доступа человека переходник не находит.
 */

interface Seen {
  method: string;
  url: string;
  body: string;
}

const seen: Seen[] = [];
let panel: Server;
let home = '';
let client: Client;

const CONNECTIONS = [
  {
    kind: 'jira',
    id: 'jira',
    label: 'Основной',
    host: 'jira.example.com',
    primary: true,
    enabled: true,
    hasToken: true,
    maskedToken: '••••abcd',
    state: 'connected',
  },
  {
    kind: 'jira',
    id: 'second-site',
    label: 'Второй',
    host: 'second.example.com',
    primary: false,
    enabled: true,
    hasToken: true,
    maskedToken: '••••wxyz',
    state: 'connected',
  },
  {
    kind: 'gitlab',
    id: 'gitlab',
    label: '',
    host: 'gitlab.example.com',
    primary: true,
    enabled: true,
    hasToken: true,
    maskedToken: '••••1234',
    state: 'connected',
  },
];

function reply(url: string): unknown {
  if (url === '/api/integrations/connections') return CONNECTIONS;
  if (url.startsWith('/api/integrations/links')) {
    return { project: { jiraIssueKey: 'PRJ-1', jiraConnection: 'second-site' }, groups: {} };
  }
  if (url.startsWith('/api/integrations/jira/issue')) return { key: 'PRJ-1' };
  return { ok: true };
}

const text = (result: unknown): string =>
  ((result as { content?: { text?: string }[] }).content ?? []).map((c) => c.text ?? '').join('');

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'bridge-home-'));
  panel = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
    req.on('end', () => {
      const url = req.url ?? '/';
      seen.push({ method: req.method ?? '', url, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply(url)));
    });
  });
  await new Promise<void>((done) => panel.listen(0, '127.0.0.1', done));
  const { port } = panel.address() as AddressInfo;
  // Окружение без переменных панели человека: адрес — только заглушка, дом — временный.
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string' && !PANEL_ENV.test(key)) env[key] = value;
  }
  Object.assign(env, {
    AGENTDECK_URL: `http://127.0.0.1:${port}`,
    HOME: home,
    USERPROFILE: home,
  });
  client = new Client({ name: 'bridge-test', version: '1.0.0' });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [atlassianMcpScript()], env }),
  );
}, 60_000);

afterAll(async () => {
  await client?.close();
  await new Promise<void>((done) => panel.close(() => done()));
  rmSync(home, { recursive: true, force: true });
});

describe('MCP bridge: connection, jira_connections, pins in qa_links (P207)', () => {
  it('connection reaches the panel as ?connection= on reads and writes, never in the body', async () => {
    seen.length = 0;
    await client.callTool({
      name: 'jira_issue',
      arguments: { key: 'PRJ-1', connection: 'second-site' },
    });
    await client.callTool({ name: 'jira_issue', arguments: { key: 'PRJ-1' } });
    await client.callTool({
      name: 'jira_search',
      arguments: { query: 'вход', limit: 5, connection: 'second-site' },
    });
    await client.callTool({
      name: 'jira_create_issue',
      arguments: { projectKey: 'PRJ', summary: 's', description: 'd', connection: 'second-site' },
    });
    await client.callTool({
      name: 'confluence_update_page',
      arguments: { id: '42', body: 'b', connection: 'wiki-2' },
    });
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      'GET /api/integrations/jira/issue/PRJ-1?connection=second-site',
      'GET /api/integrations/jira/issue/PRJ-1',
      'GET /api/integrations/jira/search?q=%D0%B2%D1%85%D0%BE%D0%B4&limit=5&connection=second-site',
      'POST /api/integrations/jira/issue?connection=second-site',
      'PUT /api/integrations/confluence/page/42?connection=wiki-2',
    ]);
    expect(JSON.parse(seen[3]?.body ?? '{}')).toEqual({
      projectKey: 'PRJ',
      summary: 's',
      description: 'd',
    });
    expect(seen[4]?.body).not.toContain('wiki-2');
  });

  it('jira_connections lists Jira sites without the token mask; forges stay out', async () => {
    const out = text(await client.callTool({ name: 'jira_connections', arguments: {} }));
    const sites = JSON.parse(out) as { id: string; host: string }[];
    expect(sites.map((s) => `${s.id}@${s.host}`)).toEqual([
      'jira@jira.example.com',
      'second-site@second.example.com',
    ]);
    expect(out).not.toMatch(/masked|hasToken|••••/);
  });

  it('qa_links carries the pin and its description says to pass it on', async () => {
    const out = text(await client.callTool({ name: 'qa_links', arguments: { path: 'C:/repo' } }));
    expect(JSON.parse(out)).toMatchObject({ project: { jiraConnection: 'second-site' } });
    const { tools } = await client.listTools();
    const describe = (name: string) => tools.find((t) => t.name === name);
    expect(describe('qa_links')?.description).toContain('jiraConnection');
    expect(Object.keys(describe('jira_issue')?.inputSchema.properties ?? {})).toContain(
      'connection',
    );
  });
});
