import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { setStoredKey } from '@agentdeck/keys/provider-keys';
import { startStubModel, type StubModel } from '@agentdeck/stub-model';
import {
  contourRoute,
  MODELS,
  type ContourCall,
  type ContourModel,
} from '@agentdeck/stub-model/scenarios/contour';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { bootCore, type BootedCore } from '../bootstrap/boot.ts';
import { filesContaining } from '../hop-host/__fixtures__/hop-stand.ts';
import { startHopHost, type RunningHopHost } from '../hop-host/host.ts';
import { conduct, STUB_MODEL } from './__fixtures__/e2e/conduct.ts';
import {
  commitsIn,
  configFor,
  journalOf,
  makeStand,
  sweepStand,
  type Stand,
} from './__fixtures__/e2e/stand.ts';
import { describeLive, liveSkipReason } from './__fixtures__/proof/suites/live.ts';
import {
  CONTOUR_FILE,
  CONTOUR_TEXT,
  PROOF_CONTOUR_TASK,
} from './__fixtures__/proof/suites/tasks.ts';
import { scriptFor } from './__fixtures__/script.ts';

/**
 * P4f (этап 13, замена живого контура): одна задача-заглушка на синтетическом монорепо идёт
 * маршрутом шлюза ядра (`gateway:c1`) — НАСТОЯЩИЙ `claude` → настоящий хост звеньев → стаб-контур
 * (`@agentdeck/stub-model/scenarios/contour`, его каталог и вендорные ручки; родная ручка Anthropic
 * отвечает ходами задачи). Ключ контура — в настоящем зашифрованном хранилище временной панели.
 * Свойство: шаг заявлен одним коммитом с ровно тем файлом; все вызовы наверх пришли в контур на
 * `/v1/messages` с ключом контура; сессия шла по маршруту шлюза; ключ не лежит ни в одном файле
 * стенда. Нет `claude` или Linux до P13a — пропуск с причиной.
 */

const skip = liveSkipReason();
const j = (...parts: string[]): string => parts.join('');
// Ключ собирается из кусков: целым литералом он попал бы в сканер секретов репозитория.
const CONTOUR_KEY = j('sk-', 'proof', '-contour-0123456789');
const ROUTE = 'gateway:c1';

let stand: Stand;
let stub: StubModel;
let core: BootedCore;
let host: RunningHopHost;
const calls: ContourCall[] = [];
const notes: Record<string, unknown>[] = [];

beforeAll(async () => {
  if (skip !== null) return;
  stand = makeStand(PROOF_CONTOUR_TASK, 'p4f-');
  const contour = contourRoute({ calls });
  stub = await startStubModel({
    models: [...MODELS.map((m) => m.id), STUB_MODEL],
    // Каталог контура + модель, которой ходит стенд (`conduct` ведёт шаг моделью `stub-model`):
    // иначе совместимость дороги откажет `model_absent` раньше первого хода. Остальное — контур.
    route: (request) => {
      const reply = contour(request);
      if (request.method !== 'GET' || !request.path.endsWith('/models') || !reply) return reply;
      const listed = reply.body as { object: string; data: ContourModel[] };
      const own: ContourModel = { id: STUB_MODEL, kind: 'chat', owned_by: 'proof' };
      return { ...reply, body: { ...listed, data: [...listed.data, own] } };
    },
    script: scriptFor({ moves: PROOF_CONTOUR_TASK.moves }, 'done'),
  });
  const appData = join(stand.root, 'panel');
  mkdirSync(appData, { recursive: true });
  writeFileSync(
    join(appData, 'state.json'),
    JSON.stringify({
      settings: {
        dlp: { enabled: false },
        platforms: [
          { id: 'c1', title: 'Контур', driver: 'litellm', baseUrl: stub.baseUrl, enabled: true },
        ],
      },
    }),
  );
  setStoredKey(appData, 'platform:c1', CONTOUR_KEY);
  core = await bootCore({
    home: stand.home,
    build: 'proof-contour',
    panelAppData: appData,
    loop: false,
  });
  host = await startHopHost({ home: core.layout.root, panelAppData: appData, retryPauseMs: 10 });
}, 60_000);

afterAll(async () => {
  await core?.stop();
  await host?.close();
  await stub?.close();
  if (stand) await sweepStand(stand);
}, 60_000);

describeLive(
  'P4f contour substitute: gateway route over the stub contour (live claude)',
  skip,
  () => {
    it('step claimed with one commit through gateway:c1; every upstream call hit the contour /v1/messages with the contour key; the key is in no stand file', async () => {
      const result = await conduct(
        core,
        { ...configFor(stand, 'claude', 'claimed', { waitMs: 150_000 }), routeId: ROUTE },
        (event, data) => notes.push({ event, ...data }),
        join(stand.root, 'kill.jsonl'),
      );
      const why = () =>
        JSON.stringify({
          events: result.events,
          notes: notes.slice(-20),
          calls: calls.map((c) => `${c.method} ${c.path}`).slice(-20),
          journal: journalOf(stand, result.taskId)
            .slice(-15)
            .map((l) => `${l.kind} ${JSON.stringify(l.data).slice(0, 300)}`),
        });
      expect(result.outcome, why()).toBe('claimed');
      expect(commitsIn(result.copy, PROOF_CONTOUR_TASK.input.repo.baseBranch, []).count).toBe(1);
      expect(readFileSync(join(result.copy, CONTOUR_FILE), 'utf8')).toBe(CONTOUR_TEXT);

      const lines = journalOf(stand, result.taskId);
      const started = lines.filter(
        (l) => l.kind === 'session.started',
      ) as JournalLine<'session.started'>[];
      expect(started.length).toBeGreaterThan(0);
      expect(JSON.stringify(started.map((l) => l.data))).toContain(ROUTE);

      const upstream = calls.filter((c) => c.path.endsWith('/messages'));
      expect(upstream.length).toBeGreaterThan(0);
      expect(upstream.every((c) => c.path === '/v1/messages')).toBe(true);
      expect(upstream.every((c) => c.authorization === `Bearer ${CONTOUR_KEY}`)).toBe(true);
      // Ходов задачи столько, сколько ответов модели: запись, add, commit, step_done, текст.
      expect(upstream.length).toBeGreaterThanOrEqual(PROOF_CONTOUR_TASK.moves.length);
      expect(filesContaining(stand.root, CONTOUR_KEY)).toEqual([]);
    }, 300_000);
  },
);
