import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AppStore } from '../../lib/app-store/app-store.ts';
import type { ServerContext } from '../../context.ts';
import type { RunLike } from '../../domains/chat/ChatRunRegistry/ChatRunRegistry.ts';
import { registerChatRunRoutes } from '../../routes/chat/run-routes/run-routes.ts';
import {
  LOCAL_CONSUMERS,
  LOCAL_PLATFORM_ID,
  LOCAL_PLATFORM_TOKEN,
  localLeanRules,
  localPlatformSettings,
} from '../../domains/local-models/connect.ts';
import { defaultPlatformRules } from '@agentdeck/contracts/platform';
import { writePlatform, writeToken } from '../../domains/platform/store/store.ts';
import { platformSchema } from '../../providers/settings-validation/settings-validation.ts';
import { createRuntime, type Runtime } from './runtime.ts';
import {
  listeningGateway,
  memoryContours,
  type MemoryContours,
} from '../../domains/platform/contours/__fixtures__/memory-contours.ts';
import { GUARD_TWINS } from '../../domains/kit/service.ts';
import type { RunOptions } from '../../domains/chat/run-options/run-options.ts';
import { carryOfRunOptions } from '../../domains/chat/core-run/session-carry.ts';

/**
 * Набор панели (В2) на проводке сборки: облачный Claude — без контура, без
 * локальной модели — получает флаг плагина по режиму со страницы. Юнит-тесты
 * `KitService` зеленеют и тогда, когда `runRoute` в `runtime.ts` набор не зовёт
 * или реестр теряет `route.kit`; здесь путь настоящий — маршрут отправки,
 * реестр прогонов, `runRoute` сборки, `KitService` на диске. Подменён только
 * процесс CLI (фабрика прогонов реестра): его опции и есть предмет. Шлюз контуров держит ядро
 * (этап 10, C3d): учёт контуров ядра подставлен (`memoryContours`), шлюз человека «слушает» на
 * `GATEWAY_PORT` — трафика нет, прогон поддельный; слушатель проверяют тесты ядра
 * (`apps/core/src/hop-host/user-gateway*.integration.test.ts`).
 */

const GATEWAY_PORT = 5_179;

interface Started {
  args: string[];
  env: Record<string, string>;
  /** Блок набора к системному промпту (`platformAppend`). */
  append: string;
  /** MCP-серверы, взятые человеком для локального прогона (L4). */
  mcp: { ids: string[]; config: unknown } | undefined;
  /** Опции старта целиком — из них ядру уходит перенос сеанса (`carryOfRunOptions`). */
  options: RunOptions;
}

describe('набор панели доезжает до прогона облачного Claude (runtime runRoute)', () => {
  let root: string;
  let project: string;
  let runtime: Runtime;
  let app: FastifyInstance;
  let started: Started[];
  let store: AppStore;
  let contours: MemoryContours;

  beforeEach(async () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cc-rt-kit-')));
    const appData = join(root, 'agentdeck');
    mkdirSync(appData, { recursive: true });
    project = join(root, 'project');
    mkdirSync(project);
    writeFileSync(join(root, 'settings.json'), '{}', 'utf8');
    store = new AppStore(appData);
    const ctx = {
      store,
      location: {
        paths: {
          root,
          appData,
          settings: join(root, 'settings.json'),
          settingsLocal: join(root, 'settings.local.json'),
          claudeMd: join(root, 'CLAUDE.md'),
          secretsEnv: join(root, '.mcp-secrets.env'),
          skills: join(root, 'skills'),
          hooks: join(root, 'hooks'),
          mcpConfig: join(root, '.claude.json'),
        },
      },
      backupDir: join(root, 'backups'),
      pricing: { current: () => ({ entries: [] }) },
      models: { current: () => ({ models: [] }) },
    } as unknown as ServerContext;
    // Каталог локальных моделей — свой: выбор MCP и состояние сервиса пишутся в
    // state.json, и без этого тест писал бы в настоящий каталог панели.
    process.env.AGENTDECK_LOCAL_MODELS_DIR = join(root, 'local-models');
    contours = memoryContours();
    runtime = createRuntime(ctx, 'http://127.0.0.1:1', { contours });

    started = [];
    const fake = (): RunLike => ({
      start: async (options, onEvent) => {
        started.push({
          args: options.platformArgs ?? [],
          env: options.platformEnv ?? {},
          append: options.platformAppend ?? '',
          mcp: options.platformMcp,
          options,
        });
        onEvent({ kind: 'text', text: 'ок' });
        onEvent({ kind: 'done', costUsd: 0, durationMs: 1, sessionId: `s-${started.length}` });
      },
      stop: () => undefined,
    });
    (runtime.chatRuns as unknown as { createRun: () => RunLike }).createRun = fake;

    app = Fastify();
    registerChatRunRoutes(app, ctx, runtime.chatRuns, runtime.chatSession);
    await app.ready();
  });

  afterEach(async () => {
    runtime.chatRuns.stopAll();
    runtime.shutdown();
    delete process.env.AGENTDECK_LOCAL_MODELS_DIR;
    await app.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  async function send(chatId: string): Promise<Started | undefined> {
    const response = await app.inject({
      method: 'POST',
      url: '/api/chat/send',
      payload: { chatId, prompt: 'скажи ок', projectPath: project },
    });
    expect(response.statusCode).toBe(200);
    for (let i = 0; i < 100 && runtime.chatRuns.isRunning(chatId); i += 1) {
      await new Promise((done) => setTimeout(done, 20));
    }
    return started.at(-1);
  }

  const kitDir = (mode: string) =>
    join(root, 'agentdeck', 'kit', 'effective', mode, 'agentdeck-kit');

  it('«глобальные» — только набор-страховка стражей, без варианта правил; свои стражи — ни флага', async () => {
    runtime.kit.setMode('claude', 'global');
    const run = await send('глобальный');
    expect(run).toBeDefined();
    expect(run?.args).toEqual(['--plugin-dir', kitDir('guards')]);
    expect(run?.env.AGENTDECK_KIT_VARIANT).toBeUndefined();
    // Слой человека держит свои стражи (`GUARD_TWINS`) — набор не подключается вовсе.
    mkdirSync(join(root, 'hooks', 'lib'), { recursive: true });
    for (const twin of new Set(Object.values(GUARD_TWINS)))
      writeFileSync(join(root, 'hooks', 'lib', `${twin}.mjs`), '// own guard');
    expect((await send('глобальный-2'))?.args).toEqual([]);
  });

  it('«оба» — --plugin-dir собранного набора и стандартный вариант', async () => {
    runtime.kit.setMode('claude', 'hybrid');
    const run = await send('гибрид');
    expect(run?.args).toEqual(['--plugin-dir', kitDir('hybrid')]);
    expect(run?.env.AGENTDECK_KIT_VARIANT).toBe('standard');
  });

  it('«оба»: спор одноимённого навыка решает выбор человека — по умолчанию ваш, «из набора» — навык набора и строка сеансу', async () => {
    // Одноимённый навык в слое человека — тот же, что в наборе.
    mkdirSync(join(root, 'skills', 'ticket-delivery-2'), { recursive: true });
    writeFileSync(join(root, 'skills', 'ticket-delivery-2', 'SKILL.md'), '# мой', 'utf8');
    const kitSkill = join(kitDir('hybrid'), 'skills', 'ticket-delivery-2', 'SKILL.md');
    runtime.kit.setMode('claude', 'hybrid');

    // Выбора нет: копия набора уступила, сеанс о ней не слышит.
    const yielded = await send('спор-ваш');
    expect(existsSync(kitSkill)).toBe(false);
    expect(yielded?.append).not.toContain('agentdeck-kit:');

    // «Из набора»: навык набора в собранном каталоге, сеансу — строка, какой из двух звать.
    runtime.kit.setWinner('skills/ticket-delivery-2/SKILL.md', 'kit');
    const won = await send('спор-набор');
    expect(existsSync(kitSkill)).toBe(true);
    expect(won?.append).toContain('agentdeck-kit:ticket-delivery-2');
    // Строка доезжает до ядра в переносе сеанса — файлом брифа у CLI.
    const carried = won ? carryOfRunOptions(won.options) : undefined;
    expect(carried?.ok && carried.carry.session.append).toContain(
      'agentdeck-kit:ticket-delivery-2',
    );

    // Обратно «ваш»: копия набора снова уступает, строки нет.
    runtime.kit.setWinner('skills/ticket-delivery-2/SKILL.md', 'user');
    const back = await send('спор-снова-ваш');
    expect(existsSync(kitSkill)).toBe(false);
    expect(back?.append).not.toContain('agentdeck-kit:');
  });

  it('«только наш» — плагин и снятый источник user; смена режима — со следующего сообщения', async () => {
    runtime.kit.setMode('claude', 'ours');
    expect((await send('наш'))?.args).toEqual([
      '--plugin-dir',
      kitDir('ours'),
      '--setting-sources',
      'project,local',
    ]);
    runtime.kit.setMode('claude', 'global');
    expect((await send('наш-2'))?.args).toEqual(['--plugin-dir', kitDir('guards')]);
  });

  /** Контур заведён так же, как его заводит «Скачать и подключить» (`connect.ts`); шлюз ядра слушает. */
  /** `lean` — облегчённый набор, который человек включает на карточке контура (по умолчанию полный, L6). */
  function connectLocal(lean = false): void {
    const appData = join(root, 'agentdeck');
    const settings = platformSchema.parse(
      localPlatformSettings({
        baseUrl: 'http://127.0.0.1:11435',
        model: 'qwen3-coder:30b',
        title: 'Локальная модель',
        consumers: LOCAL_CONSUMERS,
        ...(lean ? { rules: { platform: defaultPlatformRules(), ours: localLeanRules() } } : {}),
      }),
    );
    writePlatform(store, settings);
    writeToken(appData, LOCAL_PLATFORM_ID, LOCAL_PLATFORM_TOKEN);
    store.updateSettings({ activePlatformId: LOCAL_PLATFORM_ID });
    contours.setUserGateway(listeningGateway(GATEWAY_PORT));
  }

  it('контур локальной модели — локальный вариант правил и вызовы инструментов по одному', async () => {
    connectLocal();
    try {
      runtime.kit.setMode('claude', 'hybrid');
      const run = await send('локальный');
      expect(run?.args).toContain('--plugin-dir');
      expect(run?.env.ANTHROPIC_BASE_URL).toContain(
        `127.0.0.1:${GATEWAY_PORT}/${LOCAL_PLATFORM_ID}/`,
      );
      expect(run?.env.AGENTDECK_KIT_VARIANT).toBe('local');
      expect(run?.env.CLAUDE_CODE_MAX_TOOL_USE_CONCURRENCY).toBe('1');
    } finally {
      contours.setUserGateway(null);
    }
  });

  it('локальный контур при «глобальных»: окно и ограничения в окружении, дисциплина — допиской, набор не подключён', async () => {
    connectLocal();
    try {
      runtime.kit.setMode('claude', 'global');
      const run = await send('локальный-глобальный');
      // Полный набор не подключён — только стражи, которых нет в слое человека.
      expect(run?.args).toEqual(['--plugin-dir', kitDir('guards')]);
      // Окно — то, что отдаёт сервис моделей (запись о запущенном сервере либо наименьшее
      // окно агента); сам выбор окна проверяет `local-models.run-env.test.ts`.
      const window = runtime.localModels.runEnv();
      expect(Number(window.CLAUDE_CODE_MAX_CONTEXT_TOKENS)).toBeGreaterThanOrEqual(32_768);
      expect(run?.env).toMatchObject(window);
      expect(run?.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe(
        run?.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS,
      );
      expect(run?.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe('8192');
      expect(run?.env.CLAUDE_CODE_MAX_TOOL_USE_CONCURRENCY).toBe('1');
      expect(run?.append).toContain('Local model discipline');
    } finally {
      contours.setUserGateway(null);
    }
  });

  it('полный набор по умолчанию (L6): локальный прогон берёт MCP обычным путём, без своего файла', async () => {
    writeFileSync(
      join(root, '.claude.json'),
      JSON.stringify({ mcpServers: { gitlab: { command: 'gitlab-mcp' } } }),
      'utf8',
    );
    runtime.localModels.mcpPick(project, ['gitlab']);
    runtime.kit.setMode('claude', 'global');
    connectLocal();
    try {
      const run = await send('локальный-полный');
      expect(run?.args).not.toContain('--strict-mcp-config');
      expect(run?.mcp).toBeUndefined();
    } finally {
      contours.setUserGateway(null);
    }
  });

  it('облегчённый набор: MCP-сервер, взятый в проекте, едет локальному прогону и только ему', async () => {
    writeFileSync(
      join(root, '.claude.json'),
      JSON.stringify({ mcpServers: { gitlab: { command: 'gitlab-mcp' } } }),
      'utf8',
    );
    runtime.localModels.mcpPick(project, ['gitlab']);
    runtime.kit.setMode('claude', 'global');
    // Облачный прогон того же проекта MCP получает обычным путём — своего файла нет.
    expect((await send('облачный-mcp'))?.mcp).toBeUndefined();
    connectLocal(true);
    try {
      const run = await send('локальный-mcp');
      expect(run?.args).toContain('--strict-mcp-config');
      expect(run?.mcp).toEqual({
        ids: ['gitlab'],
        config: { mcpServers: { gitlab: { command: 'gitlab-mcp' } } },
      });
    } finally {
      contours.setUserGateway(null);
    }
  });

  it('облачный Claude: ни окна локальной модели, ни дисциплины', async () => {
    runtime.kit.setMode('claude', 'global');
    const run = await send('облачный');
    expect(run?.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBeUndefined();
    expect(run?.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined();
    expect(run?.append).toBe('');
  });

  it('режим с набором: дисциплину несёт хук плагина, допиской она не дублируется', async () => {
    connectLocal();
    try {
      runtime.kit.setMode('claude', 'hybrid');
      const run = await send('локальный-гибрид');
      expect(run?.append).toBe('');
      expect(run?.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeDefined();
    } finally {
      contours.setUserGateway(null);
    }
  });
});
