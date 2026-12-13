import { mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { Route } from '@agentdeck/contracts/core/routes';
import { claudeRunFacts } from '@agentdeck/providers/claude';
import { liveRoot, type LiveRoot } from '../adapters/conformance/__fixtures__/live.ts';
import {
  fixturePath,
  installReplay,
  readDump,
} from '../adapters/conformance/__fixtures__/replay.ts';
import { CREATED, tempDir } from '../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../journal/read-lines.ts';
import { newId } from '../lib/ids/uuidv7.ts';
import { expectNoLeaks } from '../routes/__fixtures__/no-leaks.ts';
import { createRouterClient } from '../routes/local/own/client.ts';
import { crashRunner, liveRunnerFiles } from '../routes/local/own/__fixtures__/fake-gpu.ts';
import { stopLeaseServers } from '../routes/local/own/__fixtures__/lease-sweep.ts';
import { ownDir, ownOptions } from '../routes/local/own/__fixtures__/own-options.ts';
import { createOwnRoute } from '../routes/local/own/own.ts';
import { createSlotQueue } from '../routes/local/own/slot.ts';
import { createRouteRegistry } from '../routes/registry.ts';
import { roadStart } from './__fixtures__/road-start.ts';
import { bootCore, type BootedCore } from './boot.ts';

/**
 * Адрес маршрута с учётными данными, токеном в запросе и якорем проходит настоящую дорогу:
 * подготовка, запуск, `session.started`, перезапуск ядра, прикрепление, спрос маршрута после
 * падения модели и после сдвига адреса. Ни одна из четырёх тайн не ложится ни в один файл дома
 * ядра — журнал хранит только origin + путь (ревью 1j, ⚪F: сырой `p.boundUrl` в строке сеанса
 * переживал все прежние тесты автора).
 */
const ASKED = 'Tiny-Model:27b';
const ROUTE = 'local:own';
const SECRETS = ['PROBEPW', 'PROBETOKEN', 'probefrag', 'probeuser'];
const root = tempDir('route-address-');
let live: LiveRoot;
let bin: string;

beforeAll(() => {
  live = liveRoot('route-address-');
  bin = join(live.root, 'bin');
  mkdirSync(bin, { recursive: true });
  installReplay(bin, claudeRunFacts.binary.command);
});
afterAll(async () => {
  await stopLeaseServers(root);
}, 120_000);

/** Живой адрес маршрута с тайнами; `port` — сдвиг адреса (сервер «поднят заново» на другом порту). */
function withSecrets(url: string, port?: string): string {
  const u = new URL(url);
  if (port) u.port = port;
  return `${u.protocol}//probeuser:PROBEPW@${u.host}${u.pathname.replace(/\/$/, '')}/v1/?key=PROBETOKEN#probefrag`;
}

/** Каждый файл под `dir`, где встречается хоть одна тайна. */
function secretHits(dir: string, out: { file: string; hit: string }[] = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) secretHits(path, out);
    else {
      const text = readFileSync(path, 'latin1');
      for (const hit of SECRETS)
        if (text.includes(hit)) out.push({ file: path.slice(dir.length), hit });
    }
  }
  return out;
}

describe('a route address with credentials, a query token and a fragment never reaches the core files (review 1j, F)', () => {
  it('session.started.lease holds origin + path; after a restart the crash reload answers on the same address, a moved one is refused without secrets; no file under the core home holds any of them', async () => {
    const home = join(root, 'core');
    const layout = ownDir(join(root, 'own'));
    const options = {
      ...ownOptions(layout),
      models: [{ id: ASKED, path: layout.modelPath, sizeBytes: 2 ** 30, contextTokens: 4096 }],
    };
    let movePort: string | undefined;
    const wrap = (r: Route): Route => ({
      ...r,
      endpoint: async (lease, record, signal) => {
        const got = await r.endpoint(lease, record, signal);
        return got ? { ...got, baseUrl: withSecrets(got.baseUrl, movePort) } : got;
      },
    });
    const { shutdown: _kept, ...routeA } = createOwnRoute({ ...options, slots: createSlotQueue() });
    const routeB = createOwnRoute({ ...options, slots: createSlotQueue() });
    const boot = (route: Route) =>
      bootCore({
        home,
        build: 'route-address',
        panelAppData: null,
        loop: false,
        routes: createRouteRegistry([wrap(route)]),
      });
    const coreA = await boot(routeA as Route);
    let coreB: BootedCore | undefined;
    try {
      const task = await coreA.registry.create({
        ...CREATED,
        allowedRoutes: [
          { adapter: claudeRunFacts.id, route: { kind: 'local', id: ROUTE }, modelPattern: '*' },
        ],
      });
      const dump = join(live.root, `dump-${newId()}.json`);
      const got = await coreA.road.prepare({
        ...roadStart({
          live,
          bin,
          task,
          adapterId: claudeRunFacts.id,
          fixture: fixturePath(claudeRunFacts.id, 'permit'),
          dump,
        }),
        routeId: ROUTE,
        model: ASKED,
      });
      if (!got.ok) throw new Error(got.reason);
      const p = got.prepared;
      const cliUrl = p.spec.endpoint?.endpoint.baseUrl ?? '';
      // Тайны действительно дошли до CLI: иначе проверка ниже ничего не доказывает.
      for (const secret of SECRETS) expect(cliUrl).toContain(secret);
      const launched = await coreA.road.launch(p);
      if (!launched.ok) throw new Error(launched.reason);
      coreA.road.started(p, launched.handle, launched.layer);
      for (let i = 0; i < 1200 && !readDump(dump); i += 1)
        await new Promise((r) => setTimeout(r, 25));
      await coreA.stop();

      coreB = await boot(routeB);
      const opened = await coreB.registry.open(task.taskId);
      if (!('task' in opened)) throw new Error(opened.refused);
      const again = opened.task;
      const sessionId = p.start.sessionId;
      const lines = (): JournalLine[] => readJournalLines(again.dir, again.taskId).lines;
      const started = lines().find(
        (l) => l.kind === 'session.started' && l.sessionId === sessionId,
      );
      const leaseLine = (started?.data as { lease?: Record<string, unknown> } | undefined)?.lease;
      const origin = new URL(cliUrl).origin;
      expect(leaseLine?.baseUrl).toBe(`${origin}/v1`);

      const session = coreB.road.attach({
        task: again,
        sessionId,
        adapter: p.adapter,
        handle: launched.handle,
        context: p.context,
        cwd: p.start.cwd,
        resumed: true,
      });
      // Падение под живым маршрутизатором, затем спрос: восстановленная запись перезагружает модель
      // и видит тот же адрес (живой — с новым токеном в запросе).
      for (const r of await liveRunnerFiles(layout.vramDir)) crashRunner(r.pid);
      const client = createRouterClient(origin);
      let listed: string | undefined;
      for (let i = 0; i < 200 && listed !== 'failed'; i += 1) {
        listed = (await client.models())[0]?.state;
        if (listed !== 'failed') await new Promise((d) => setTimeout(d, 25));
      }
      // Без сбоя в списке дальше проверялась бы перезагрузка после ШТАТНОЙ выгрузки, не после падения.
      expect(listed, 'router never listed the crash').toBe('failed');
      expect(await coreB.road.consult(sessionId)).toBeNull();

      // Маршрут «переехал» на другой порт: отказ называет оба адреса в виде журнала.
      movePort = '1';
      const moved = await coreB.road.consult(sessionId);
      movePort = undefined;
      expect(moved).toEqual({
        reason: `route ${ROUTE} moved its endpoint (${origin}/v1 → http://127.0.0.1:1/v1); the session is bound to the old one`,
        kind: 'route-unavailable',
      });

      await session.end('tree');
      expectNoLeaks((await coreB.road.releaseTask(again)).leaks);
      expect(secretHits(home)).toEqual([]);
    } finally {
      await coreA.stop().catch(() => undefined);
      await coreB?.stop();
      for (const r of await liveRunnerFiles(layout.vramDir)) process.kill(r.pid);
    }
  }, 180_000);
});
