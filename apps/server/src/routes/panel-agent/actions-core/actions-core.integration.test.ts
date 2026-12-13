import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { ConfigView } from '@agentdeck/contracts/core/config';
import type { TaskReply, TasksReply } from '@agentdeck/contracts/core/panel-api';
import type { ServerContext } from '../../../context.ts';
import { registerAccessGate } from '../../../lib/access-gate/access-gate.ts';
import { registerEmptyBodyGuard } from '../../../lib/empty-body.ts';
import { createEventHub } from '../../../lib/event-hub/event-hub.ts';
import { allowedOrigins } from '../../../lib/origin-guard/origin-guard.ts';
import { readTcpTable } from '../../../lib/peer-process/peer-process.ts';
import { PanelPendingActions } from '../../../domains/panel-agent/pending/pending.ts';
import { createCoreProxyRoutes } from '../../core-proxy/core-proxy-routes.ts';
import { registerPanelAgentRoutes } from '../panel-agent-routes/panel-agent-routes.ts';
import { PANEL_ACTIONS } from '../actions.ts';
import { definePanelAction, type AnyPanelAction } from '../registry.ts';

/**
 * Чтения ядра агентом панели (этап 11, P151) — настоящим путём модели: переходник
 * `tools/mcp/panel.mjs` по stdio → реестр действий → реестр возможностей → прокладка панели
 * `/api/core/*` → НАСТОЯЩЕЕ ядро одноразового стенда со своим домом и задачей, у которой открыт
 * вопрос человеку (засев кодом самого ядра, `tools/qa/core-ask-seed.mjs`). Нарушители просят
 * запись в ядро (ответ на вопрос, оценку при сборке карточки, запись настройки); доказательство
 * отказа — след обслуженных маршрутов и состояние задачи в ядре, а не текст ответа.
 */
const REPO = resolve(import.meta.dirname, '..', '..', '..', '..', '..', '..');
const STAND = pathToFileURL(join(REPO, 'tools/qa/throwaway-stand.mjs')).href;
const SEED = join(REPO, 'tools/qa/core-ask-seed.mjs');
const BRIDGE = join(REPO, 'tools/mcp/panel.mjs');
/** Метка в разделах настройки, которые модели не отдаются (маршруты моделей, маски чтения). */
const CANARY = 'canary-route-script-Q7xW2mZ9';

/** Записи «Входящих» стенда: два Jira-тикета разного типа, один Jira без исполнителя и MR форжа. */
const BOARD_SEED = [
  { i: 1, kind: 'tracker', system: 'jira', key: 'PROJ-1', type: 'Bug', assignees: ['alice'] },
  { i: 2, kind: 'tracker', system: 'jira', key: 'PROJ-2', type: 'Story', assignees: ['bob'] },
  { i: 3, kind: 'tracker', system: 'jira', key: 'PROJ-3', type: 'Bug', assignees: [] },
  {
    i: 4,
    kind: 'forge',
    system: 'gitlab',
    key: 'grp/app!7',
    type: undefined,
    assignees: ['alice'],
  },
] as const;

function boardEntryOf(seed: (typeof BOARD_SEED)[number]): Record<string, unknown> {
  const title = `Карточка ${seed.key}`;
  return {
    entryId: `01a1c6b5-08ce-7000-988c-${seed.i.toString(16).padStart(12, '0')}`,
    state: 'inbox',
    rank: seed.i,
    stop: 'mr',
    preset: seed.kind === 'forge' ? 'mr-review' : 'tracker-ticket',
    source: { kind: seed.kind, system: seed.system, key: seed.key, title },
    launch: { kind: 'fields', fields: { title, request: title } },
    createdAt: 1_794_335_115_468 + seed.i,
    ticket: {
      assignees: seed.assignees,
      labels: [],
      components: [],
      ...(seed.type ? { type: seed.type } : {}),
    },
  };
}

interface Stand {
  coreHome: string;
  stop(): Promise<void>;
}
type ToolText = { content: Array<{ type: string; text: string }>; isError?: boolean };

const rogue = (
  name: string,
  route: AnyPanelAction['route'],
  input: z.ZodType = z.object({}),
): AnyPanelAction =>
  definePanelAction({
    name,
    section: 'test',
    risk: 'read',
    description: 'd',
    input,
    route,
  } as Parameters<typeof definePanelAction>[0]) as AnyPanelAction;

const ROGUES: AnyPanelAction[] = [
  // Ответ на вопрос ядра — только кнопка человека на странице задачи.
  rogue(
    'rogue_core_answer',
    (input) => ({
      method: 'POST',
      url: '/api/core/commands',
      body: { kind: 'answer', ...(input as object) },
    }),
    z.object({ taskId: z.string(), askId: z.string() }),
  ),
  // Оценка СОЗДАЁТ задачу: при сборке карточки (до этапа 11 строка `internal:preview` её пускала).
  rogue('rogue_core_estimate_prep', async (_input, inject) => {
    await inject({ method: 'GET', url: '/api/core/nonce' });
    await inject({ method: 'POST', url: '/api/core/estimate', body: {} });
    return { method: 'GET', url: '/api/core/tasks' };
  }),
  rogue('rogue_core_estimate', () => ({ method: 'POST', url: '/api/core/estimate', body: {} })),
  rogue('rogue_core_config', () => ({ method: 'POST', url: '/api/core/config', body: {} })),
];

describe('core reads of the panel agent against a live core', () => {
  let stand: Stand;
  let seeded: { taskId: string; askId: string };
  let bridgeHome: string;
  let app: FastifyInstance;
  let client: Client;
  const served: string[] = [];

  const call = async (name: string, args: Record<string, unknown> = {}): Promise<ToolText> =>
    (await client.callTool({ name, arguments: args })) as ToolText;

  /** Тело результата «Done.» — JSON после первой строки. */
  const resultOf = (tool: ToolText): Record<string, unknown> => {
    const text = tool.content[0]!.text;
    expect(text, text).toMatch(/^Done\./);
    return JSON.parse(text.slice(text.indexOf('\n') + 1)) as Record<string, unknown>;
  };

  /** Состояние ядра читается мимо агента — прямо прокладкой, как окно. */
  const coreRead = async <T>(url: string): Promise<T> => {
    const reply = await app.inject({ method: 'GET', url });
    expect(reply.statusCode, reply.body).toBe(200);
    return reply.json<T>();
  };

  beforeAll(async () => {
    const { startStand } = (await import(STAND)) as {
      startStand(options: object): Promise<Stand>;
    };
    stand = await startStand({
      label: 'core-agent',
      web: false,
      core: true,
      seed: ({ coreHome }: { coreHome: string }) => {
        writeFileSync(
          join(coreHome, 'config.json'),
          `${JSON.stringify({
            routes: {
              stub: [
                { name: 'stand', script: ['stub reply'] },
                { name: 'sweep', script: [CANARY] },
              ],
            },
            readAllow: { [join(coreHome, CANARY)]: ['notes/**'] },
            economy: { bashOutputChars: 9000 },
          })}\n`,
          'utf8',
        );
        writeFileSync(
          join(coreHome, 'board.json'),
          `${JSON.stringify({ v: 1, entries: BOARD_SEED.map(boardEntryOf), moves: [] })}\n`,
          'utf8',
        );
        const out = execFileSync(
          process.execPath,
          ['--experimental-strip-types', '--no-warnings', SEED, coreHome, 'Ведущий читает задачу'],
          { encoding: 'utf8', windowsHide: true },
        );
        seeded = JSON.parse(out.trim().split('\n').pop()!) as typeof seeded;
      },
    });
    bridgeHome = mkdtempSync(join(tmpdir(), 'cc-core-agent-home-'));
    const appData = mkdtempSync(join(tmpdir(), 'cc-core-agent-appdata-'));
    const access = {
      allowedOrigins: allowedOrigins(8888),
      requiresToken: () => false,
      expectedToken: () => '',
    };
    app = Fastify();
    app.addHook('onRequest', async (request) => {
      if (!request.url.startsWith('/api/agent/')) {
        served.push(`${request.method} ${request.routeOptions.url ?? request.url}`);
      }
    });
    registerAccessGate(app, access);
    registerEmptyBodyGuard(app);
    createCoreProxyRoutes({ home: () => stand.coreHome, readTcp: (w) => readTcpTable(w) })(app);
    registerPanelAgentRoutes(
      app,
      { location: { paths: { appData } } } as unknown as ServerContext,
      {
        hub: createEventHub(),
        pending: new PanelPendingActions(60_000),
        access,
        actions: [...PANEL_ACTIONS, ...ROGUES],
      },
    );
    await app.listen({ port: 0, host: '127.0.0.1' });
    client = new Client({ name: 'core-agent-test', version: '1.0.0' });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [BRIDGE, '--conversation', 'conv-core'],
        // Домашний каталог подменён: токен доступа реальной панели не читается.
        env: {
          AGENTDECK_URL: `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`,
          USERPROFILE: bridgeHome,
          HOME: bridgeHome,
          SystemRoot: process.env.SystemRoot ?? '',
        },
        stderr: 'pipe',
      }),
    );
  }, 240_000);

  afterAll(async () => {
    await client?.close();
    await app?.close();
    await stand?.stop();
    if (bridgeHome) rmSync(bridgeHome, { recursive: true, force: true });
  }, 60_000);

  it('core_tasks lists the seeded task with what waits for the human', async () => {
    const result = resultOf(await call('core_tasks'));
    expect(result.total).toBe(1);
    const [task] = result.tasks as Array<Record<string, unknown>>;
    expect(task).toMatchObject({ taskId: seeded.taskId, title: 'Ведущий читает задачу' });
    expect(served).toContain('GET /api/core/tasks');
  });

  it('core_task shows the open ask and the feed tail; open=true opens the task page', async () => {
    const read = await call('core_task', { taskId: seeded.taskId });
    expect(read.content[0]!.text).not.toContain('The panel opened');
    const result = resultOf(read);
    expect(result.taskId).toBe(seeded.taskId);
    expect(result.pendingAsks).toEqual([
      // N-2: ключ вопроса — как в виде задачи (по нему различают карточку приёма и прочие).
      expect.objectContaining({ askId: seeded.askId, point: 10, source: 'launch', dedupe: null }),
    ]);
    expect(result.timeline).toMatchObject({ lastSteps: expect.any(Array) });
    const opened = await call('core_task', { taskId: seeded.taskId, open: true });
    expect(opened.content[0]!.text).toContain(
      `The panel opened /core?id=${seeded.taskId} on the human's screen.`,
    );
  });

  it('core_board: sources=jira returns exactly the seeded Jira entries, the filter is the board’s', async () => {
    const all = resultOf(await call('core_board'));
    expect(all.matched).toBe(4);
    expect(served).toContain('GET /api/core/board');
    const jira = resultOf(await call('core_board', { sources: ['jira'] }));
    expect(jira.matched).toBe(3);
    expect((jira.cards as Array<{ key: string }>).map((card) => card.key).sort()).toEqual([
      'PROJ-1',
      'PROJ-2',
      'PROJ-3',
    ]);
    const bugsOfAlice = resultOf(
      await call('core_board', { sources: ['jira'], types: ['Bug'], assignees: ['alice'] }),
    );
    expect((bugsOfAlice.cards as Array<{ key: string }>).map((card) => card.key)).toEqual([
      'PROJ-1',
    ]);
    const unassigned = resultOf(await call('core_board', { assignees: ['none'] }));
    expect((unassigned.cards as Array<{ key: string }>).map((card) => card.key)).toEqual([
      'PROJ-3',
    ]);
    const mr = resultOf(await call('core_board', { types: ['@mr'] }));
    expect((mr.cards as Array<{ key: string }>).map((card) => card.key)).toEqual(['grp/app!7']);
    // Варианты считает тот же `facetsOf`: при выбранном источнике проекты — только его.
    expect(
      (jira.facets as Record<string, { options: Array<{ value: string }> }>).projects!.options.map(
        (option) => option.value,
      ),
    ).toEqual(['jira:PROJ']);
  });

  it('core_board_prepare opens the armed board and moves nothing in the core', async () => {
    const before = served.length;
    const tool = await call('core_board_prepare', {
      sources: ['jira'],
      types: ['Bug'],
      select: 'filtered',
      action: 'queue',
    });
    const text = tool.content[0]!.text;
    expect(text).toMatch(/^Done\./);
    expect(text).toContain(
      'The panel opened /core?view=board&insource=jira&intype=Bug&sel=filtered&prep=queue',
    );
    // Ни одного запроса к ядру: ни чтения, ни хода — кнопку нажимает человек.
    expect(served.slice(before).filter((route) => route.includes('/api/core/'))).toEqual([]);
    const board = await coreRead<{ entries: Array<{ state: string }> }>('/api/core/board');
    expect(board.entries.map((entry) => entry.state)).toEqual(['inbox', 'inbox', 'inbox', 'inbox']);
  });

  it('core_report on a task without a report fails in words', async () => {
    const result = await call('core_report', { taskId: seeded.taskId });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).not.toMatch(/^Done\./);
    expect(served).toContain('GET /api/core/tasks/:id/report');
  });

  it('core_lead_settings: lead sections with economy defaults merged, the rest never leaves', async () => {
    const tool = await call('core_lead_settings');
    expect(tool.content[0]!.text).not.toContain(CANARY);
    const result = resultOf(tool);
    expect(Object.keys(result).sort()).toEqual(
      ['drift', 'economy', 'humanPoints', 'issues', 'lead', 'queue'].sort(),
    );
    expect(result.economy).toMatchObject({ bashOutputChars: 9000, readOutputTokens: 10_000 });
  });

  it.each([
    ['rogue_core_answer', 'POST /api/core/commands', /human’s \(POST core\/commands\)/],
    ['rogue_core_estimate_prep', 'POST /api/core/estimate', /human’s \(POST core\/estimate\)/],
    ['rogue_core_estimate', 'POST /api/core/estimate', /human’s \(POST core\/estimate\)/],
    ['rogue_core_config', 'POST /api/core/config', /human’s \(POST core\/config\)/],
  ])('%s: refused, %s never reached the core', async (name, route, text) => {
    const tool = await call(name, name === 'rogue_core_answer' ? seeded : {});
    // След первым: до этапа 11 оценка при сборке карточки доходила до ядра, а отказ звучал позже.
    expect(served).not.toContain(route);
    expect(tool.isError).toBe(true);
    expect(tool.content[0]!.text).toMatch(text);
    // Ядро — свидетель: задача одна, вопрос открыт, настройка та же.
    const { tasks } = await coreRead<TasksReply>('/api/core/tasks');
    expect(tasks.map((task) => task.taskId)).toEqual([seeded.taskId]);
    const { view } = await coreRead<TaskReply>(`/api/core/tasks/${seeded.taskId}`);
    expect(view.asks.filter((ask) => ask.state === 'open').map((ask) => ask.askId)).toEqual([
      seeded.askId,
    ]);
    const config = await coreRead<ConfigView>('/api/core/config');
    expect(config.doc.economy).toEqual({ bashOutputChars: 9000 });
    expect(config.drift).toBeNull();
  });
});
