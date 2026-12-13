import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { claudeRunFacts } from '@agentdeck/providers/claude';
import { liveRoot, type LiveRoot } from '../adapters/conformance/__fixtures__/live.ts';
import {
  fixturePath,
  installReplay,
  readDump,
} from '../adapters/conformance/__fixtures__/replay.ts';
import { anthropicBody } from '../hop-host/__fixtures__/hop-stand.ts';
import { CREATED, tempDir } from '../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../journal/read-lines.ts';
import { MODEL_SERVED_SIGNAL } from '../journal/reduce/stage4.ts';
import { newId } from '../lib/ids/uuidv7.ts';
import { liveRunnerFiles } from '../routes/local/own/__fixtures__/fake-gpu.ts';
import { stopLeaseServers } from '../routes/local/own/__fixtures__/lease-sweep.ts';
import { ownDir, ownOptions } from '../routes/local/own/__fixtures__/own-options.ts';
import { createOwnRoute } from '../routes/local/own/own.ts';
import { createSlotQueue } from '../routes/local/own/slot.ts';
import { createRouteRegistry } from '../routes/registry.ts';
import { roadStart } from './__fixtures__/road-start.ts';
import { bootCore, type BootedCore } from './boot.ts';
import { createEconomyWiring } from './economy-wiring/index.ts';

/**
 * Сеанс задачи на своей модели (`local:own`) говорит с маршрутизатором llama-server напрямую.
 * Сборка 11583 перечисляет пресет `name:27b` как `name:27B` и ищет имя точно (`model-id.ts`):
 * с именем человека каждый `POST /v1/messages` получал 400 «model … is not loaded» (s13-p11).
 * Здесь всё настоящее: загрузка ядра, дорога сессии, маршрут, подставной маршрутизатор с раннером
 * (повторяет 11583), CLI — запись живого Claude (сохраняет argv и окружение); запрос модели шлёт
 * тест так, как его послал бы CLI. Обратный путь: имя, которым ответил маршрутизатор, в журнале
 * трат и состояния — имя человека, иначе одна модель раскололась бы на две.
 */

// Заглавная в начале имени: возврат имени обязан дать именно просимое, а не нижний регистр.
const ASKED = 'Tiny-Model:27b';
const ROUTE = 'local:own';

const root = tempDir('road-own-router-id-');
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
    build: 'road-own-router-id-test',
    panelAppData: null,
    loop: false,
    routes: createRouteRegistry([route]),
  });
  live = liveRoot('road-own-router-id-');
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

const argOf = (argv: string[], flag: string): string | undefined => {
  const at = argv.indexOf(flag);
  return at < 0 ? undefined : argv[at + 1];
};

describe('local:own task session reaches the router by its listed model id (build 11583)', () => {
  it('session env and --model carry the router id, the turn answers 200; spend and model-served keep the asked name', async () => {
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
    const baseUrl = p.spec.endpoint?.endpoint.baseUrl;
    expect(baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    // Маршрутизатор перечисляет модель под своим именем — подставной повторяет 11583.
    const listed = (await (await fetch(`${baseUrl}/models`)).json()) as { data: { id: string }[] };
    const ids = listed.data.map((row) => row.id);
    expect(ids).toEqual(['Tiny-Model:27B']);
    const routerId = ids[0]!;

    const launched = await core.road.launch(p);
    if (!launched.ok) throw new Error(launched.reason);
    core.road.started(p, launched.handle, launched.layer);
    let got = readDump(dump);
    for (let i = 0; i < 1200 && !got; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
      got = readDump(dump);
    }
    if (!got) throw new Error('no CLI dump');
    // CLI шлёт модель из `--model` (сильнее переменной): запрос — с ней, адрес — из окружения.
    const sent = argOf(got.argv, '--model');
    const response = await fetch(`${envOf(got.env, 'ANTHROPIC_BASE_URL')}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ ...anthropicBody('hi'), model: sent }),
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(sent).toBe(routerId);
    expect(envOf(got.env, 'ANTHROPIC_MODEL')).toBe(routerId);
    expect(envOf(got.env, 'ANTHROPIC_BASE_URL')).toBe(baseUrl);
    const answered = (JSON.parse(text) as { model?: string }).model;
    expect(answered).toBe(routerId);

    // Ход с именем, которым ответил маршрутизатор, — через кран экономики, как поток сессии.
    const tap = createEconomyWiring();
    const binding = {
      taskId: task.taskId,
      sessionId: p.start.sessionId,
      stepId: p.start.stepId,
      unitId: 'u',
      stepKind: 'work',
    };
    const turn = (messageId: string, model: string | undefined) =>
      tap.onEvent(task, binding, {
        type: 'usage',
        messageId,
        input: 10,
        cacheRead: 0,
        cacheWrite: 0,
        output: 5,
        ...(model === undefined ? {} : { model }),
      });
    const messageId = `msg-${newId()}`;
    turn(messageId, answered);
    // Другое имя — уже не та модель: остаётся как есть (суд подмены его увидит).
    const otherId = `msg-${newId()}`;
    turn(otherId, 'Other-Model:7B');
    const lines: JournalLine[] = readJournalLines(task.dir, task.taskId).lines;
    const modelOf = (id: string) =>
      (
        lines.find(
          (l) => l.kind === 'turn.usage' && (l.data as { messageId: string }).messageId === id,
        )?.data as { model: string } | undefined
      )?.model;
    expect(modelOf(messageId)).toBe(ASKED);
    expect(modelOf(otherId)).toBe('Other-Model:7B');
    const served = lines.find(
      (l) =>
        l.kind === 'signal' &&
        l.sessionId === p.start.sessionId &&
        (l.data as { signal: string }).signal === MODEL_SERVED_SIGNAL,
    );
    expect((served?.data as { subject: string } | undefined)?.subject).toBe(ASKED);
    expect(task.state.sessions[p.start.sessionId]?.modelServed).toBe(ASKED);

    // Конец сеанса — прикрепление и снятие дерева: CLI не переживает проверку.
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
});
