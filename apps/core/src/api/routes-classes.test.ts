import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FirstPassSample, LearnedKey } from '@agentdeck/contracts/core/economy';
import type { RoutesReply } from '@agentdeck/contracts/core/panel-api';
import type { Route } from '@agentdeck/contracts/core/routes';
import { keyOf } from '../economy/learned/index.ts';
import type { LearnedTable } from '../economy/learned/index.ts';
import { startStand, TOKENS, type Stand } from './__fixtures__/api-harness.ts';

/**
 * `GET /v1/routes` с портом классов (этап 18, §5, P201, P230): у каждой модели маршрута класс
 * способности с источником, разжалованный обучением делегат назван, кольца по классам идут в
 * том же ответе. Настоящий Fastify и настоящий разрешитель класса; порт подменяет только данные.
 */

let stand: Stand | undefined;
afterEach(async () => {
  await stand?.close();
  stand = undefined;
});

const OWN = 'local:own';

const own = {
  kind: 'local-own',
  id: OWN,
  caps: { dialects: ['openai-chat'], tools: true, maskable: true, binding: { via: 'endpoint' } },
  facts: [],
  read: {
    availability: async () => ({ value: { state: 'up' } }),
    models: async () => ({ value: [{ id: 'qwen3' }, { id: 'plain' }] }),
    limit: async () => ({ value: { kind: 'none' } }),
    price: async () => ({ value: { unit: 'none' } }),
    credential: async () => ({ value: { kind: 'none', present: false } }),
    context: async () => ({ value: 1000 }),
  },
} as unknown as Route;

const key: LearnedKey = {
  project: 'r1',
  stepKind: 'work',
  adapter: 'claude',
  route: OWN,
  model: 'qwen3',
  role: 'mechanical',
};

const sample = (n: number, over: Partial<FirstPassSample> = {}): FirstPassSample => ({
  sampleId: `s${n}`,
  at: n,
  passed: n >= 5,
  rung: 'qwen3',
  class: 'S',
  capability: 'light',
  arm: 'delegated',
  ...over,
});

const table = {
  firstPass: { [keyOf(key)]: Array.from({ length: 10 }, (_, i) => sample(i)) },
  firstPassKeys: { [keyOf(key)]: key },
} as unknown as LearnedTable;

describe('GET /v1/routes: capability class per model and learned rings', () => {
  it('names the class and its source, marks the demoted delegate, and carries the rings', async () => {
    stand = await startStand(undefined, {
      routes: () => [own],
      routeClasses: () => ({
        facts: () => ({}),
        routeCapabilities: () => ({ [OWN]: { qwen3: 'light' } }),
        table: async () => table,
      }),
    });
    const res = await stand.get('/v1/routes');
    expect(res.status).toBe(200);
    const body = (await res.json()) as RoutesReply;
    const [route] = body.routes;
    const byId = Object.fromEntries((route?.models ?? []).map((m) => [m.id, m.capability]));
    // Своя модель с классом из конфига: класс назван человеком, но делегат разжалован обучением.
    expect(byId.qwen3).toMatchObject({ class: 'light', source: 'learned' });
    expect(byId.qwen3?.demoted?.[0]?.why).toContain('below');
    expect(byId.qwen3?.demoted?.[0]?.basis).toBe('route');
    // Охват разжалования по проводу (F-174): пара ключа обучения, а не «понижен везде».
    expect(byId.qwen3?.demoted?.map((d) => [d.project, d.role])).toEqual([['r1', 'mechanical']]);
    // Модель без класса нигде не получает выдуманного — источник «нет».
    expect(byId.plain?.source).toBe('none');
    expect(body.rings?.window).toBe(20);
    expect(body.rings?.rings).toEqual([
      expect.objectContaining({
        project: 'r1',
        role: 'mechanical',
        capability: 'light',
        samples: 10,
        passed: 5,
        rate: 0.5,
        arms: { ceiling: 0, lowered: 0, delegated: 10 },
      }),
    ]);
  });

  it('a table that cannot be read leaves the classes and empties the rings', async () => {
    stand = await startStand(undefined, {
      routes: () => [own],
      routeClasses: () => ({
        facts: () => ({}),
        routeCapabilities: () => ({ [OWN]: { qwen3: 'light' } }),
        table: async () => {
          throw new Error('table unreadable');
        },
      }),
    });
    const body = (await (await stand.get('/v1/routes')).json()) as RoutesReply;
    expect(body.routes[0]?.models?.[0]?.capability).toMatchObject({
      class: 'light',
      source: 'you',
    });
    // Кольца нет совсем: «не прочитано» экран не путает с «проб нет» (F-176).
    expect(body.rings).toBeUndefined();
  });

  it('a cold model is demoted on the screen by the class prior, as the step judge does (F-27)', async () => {
    // Своих проб у qwen3 нет вовсе; класс light на соседнем маршруте — 10 проб, 2 успешные.
    const elsewhere: LearnedKey = { ...key, route: 'local:other', model: 'x' };
    const cold = {
      firstPass: {
        [keyOf(elsewhere)]: Array.from({ length: 10 }, (_, i) => sample(i, { passed: i < 2 })),
      },
      firstPassKeys: { [keyOf(elsewhere)]: elsewhere },
    } as unknown as LearnedTable;
    stand = await startStand(undefined, {
      routes: () => [own],
      routeClasses: () => ({
        facts: () => ({}),
        routeCapabilities: () => ({ [OWN]: { qwen3: 'light' } }),
        table: async () => cold,
      }),
    });
    const body = (await (await stand.get('/v1/routes')).json()) as RoutesReply;
    const byId = Object.fromEntries(
      (body.routes[0]?.models ?? []).map((m) => [m.id, m.capability]),
    );
    expect(byId.qwen3).toMatchObject({ class: 'light', source: 'learned' });
    expect(byId.qwen3?.demoted?.[0]?.why).toContain('light capability prior');
    expect(byId.qwen3?.demoted?.[0]?.basis).toBe('capability');
    // Модель без класса: априора нет, холодная не судится.
    expect(byId.plain).toMatchObject({ source: 'none' });
    expect(byId.plain?.demoted).toBeUndefined();
  });

  it('FP-3: a project delegation without its own promotion judges by the default window, as the step judge does', async () => {
    stand = await startStand(undefined, {
      routes: () => [own],
      routeClasses: () => ({
        facts: () => ({}),
        routeCapabilities: () => ({ [OWN]: { qwen3: 'light' } }),
        table: async () => table,
      }),
    });
    // Машина сужает окно до 4 последних проб (все зелёные), проект пишет свой раздел делегирования без
    // `promotion`: раздел проекта заменяет раздел машины целиком (P203), у суда единицы окно — по умолчанию.
    mkdirSync(dirname(stand.layout.config), { recursive: true });
    writeFileSync(
      stand.layout.config,
      JSON.stringify({
        lead: {
          defaults: {
            delegation: { enabled: true, promotion: { threshold: 0.85, window: 4, minSamples: 2 } },
          },
          projects: { r1: { delegation: { enabled: true } } },
        },
      }),
    );
    const body = (await (await stand.get('/v1/routes')).json()) as RoutesReply;
    const qwen = body.routes[0]?.models?.find((m) => m.id === 'qwen3')?.capability;
    // По умолчанию окно 20: 5 удач из 10 проб — ниже порога, делегат разжалован (по окну машины не был бы).
    expect(qwen?.demoted?.map((d) => d.project)).toEqual(['r1']);
  });

  describe('F-40: a project with its own class row is judged by that class, as the step judge does', () => {
    // Соседний маршрут: 10 проб класса light, удачных 2 — априор холодной модели класса light ниже порога.
    const elsewhere: LearnedKey = { ...key, route: 'local:other', model: 'x' };
    const lightPrior = {
      firstPass: {
        [keyOf(elsewhere)]: Array.from({ length: 10 }, (_, i) => sample(i, { passed: i < 2 })),
      },
      firstPassKeys: { [keyOf(elsewhere)]: elsewhere },
    } as unknown as LearnedTable;

    async function qwenWith(
      machineClass: 'light' | 'strong',
      projectClass: 'light' | 'strong',
    ): Promise<NonNullable<RoutesReply['routes'][number]['models']>[number]['capability']> {
      stand = await startStand(undefined, {
        routes: () => [own],
        routeClasses: () => ({
          facts: () => ({}),
          routeCapabilities: () => ({ [OWN]: { qwen3: machineClass } }),
          table: async () => lightPrior,
        }),
      });
      mkdirSync(dirname(stand.layout.config), { recursive: true });
      writeFileSync(
        stand.layout.config,
        JSON.stringify({
          lead: {
            projects: {
              r1: { delegation: { capabilities: [{ model: 'qwen3', capability: projectClass }] } },
            },
          },
        }),
      );
      const body = (await (await stand.get('/v1/routes')).json()) as RoutesReply;
      return body.routes[0]?.models?.find((m) => m.id === 'qwen3')?.capability;
    }

    it('a project row raising the class to strong: no light prior applies to it, the screen does not demote', async () => {
      const got = await qwenWith('light', 'strong');
      expect(got?.projects).toEqual([{ repoKey: 'r1', class: 'strong' }]);
      expect(got?.demoted).toBeUndefined();
    });

    it('a project row lowering the class to light: the light prior demotes the pair the machine class would spare', async () => {
      const got = await qwenWith('strong', 'light');
      expect(got?.projects).toEqual([{ repoKey: 'r1', class: 'light' }]);
      expect(got?.demoted?.map((d) => [d.project, d.role, d.basis])).toEqual([
        ['r1', 'mechanical', 'capability'],
      ]);
    });
  });

  it('F-184: only a read token reads the routes with the rings: no token and the session token are refused, the core and the panel bearer tokens are taken', async () => {
    stand = await startStand(undefined, {
      routes: () => [own],
      routeClasses: () => ({
        facts: () => ({}),
        routeCapabilities: () => ({}),
        table: async () => table,
      }),
    });
    expect((await stand.get('/v1/routes', '')).status).toBe(401);
    expect((await stand.get('/v1/routes', TOKENS.session)).status).toBe(401);
    expect((await stand.get('/v1/routes', TOKENS.core)).status).toBe(200);
    // `panel-bearer` входит в `READ_TOKENS`: токен панели читает те же ручки чтения.
    expect((await stand.get('/v1/routes', TOKENS.panel)).status).toBe(200);
  });
});
