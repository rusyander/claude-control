import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AppStore } from '../../lib/app-store/app-store.ts';
import { PricingStore } from '../../domains/analytics/pricing-source.ts';
import type { ServerContext } from '../../context.ts';
import { registerAnalyticsRoutes } from './analytics-routes.ts';

// Обход процессов машины в этих проверках не нужен — речь про кэш отчёта.
vi.mock('../../domains/analytics/runtime.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../domains/analytics/runtime.ts')>()),
  getRunningAgents: vi.fn(async () => []),
  getSkillUsage: vi.fn(() => []),
}));

/**
 * Настоящий сканер, но с счётчиком запусков и подменой времени: «обход стоил
 * девяносто секунд» воспроизводится сдвигом часов внутри вызова, а не ожиданием.
 */
const scanProbe = vi.hoisted(() => ({
  runs: 0,
  failNext: false,
  tick: undefined as undefined | (() => void),
}));
vi.mock('../../domains/analytics/scanner.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../domains/analytics/scanner.ts')>();
  return {
    ...original,
    scanAnalyticsOffThread: async (...args: Parameters<typeof original.scanAnalyticsOffThread>) => {
      scanProbe.runs += 1;
      if (scanProbe.failNext) {
        scanProbe.failNext = false;
        throw new Error('обход упал');
      }
      const report = await original.scanAnalyticsOffThread(...args);
      scanProbe.tick?.();
      return report;
    },
  };
});

/**
 * Кэш отчёта аналитики. Полный обход транскриптов стоит секунд, а на десятках
 * гигабайт — минут, поэтому открытие страницы и возврат к уже смотренному
 * периоду берут готовый отчёт; новые записи подхватываются по истечении срока
 * или по принудительному обновлению.
 */
describe('кэш отчёта аналитики', () => {
  const roots: string[] = [];
  const apps: FastifyInstance[] = [];
  let configRoot = '';

  const entry = (id: string, input: number): string =>
    `${JSON.stringify({
      type: 'assistant',
      timestamp: new Date().toISOString(),
      sessionId: 'sess',
      cwd: '/work/a',
      message: { id, model: 'claude-opus-4-8', usage: { input_tokens: input, output_tokens: 0 } },
    })}\n`;

  const build = (): FastifyInstance => {
    configRoot = mkdtempSync(join(tmpdir(), 'cc-analytics-cache-'));
    roots.push(configRoot);
    const appData = join(configRoot, 'agentdeck');
    mkdirSync(appData, { recursive: true });
    mkdirSync(join(configRoot, 'projects', 'proj'), { recursive: true });
    writeFileSync(join(configRoot, 'projects', 'proj', 'a.jsonl'), entry('msg-a', 100));

    const ctx = {
      location: {
        paths: { root: configRoot, appData, mcpConfig: join(configRoot, '.claude.json') },
      },
      store: new AppStore(appData),
      pricing: new PricingStore(appData),
    } as unknown as ServerContext;
    const instance = Fastify();
    registerAnalyticsRoutes(instance, ctx);
    apps.push(instance);
    return instance;
  };

  const input = async (instance: FastifyInstance, query = ''): Promise<number> =>
    (await instance.inject({ method: 'GET', url: `/api/analytics${query}` })).json().overall.input;

  beforeEach(() => {
    scanProbe.runs = 0;
    scanProbe.tick = undefined;
    scanProbe.failNext = false;
    vi.useFakeTimers({ toFake: ['Date'] });
  });

  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(apps.map((instance) => instance.close()));
    apps.length = 0;
    for (const dir of roots) rmSync(dir, { recursive: true, force: true });
    roots.length = 0;
  });

  it('обход дольше срока кэша всё равно кэшируется — срок идёт от готового отчёта', async () => {
    const instance = build();
    // Обход «длился» 90 секунд, больше срока жизни кэша в 60.
    scanProbe.tick = () => vi.setSystemTime(Date.now() + 90_000);

    await input(instance);
    await input(instance);

    expect(scanProbe.runs).toBe(1);
  });

  it('одновременные запросы одного периода делят один обход', async () => {
    const instance = build();

    const totals = await Promise.all([input(instance), input(instance), input(instance)]);

    expect(totals).toEqual([100, 100, 100]);
    expect(scanProbe.runs).toBe(1);
  });

  it('возврат к прежнему периоду не пересчитывает его заново', async () => {
    const instance = build();

    await input(instance, '?days=7');
    await input(instance, '?days=30');
    await input(instance, '?days=7');

    expect(scanProbe.runs).toBe(2);
  });

  it('новый транскрипт подхватывается после срока кэша, но не раньше', async () => {
    const instance = build();
    expect(await input(instance)).toBe(100);

    writeFileSync(join(configRoot, 'projects', 'proj', 'b.jsonl'), entry('msg-b', 5));

    vi.setSystemTime(Date.now() + 30_000);
    expect(await input(instance)).toBe(100);
    expect(scanProbe.runs).toBe(1);

    vi.setSystemTime(Date.now() + 31_000);
    expect(await input(instance)).toBe(105);
    expect(scanProbe.runs).toBe(2);
  });

  it('refresh=true подхватывает новый транскрипт сразу', async () => {
    const instance = build();
    expect(await input(instance)).toBe(100);

    writeFileSync(join(configRoot, 'projects', 'proj', 'b.jsonl'), entry('msg-b', 5));

    expect(await input(instance, '?refresh=true')).toBe(105);
    expect(scanProbe.runs).toBe(2);
  });

  it('упавший обход не залипает: следующий запрос начинает новый', async () => {
    const instance = build();
    scanProbe.failNext = true;

    const failed = await instance.inject({ method: 'GET', url: '/api/analytics' });
    expect(failed.statusCode).toBe(500);

    expect(await input(instance)).toBe(100);
    expect(scanProbe.runs).toBe(2);
  });
});
