import { ESCALATE_LINE } from '@agentdeck/contracts/model-cascade';
import { childStageExtra } from '../../../domains/chat/group-run-lines/group-run-lines.ts';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { PlatformRunConsumer } from '@agentdeck/contracts/platform-consumers';
import { AppStore } from '../../../lib/app-store/app-store.ts';
import type { ServerContext } from '../../../context.ts';
import {
  ChatRunRegistry,
  type RunLike,
} from '../../../domains/chat/ChatRunRegistry/ChatRunRegistry.ts';
import { ChatSession } from '../../../domains/chat/ChatSession/ChatSession.ts';
import { sandboxRoot } from '../../../domains/chat/ChatArtifacts/ChatArtifacts.ts';
import { AUTONOMOUS_PERMISSION_MODE } from '../../../domains/chat/ChatWorkspace/ChatWorkspace.ts';
import { registerChatRunRoutes } from './run-routes.ts';
import { stageAppendPrompt } from '../../../domains/chat/ChatCascadeStages/ChatCascadeStages.ts';

/**
 * Отправка сообщения поверх НАСТОЯЩЕГО маршрута: чем именно прогон спрашивает
 * маршрут контура (Т3, потребители). Заглушен только сам CLI — всё остальное
 * (тело запроса, рабочая папка, реестр) настоящее, потому что вопрос ровно в
 * том, что доедет до реестра из HTTP-запроса.
 */
describe('маршрут отправки: потребитель контура', () => {
  let root: string;
  let app: FastifyInstance;
  let store: AppStore;
  let registry: ChatRunRegistry;
  let asked: PlatformRunConsumer[];
  let prompts: (string | undefined)[];
  let modes: (string | undefined)[];
  let runModels: (string | undefined)[];
  let catalog: unknown[];
  const PLAIN = 'run-origin-plain';
  const CHILD = 'run-origin-child';

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'cc-run-origin-'));
    mkdirSync(join(root, 'agentdeck'), { recursive: true });
    mkdirSync(join(root, 'projects'), { recursive: true });
    mkdirSync(join(root, 'work'), { recursive: true });
    asked = [];
    prompts = [];
    modes = [];
    runModels = [];
    catalog = [];
    store = new AppStore(join(root, 'agentdeck'));
    // Прогон-заглушка: называет сессию и сразу заканчивается, иначе поток SSE
    // остался бы открытым и запрос не вернулся бы вовсе.
    registry = new ChatRunRegistry((): RunLike => ({
      start: (options, onEvent) => {
        prompts.push(options.appendSystemPrompt);
        modes.push(options.permissionMode);
        runModels.push(options.model);
        onEvent({
          kind: 'session',
          sessionId: options.sessionId ?? 'sess',
          model: options.model ?? '',
          tools: 0,
        });
        return Promise.resolve();
      },
      stop: () => undefined,
    }));
    registry.setPlatformRouting((origin) => {
      asked.push(origin);
      return { env: {} };
    });
    const ctx = {
      store,
      location: {
        paths: {
          root,
          settings: join(root, 'settings.json'),
          settingsLocal: join(root, 'settings.local.json'),
          appData: join(root, 'agentdeck'),
        },
      },
      backupDir: join(root, 'backups'),
      pricing: { current: () => ({ entries: [] }) },
      models: { current: () => ({ models: catalog }) },
    } as unknown as ServerContext;
    app = Fastify();
    registerChatRunRoutes(app, ctx, registry, new ChatSession(registry));
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
    // Папку вложений маршрут заводит в домашнем каталоге на каждую отправку —
    // за собой убираем, чужого там не трогаем.
    for (const id of [PLAIN, CHILD])
      rmSync(join(sandboxRoot(), id), { recursive: true, force: true });
  });

  const send = (chatId: string) =>
    app.inject({
      method: 'POST',
      url: '/api/chat/send',
      payload: { chatId, prompt: 'привет', projectPath: join(root, 'work') },
    });

  /**
   * Живой прогон 29.09: в шапке выбран «Sonnet», а шёл Sonnet 5 — вышедший
   * накануне Sonnet 5.5 CLI по алиасу не берёт. Алиас разворачивает панель.
   */
  describe('модель из шапки', () => {
    const family = (id: string, releaseDate: string) => ({
      id,
      name: id,
      family: 'claude-sonnet',
      vendor: 'anthropic',
      releaseDate,
    });
    const sendModel = (model: string) =>
      app.inject({
        method: 'POST',
        url: '/api/chat/send',
        payload: { chatId: PLAIN, prompt: 'привет', projectPath: join(root, 'work'), model },
      });

    it('алиас «sonnet» уходит свежей моделью семейства из каталога', async () => {
      catalog = [
        family('claude-sonnet-5-5', '2026-05-01'),
        family('claude-sonnet-6', '2026-09-28'),
      ];
      await sendModel('sonnet');
      expect(runModels).toEqual(['claude-sonnet-6']);
    });

    it('конкретное имя — точный выбор человека, едет как есть', async () => {
      catalog = [
        family('claude-sonnet-5-5', '2026-05-01'),
        family('claude-sonnet-6', '2026-09-28'),
      ];
      await sendModel('claude-sonnet-5-5');
      expect(runModels).toEqual(['claude-sonnet-5-5']);
    });

    it('каталога нет — алиас едет как есть: прогон с ним заведомо запустится', async () => {
      await sendModel('sonnet');
      expect(runModels).toEqual(['sonnet']);
    });
  });

  it('обычный разговор идёт потребителем «Чат»', async () => {
    const response = await send(PLAIN);

    expect(response.statusCode).toBe(200);
    expect(asked).toEqual(['chat']);
  });

  it('разговор со связью разделения идёт потребителем «Группы»', async () => {
    // Связь заводит разделение; здесь она уже есть — как у ребёнка, которому
    // человек пишет руками вторым сообщением.
    store.setChatLink(CHILD, {
      parentChatId: 'parent',
      title: 'группа',
      createdAt: new Date().toISOString(),
    });

    const response = await send(CHILD);

    expect(response.statusCode).toBe(200);
    expect(asked).toEqual(['groups']);
  });

  describe('режим прав ответа человека', () => {
    const sendEdits = (chatId: string) =>
      app.inject({
        method: 'POST',
        url: '/api/chat/send',
        payload: { chatId, prompt: 'да', projectPath: join(root, 'work'), allowEdits: true },
      });

    it('ответ в чате группы продолжает её в авторежиме, а не в acceptEdits', async () => {
      // Живой прогон 24.09.2026: ответ человека в группе поднимал её в
      // `acceptEdits`, и она вставала на карточке прав, которой не видно.
      store.setChatLink(CHILD, {
        parentChatId: 'parent',
        title: 'группа',
        createdAt: new Date().toISOString(),
      });

      await sendEdits(CHILD);

      expect(modes).toEqual([AUTONOMOUS_PERMISSION_MODE]);
    });

    it('обычный чат с правом правок по умолчанию идёт в авторежиме CLI', async () => {
      // Владелец, 24.09.2026: в `acceptEdits` отдельная задача вставала на
      // карточке ради `git status`. По умолчанию — как авторежим Claude Code.
      await sendEdits(PLAIN);

      expect(modes).toEqual([AUTONOMOUS_PERMISSION_MODE]);
    });
  });

  // Живой прогон 25.09 (O1): ответ человека в чат группы получал инструкцию
  // предложить разделение и потому не совпадал подписью с живым процессом звена
  // — каждый ответ шёл холодным `--resume`, ~30 с до CLI.
  it('ответ человека в чат группы несёт дописку её звена, без инициативы разделения', async () => {
    const link = {
      parentChatId: 'parent',
      title: 'группа',
      stage: 'work' as const,
      kind: 'mechanical',
      lowered: true,
      createdAt: new Date().toISOString(),
    };
    store.setChatLink(CHILD, link);

    const response = await send(CHILD);

    expect(response.statusCode).toBe(200);
    expect(prompts[0] ?? '').not.toContain('agentdeck:split');
    expect(prompts[0]).toBe(
      stageAppendPrompt(
        { stage: 'work', link },
        store.getSettings(),
        childStageExtra('work', undefined),
      ),
    );
    // Работе звена сказано, как поднять критическое в главный чат (раунд 3).
    expect(prompts[0]).toContain(ESCALATE_LINE);
  });

  describe('доставка до MR', () => {
    // Доставка действует только там, где MR есть куда создать: репозиторий с
    // удалённым. Сам удалённый не нужен — git отвечает по записи в конфиге.
    beforeEach(() => {
      const work = join(root, 'work');
      execFileSync('git', ['init', '-b', 'main'], { cwd: work });
      execFileSync('git', ['remote', 'add', 'origin', 'https://example.com/repo.git'], {
        cwd: work,
      });
    });

    it('обычный чат проекта получает строку доставки', async () => {
      const response = await send(PLAIN);

      expect(response.statusCode).toBe(200);
      expect(prompts[0]).toContain('enabled delivery up to an MR on this project');
    });

    it('ребёнок разделения её не получает: доставка — в задании группы', async () => {
      store.setChatLink(CHILD, {
        parentChatId: 'parent',
        title: 'группа',
        createdAt: new Date().toISOString(),
      });

      const response = await send(CHILD);

      expect(response.statusCode).toBe(200);
      expect(prompts[0] ?? '').not.toContain('delivery up to an MR');
    });
  });
});
