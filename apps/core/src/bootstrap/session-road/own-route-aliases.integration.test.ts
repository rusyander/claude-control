import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { claudeRunFacts } from '@agentdeck/providers/claude';
import type { PermissionAsk } from '../../adapters/adapter.types.ts';
import { liveRoot, type LiveRoot } from '../../adapters/conformance/__fixtures__/live.ts';
import {
  fixturePath,
  installReplay,
  readDump,
} from '../../adapters/conformance/__fixtures__/replay.ts';
import { CREATED, tempDir } from '../../journal/__fixtures__/journal-harness.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { decidePermit } from '../../policy/permit/permit.ts';
import { createApiKeyRoute } from '../../routes/api-key/api-key.ts';
import { liveRunnerFiles } from '../../routes/local/own/__fixtures__/fake-gpu.ts';
import { stopLeaseServers } from '../../routes/local/own/__fixtures__/lease-sweep.ts';
import { ownDir, ownOptions } from '../../routes/local/own/__fixtures__/own-options.ts';
import { createOwnRoute } from '../../routes/local/own/own.ts';
import { createSlotQueue } from '../../routes/local/own/slot.ts';
import { createRouteRegistry } from '../../routes/registry.ts';
import { roadStart } from '../__fixtures__/road-start.ts';
import { bootCore, type BootedCore } from '../boot.ts';

/**
 * F-36: сеанс задачи на своей модели (`local:own`) говорит с маршрутизатором llama-server напрямую,
 * а тот ищет имя модели точно. Агенты набора закреплены на `model: sonnet`: без перенаправления
 * ступеней CLI просил бы у маршрутизатора `claude-sonnet-5-5` (проба на живом CLI 2.1.322), а судья
 * подагента отказывал бы — потолок, имя локальной модели, ранга не имеет. Здесь всё настоящее:
 * загрузка ядра, дорога сессии, свой маршрут с подставным маршрутизатором, переходник Claude, CLI —
 * запись (сохраняет argv и окружение), судья — контекст права, собранный дорогой.
 */

const ASKED = 'Tiny-Model:27b';
/** Имя, под которым подставной маршрутизатор перечисляет модель (метка заглавными, как сборка 11583). */
const WIRE = 'Tiny-Model:27B';
const ROUTE = 'local:own';
/** Ключ вендора: ступени обслуживает вендор, привязка их не направляет (F-29). */
const VENDOR_ROUTE = 'api-key:endpoint:vendor-direct';
const VENDOR_VAR = 'VENDOR_ACCESS';
const ALIAS_VARS = [
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_FABLE_MODEL',
];

const root = tempDir('road-own-aliases-');
const layout = ownDir(join(root, 'own'));
let core: BootedCore;
let live: LiveRoot;
let bin: string;

beforeAll(async () => {
  const route = createOwnRoute({
    ...ownOptions(layout),
    models: [{ id: ASKED, path: layout.modelPath, sizeBytes: 2 ** 30, contextTokens: 4096 }],
    slots: createSlotQueue(),
  });
  core = await bootCore({
    home: join(root, 'core'),
    build: 'road-own-aliases-test',
    panelAppData: null,
    loop: false,
    routes: createRouteRegistry([
      route,
      createApiKeyRoute({
        profile: {
          routeId: VENDOR_ROUTE,
          baseUrl: 'http://127.0.0.1:9',
          apiKind: 'anthropic',
          storeId: VENDOR_ROUTE,
          keyChannel: 'hop-injected',
        },
        credentialPresent: () => true,
        hopEndpoint: async () => ({
          baseUrl: 'http://127.0.0.1:9',
          dialect: 'anthropic-messages',
          keyRef: { kind: 'env', name: VENDOR_VAR },
        }),
      }),
    ]),
  });
  live = liveRoot('road-own-aliases-');
  bin = join(live.root, 'bin');
  mkdirSync(bin, { recursive: true });
  installReplay(bin, claudeRunFacts.binary.command);
}, 60_000);

afterAll(async () => {
  await core?.stop();
  // Сервер аренды, брошенной красной проверкой, переживает vitest — снять по записи аренды.
  await stopLeaseServers(root);
  for (const r of await liveRunnerFiles(layout.vramDir)) process.kill(r.pid);
}, 120_000);

const envOf = (env: Record<string, string>, name: string): string | undefined =>
  Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1];

const agent = (model: string): PermissionAsk => ({
  action: 'subagent',
  target: 'general-purpose',
  model,
  tool: 'Agent',
  display: 'Agent general-purpose',
});

describe('local:own session: Claude rung names point at the lease model (F-36)', () => {
  it('the CLI env carries every rung alias = the router id; the judge runs a rung on the session model and refuses a full Claude id', async () => {
    const task = await core.registry.create({
      ...CREATED,
      allowedRoutes: [
        {
          adapter: claudeRunFacts.id,
          route: { kind: 'local', id: ROUTE },
          modelPattern: '*',
        },
      ],
    });
    const dump = join(live.root, `dump-${newId()}.json`);
    const start = {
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
    };
    const prepared = await core.road.prepare(start);
    if (!prepared.ok) throw new Error(prepared.reason);
    const p = prepared.prepared;
    expect(p.spec.endpoint?.endpoint.aliasesToModel).toBe(true);

    // Судья — контекст права той же дороги: ступень — модель сеанса, полный id маршрут не знает.
    expect(decidePermit(agent('sonnet'), p.context, 'work')).toMatchObject({
      allow: true,
      reason: expect.stringContaining('the route maps it to the session model'),
    });
    expect(decidePermit(agent('claude-sonnet-5-5'), p.context, 'work')).toMatchObject({
      allow: false,
      code: 'subagent-model-unknown',
    });
    // Контекст, который цикл собирает заново при прикреплении сеанса, судит так же.
    for (const context of [p.context, core.road.contextFor(start)]) {
      // Сама модель аренды под именем, которое знает маршрутизатор, — модель сеанса (F-17);
      // имя запроса маршрутизатор ищет точно и не найдёт.
      expect(decidePermit(agent(WIRE), context, 'work')).toMatchObject({
        allow: true,
        reason: expect.stringContaining('the route maps it to the session model'),
      });
      expect(decidePermit(agent(ASKED), context, 'work')).toMatchObject({
        allow: false,
        code: 'subagent-model-unknown',
      });
      // Написания ступени, которые CLI разворачивает так же (F-20): регистр, `[1m]`, `opusplan`.
      for (const spelling of ['sonnet[1m]', 'Sonnet', 'opusplan', ' OPUS[1m] ', 'haiku'])
        expect(decidePermit(agent(spelling), context, 'work'), spelling).toMatchObject({
          allow: true,
        });
      // Не ступень — не направлено: `default`, похожее имя, полный id.
      for (const other of ['default', 'sonnetx', 'opus-4', 'Claude-Opus-5-5'])
        expect(decidePermit(agent(other), context, 'work'), other).toMatchObject({
          allow: false,
          code: 'subagent-model-unknown',
        });
    }

    const launched = await core.road.launch(p);
    if (!launched.ok) throw new Error(launched.reason);
    core.road.started(p, launched.handle, launched.layer);
    let got = readDump(dump);
    for (let i = 0; i < 1200 && !got; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
      got = readDump(dump);
    }
    if (!got) throw new Error('no CLI dump');
    const model = envOf(got.env, 'ANTHROPIC_MODEL');
    // Имя из списка маршрутизатора (`Tiny-Model:27B`), не имя запроса: ступени идут туда же.
    expect(model).toBe(WIRE);
    for (const name of ALIAS_VARS) expect(envOf(got.env, name), name).toBe(model);

    const session = core.road.attach({
      task,
      sessionId: p.start.sessionId,
      adapter: p.adapter,
      handle: launched.handle,
      context: p.context,
      cwd: p.start.cwd,
    });
    await session.end('tree');
  }, 120_000);

  it('a vendor-key route on a Claude model: the binding aims no rung anywhere and the judge ranks a rung against the ceiling', async () => {
    const { task, start, p } = await prepareVendor('claude-opus-5-5');
    expect(p.spec.endpoint?.endpoint.aliasesToModel).toBeUndefined();
    for (const context of [p.context, core.road.contextFor(start)]) {
      expect(context.subagents?.servedAsSession).toBeUndefined();
      expect(decidePermit(agent('sonnet'), context, 'work')).toMatchObject({
        allow: true,
        reason: expect.stringContaining('within the'),
      });
    }
    await core.road.releaseLeases(task);
  }, 120_000);

  // F-25/F-26: адрес панели на loopback-сервере (или шлюз с пресетом llama.cpp/Ollama/vLLM) отдаёт
  // имя модели как есть — полный id ступени до такого сервера не доходит.
  it('a vendor-key route on a model that is no Claude rung: rungs point at the lease model like on a local route', async () => {
    const { task, start, p } = await prepareVendor('glm-4.6');
    expect(p.spec.endpoint?.endpoint.aliasesToModel).toBe(true);
    for (const context of [p.context, core.road.contextFor(start)]) {
      for (const model of ['sonnet', 'glm-4.6'])
        expect(decidePermit(agent(model), context, 'work'), model).toMatchObject({
          allow: true,
          reason: expect.stringContaining('the route maps it to the session model'),
        });
      expect(decidePermit(agent('claude-sonnet-5-5'), context, 'work')).toMatchObject({
        allow: false,
        code: 'subagent-model-unknown',
      });
    }
    await core.road.releaseLeases(task);
  }, 120_000);
});

/** Сеанс Claude на маршруте ключа вендора (без звена, ключ `env` из пина) — только подготовка. */
async function prepareVendor(model: string) {
  const task = await core.registry.create({
    ...CREATED,
    allowedRoutes: [
      {
        adapter: claudeRunFacts.id,
        route: { kind: 'api-key', id: VENDOR_ROUTE },
        modelPattern: '*',
      },
    ],
  });
  const base = roadStart({
    live,
    bin,
    task,
    adapterId: claudeRunFacts.id,
    fixture: fixturePath(claudeRunFacts.id, 'permit'),
    dump: join(live.root, `dump-${newId()}.json`),
  });
  const start = {
    ...base,
    routeId: VENDOR_ROUTE,
    model,
    pin: { ...base.pin, [VENDOR_VAR]: 'vendor-direct-test-value' },
  };
  const prepared = await core.road.prepare(start);
  if (!prepared.ok) throw new Error(prepared.reason);
  return { task, start, p: prepared.prepared };
}
