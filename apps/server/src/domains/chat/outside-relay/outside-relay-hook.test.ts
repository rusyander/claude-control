import { execFile } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OutsideRelay } from './outside-relay.ts';

/**
 * Хук `PostToolUse` стоит на каждом шаге каждой сессии в терминале. Без флага
 * сессии он не должен ходить на сервер, а с флагом — обязан забрать сообщение:
 * промах здесь — либо HTTP на каждом шаге, либо сообщение с телефона, которое
 * агент получит только в конце хода. Проверка — настоящим процессом хука против
 * настоящей очереди за локальным HTTP-сервером.
 */

const HOOK = join(dirname(fileURLToPath(import.meta.url)), 'outside-relay-hook.mjs');

let home: string;
let server: Server;
let base: string;
let relay: OutsideRelay;
let takes: number;
let bodies: Record<string, unknown>[];
let urls: string[];

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'relay-hook-'));
  writeFileSync(join(home, 'api-token'), 'tok');
  takes = 0;
  bodies = [];
  urls = [];
  relay = new OutsideRelay({
    enabled: () => true,
    ownSession: () => false,
    flagDir: join(home, 'outside-queue'),
  });
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      takes += 1;
      urls.push(`${req.method} ${req.url}`);
      bodies.push(JSON.parse(body || '{}') as Record<string, unknown>);
      const { sessionId } = JSON.parse(body || '{}') as { sessionId: string };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ texts: relay.takeMessages(sessionId) }));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
});

afterEach(async () => {
  await new Promise<void>((done) => server.close(() => done()));
  rmSync(home, { recursive: true, force: true });
});

function step(sessionId: string, event = 'PostToolUse'): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'node',
      [HOOK, '--url', base, '--token-file', join(home, 'api-token')],
      // Прогон внутри сессии ядра наследует AGENTDECK_TREE — хук бы молчал.
      { encoding: 'utf8', env: { ...process.env, AGENTDECK_TREE: '' } },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
    child.stdin?.end(JSON.stringify({ hook_event_name: event, session_id: sessionId }));
  });
}

describe('хук сообщений с телефона', () => {
  it('шаг без сообщения не ходит на сервер', async () => {
    expect(await step('sess-1')).toBe('');
    expect(takes).toBe(0);
  });

  it('сообщение в очереди забирается на ближайшем шаге, флаг снимается', async () => {
    relay.queue('sess-1', 'остановись');
    const out = await step('sess-1');
    expect(out).toContain('остановись');
    expect(takes).toBe(1);
    expect(await step('sess-1')).toBe('');
    expect(takes).toBe(1);
  });

  it('флаг чужой сессии не будит эту', async () => {
    relay.queue('sess-2', 'другой');
    expect(await step('sess-1')).toBe('');
    expect(takes).toBe(0);
  });

  it('конец хода спрашивает сервер всегда и называет событие — по нему «Закончил» в Telegram', async () => {
    await step('sess-1', 'Stop');
    expect(takes).toBe(1);
    expect(bodies[0]).toEqual({ sessionId: 'sess-1', event: 'Stop' });
  });

  it('без метки сервера хук спрашивает каждый шаг', async () => {
    rmSync(join(home, 'outside-queue', '.server'));
    await step('sess-1');
    expect(takes).toBe(1);
  });
});

/**
 * Свежая сессия VS Code (живой прогон 25.10, e6600235): хук `PermissionRequest`
 * не нашёл вызов в транскрипте за прежнюю секунду поисков, вопрос не попал в
 * пересылку, и ответ из Telegram ушёл копией сессии в панели. Запись о вызове
 * может лечь на диск позже старта хука — хук ждёт её до ~10 с.
 */
describe('хук вопросов: вызов появляется в транскрипте не сразу', () => {
  const ask = {
    questions: [{ question: 'Какой вариант выбираешь?', options: [{ label: 'Вариант A' }] }],
  };

  function permission(transcript: string, env: NodeJS.ProcessEnv = {}): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = execFile(
        'node',
        [HOOK, '--url', base, '--token-file', join(home, 'api-token')],
        // Прогон внутри сессии ядра наследует AGENTDECK_TREE — хук бы молчал.
        { encoding: 'utf8', env: { ...process.env, AGENTDECK_TREE: '', ...env } },
        (error, stdout) => (error ? reject(error) : resolve(stdout)),
      );
      child.stdin?.end(
        JSON.stringify({
          hook_event_name: 'PermissionRequest',
          session_id: 'sess-vs',
          transcript_path: transcript,
          tool_name: 'AskUserQuestion',
          tool_input: ask,
        }),
      );
    });
  }

  const useLine = (id: string) =>
    JSON.stringify({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id, name: 'AskUserQuestion', input: ask }],
      },
    }) + '\n';

  it('файла транскрипта ещё нет, вызов дописан через 2 с — хук всё равно регистрирует вопрос', async () => {
    const transcript = join(home, 'sess-vs.jsonl');
    const spawnedAt = Date.now();
    let writtenAt = Infinity;
    const late = setTimeout(() => {
      writtenAt = Date.now();
      writeFileSync(transcript, useLine('toolu_late'));
    }, 2000);
    try {
      await permission(transcript);
    } finally {
      clearTimeout(late);
    }
    expect(urls).toEqual(['POST /api/outside/asks']);
    expect(bodies[0]).toMatchObject({ toolUseId: 'toolu_late', sessionId: 'sess-vs' });
    // Старт хука, а не миг регистрации: мост агента спрашивал панель тогда, за 2 с до записи.
    const startedAt = (bodies[0] as { startedAt?: number }).startedAt ?? NaN;
    expect(startedAt).toBeGreaterThanOrEqual(spawnedAt);
    expect(startedAt).toBeLessThan(writtenAt);
  }, 15_000);

  it('старт хука — миг запуска процесса, а не конец загрузки node: медленный старт не сдвигает отрезок', async () => {
    // Мост и хук панели CLI запускает разом; панель берёт запас до старта 1 с. Загрузка node
    // под нагрузкой бывает дольше — старт, взятый после неё, ушёл бы за вопрос моста.
    const transcript = join(home, 'sess-vs.jsonl');
    writeFileSync(transcript, useLine('toolu_slow'));
    const slow = join(home, 'slow-boot.mjs');
    writeFileSync(slow, 'const until = Date.now() + 1500;\nwhile (Date.now() < until);\n');
    const spawnedAt = Date.now();
    await permission(transcript, {
      NODE_OPTIONS: `--import=${pathToFileURL(slow).href}`,
    });
    expect(bodies[0]).toMatchObject({ toolUseId: 'toolu_slow' });
    const startedAt = (bodies[0] as { startedAt?: number }).startedAt ?? NaN;
    expect(startedAt).toBeGreaterThanOrEqual(spawnedAt);
    expect(startedAt - spawnedAt).toBeLessThan(1_000);
  }, 15_000);

  /**
   * Первый ход свежей сессии VS Code так, как он лёг на диск (018d29ca, f69f30e5,
   * 25.10): ~360 КБ вложений и `api-request-blob` до вызова, вызов — последней
   * строкой, и дописан он позже старта хука. Хвост 512 КБ его покрывает; не
   * хватало только времени.
   */
  it('первый ход: ~360 КБ записей, вызов дописан через 2 с после старта хука — регистрируется', async () => {
    const transcript = join(home, 'sess-vs.jsonl');
    const attachment = (type: string, size: number) =>
      JSON.stringify({
        type: 'attachment',
        entrypoint: 'claude-vscode',
        attachment: { type, content: 'x'.repeat(size) },
      });
    const head = [
      JSON.stringify({ type: 'queue-operation', operation: 'enqueue' }),
      JSON.stringify({ type: 'user', entrypoint: 'claude-vscode', message: { content: 'выбери' } }),
      attachment('skill_listing', 68_000),
      attachment('instructions', 70_000),
      JSON.stringify({ type: 'api-request-shape', body: 'y'.repeat(82_000) }),
      JSON.stringify({ type: 'api-request-blob', body: 'z'.repeat(40_000) }),
      JSON.stringify({ type: 'api-request-blob', body: 'z'.repeat(46_000) }),
      JSON.stringify({ type: 'ai-title', aiTitle: 'Выбор варианта' }),
      JSON.stringify({
        type: 'assistant',
        entrypoint: 'claude-vscode',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Спрошу.' }] },
      }),
    ];
    writeFileSync(transcript, head.join('\n') + '\n');
    const late = setTimeout(() => appendFileSync(transcript, useLine('toolu_append')), 2000);
    try {
      await permission(transcript);
    } finally {
      clearTimeout(late);
    }
    expect(bodies[0]).toMatchObject({ toolUseId: 'toolu_append', sessionId: 'sess-vs' });
  }, 15_000);

  it('вызова так и нет — хук сдаётся сам, в пределах ~10 с, и сервер не зовёт', async () => {
    const started = Date.now();
    await permission(join(home, 'never.jsonl'));
    const spent = Date.now() - started;
    expect(urls).toEqual([]);
    expect(spent).toBeGreaterThanOrEqual(9_000);
    expect(spent).toBeLessThan(14_000);
  }, 20_000);
});

/**
 * Сессия ядра грузит хуки человека (слой `on`), но её разрешения и концы ходов
 * идут через relay ядра: хук панели в ней обязан молчать, иначе задача ядра
 * получала карточку «сессии вне панели». Вызов субагента лежит в его
 * собственном транскрипте — хук находит его там и помечает субагента.
 * Ответ в окне хук отпускает с причиной `pc`: Telegram закроет вопрос сразу.
 */
describe('хук вопросов: ядро, субагенты, ответ в окне', () => {
  let dir: string;
  let panel: Server;
  let panelBase: string;
  let calls: { url: string; body: Record<string, unknown> }[];
  let waitReply: () => unknown;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'relay-hook-sub-'));
    writeFileSync(join(dir, 'api-token'), 'tok');
    calls = [];
    waitReply = () => ({ state: 'decided', behavior: 'allow' });
    panel = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        calls.push({
          url: `${req.method} ${req.url}`,
          body: JSON.parse(body || '{}') as Record<string, unknown>,
        });
        res.setHeader('content-type', 'application/json');
        if (req.url === '/api/outside/asks') return res.end(JSON.stringify({ intercept: true }));
        if (req.url?.includes('/wait')) return res.end(JSON.stringify(waitReply()));
        res.end(JSON.stringify({ ok: true, texts: [] }));
      });
    });
    await new Promise<void>((done) => panel.listen(0, '127.0.0.1', done));
    const address = panel.address();
    panelBase = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  });

  afterEach(async () => {
    await new Promise<void>((done) => panel.close(() => done()));
    rmSync(dir, { recursive: true, force: true });
  });

  const bashInput = { command: 'pnpm db:migrate' };
  const useOf = (id: string) =>
    JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id, name: 'Bash', input: bashInput }] },
    }) + '\n';
  const resultOf = (id: string) =>
    JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] },
    }) + '\n';

  function run(
    input: Record<string, unknown>,
    env: NodeJS.ProcessEnv = {},
  ): Promise<{ stdout: string; code: number }> {
    return new Promise((resolve) => {
      const child = execFile(
        'node',
        [HOOK, '--url', panelBase, '--token-file', join(dir, 'api-token')],
        { encoding: 'utf8', env: { ...process.env, AGENTDECK_TREE: '', ...env } },
        (error, stdout) => resolve({ stdout, code: error ? Number(error.code ?? 1) : 0 }),
      );
      child.stdin?.end(JSON.stringify(input));
    });
  }

  it('сессия ядра (AGENTDECK_TREE): ни PermissionRequest, ни Stop не зовут панель, выход 0 молча', async () => {
    const transcript = join(dir, 'sess-core.jsonl');
    writeFileSync(transcript, useOf('toolu_core'));
    const asked = await run(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 'sess-core',
        transcript_path: transcript,
        tool_name: 'Bash',
        tool_input: bashInput,
      },
      { AGENTDECK_TREE: 'C:/core/tree-1' },
    );
    const stopped = await run(
      { hook_event_name: 'Stop', session_id: 'sess-core' },
      { AGENTDECK_TREE: 'C:/core/tree-1' },
    );
    expect(asked).toEqual({ stdout: '', code: 0 });
    expect(stopped).toEqual({ stdout: '', code: 0 });
    expect(calls).toEqual([]);
  });

  it('вызов есть только в транскрипте субагента — регистрируется с agentId, решение панели печатается', async () => {
    const parent = join(dir, 'sess-p.jsonl');
    writeFileSync(parent, '');
    mkdirSync(join(dir, 'sess-p', 'subagents'), { recursive: true });
    writeFileSync(join(dir, 'sess-p', 'subagents', 'agent-ab12.jsonl'), useOf('toolu_sub'));
    const out = await run({
      hook_event_name: 'PermissionRequest',
      session_id: 'sess-p',
      agent_id: 'ab12',
      transcript_path: parent,
      tool_name: 'Bash',
      tool_input: bashInput,
    });
    expect(calls[0]).toEqual({
      url: 'POST /api/outside/asks',
      body: {
        toolUseId: 'toolu_sub',
        sessionId: 'sess-p',
        toolName: 'Bash',
        input: bashInput,
        agentId: 'ab12',
        startedAt: expect.any(Number),
      },
    });
    expect(JSON.parse(out.stdout)).toEqual({
      hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } },
    });
  });

  it('ответили в окне (результат в транскрипте субагента) — хук отпускает запрос с причиной pc', async () => {
    const parent = join(dir, 'sess-p.jsonl');
    writeFileSync(parent, '');
    mkdirSync(join(dir, 'sess-p', 'subagents'), { recursive: true });
    const own = join(dir, 'sess-p', 'subagents', 'agent-ab12.jsonl');
    writeFileSync(own, useOf('toolu_pc'));
    waitReply = () => {
      appendFileSync(own, resultOf('toolu_pc'));
      return { state: 'pending' };
    };
    const out = await run({
      hook_event_name: 'PermissionRequest',
      session_id: 'sess-p',
      agent_id: 'ab12',
      transcript_path: parent,
      tool_name: 'Bash',
      tool_input: bashInput,
    });
    expect(out.stdout).toBe('');
    const release = calls.find((call) => call.url.endsWith('/release'));
    expect(release).toEqual({
      url: 'POST /api/outside/asks/toolu_pc/release',
      body: { by: 'pc' },
    });
  });

  /**
   * Панель перезапустилась посреди вопроса: память пуста, ожидание отвечает «запроса
   * нет». Другой мост в Telegram уже уступил вопрос панели, так что вопрос держит хук:
   * он регистрирует его заново, и решение вернувшейся панели доходит до CLI.
   */
  it('панель перезапустилась посреди вопроса («запроса нет») — хук регистрирует его заново и печатает решение', async () => {
    const transcript = join(dir, 'sess-r.jsonl');
    writeFileSync(transcript, useOf('toolu_restart'));
    let waits = 0;
    waitReply = () =>
      ++waits === 1 ? { state: 'unknown' } : { state: 'decided', behavior: 'allow' };
    const out = await run({
      hook_event_name: 'PermissionRequest',
      session_id: 'sess-r',
      transcript_path: transcript,
      tool_name: 'Bash',
      tool_input: bashInput,
    });
    expect(calls.map((call) => call.url)).toEqual([
      'POST /api/outside/asks',
      'GET /api/outside/asks/toolu_restart/wait?ms=3000&own=1',
      'POST /api/outside/asks',
      'GET /api/outside/asks/toolu_restart/wait?ms=3000&own=1',
    ]);
    // Свои ожидания хук помечает (`own=1`): ожидание без пометки — слежка моста агента,
    // ею панель подтверждает, что мост правда прислал уступленный вопрос (`relay-owner.ts`).
    // Повторная регистрация помечена: вернувшаяся панель не знает, что видел мост агента
    // в миг вопроса, и шлёт его сама (`relay-owner.ts`). Первая — без пометки.
    expect(calls[0]?.body).not.toHaveProperty('again');
    expect(calls[2]?.body).toEqual({ ...(calls[0]?.body as object), again: true });
    expect(JSON.parse(out.stdout)).toEqual({
      hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } },
    });
  });

  /**
   * Панели нет, пока хук стартует (перезапуск): регистрация не теряется на первом
   * отказе — хук повторяет её, пока панель не поднимется.
   */
  it('панель не отвечает на регистрацию первые ~1,5 с — хук повторяет её и печатает решение', async () => {
    const transcript = join(dir, 'sess-up.jsonl');
    writeFileSync(transcript, useOf('toolu_up'));
    const port = Number(new URL(panelBase).port);
    await new Promise<void>((done) => panel.close(() => done()));
    const hook = run({
      hook_event_name: 'PermissionRequest',
      session_id: 'sess-up',
      transcript_path: transcript,
      tool_name: 'Bash',
      tool_input: bashInput,
    });
    await new Promise((done) => setTimeout(done, 1500));
    await new Promise<void>((done) => panel.listen(port, '127.0.0.1', done));
    const out = await hook;
    expect(calls[0]?.url).toBe('POST /api/outside/asks');
    // Ни одна прежняя попытка не дошла: регистрация первая, пометки «заново» нет — мост
    // судил по панели, которой не было, и его решение панель сверяет сама.
    expect(calls[0]?.body).not.toHaveProperty('again');
    expect(JSON.parse(out.stdout)).toEqual({
      hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } },
    });
  }, 15_000);

  /**
   * Панель недоступна, а человек ответил в окне — хук выходит, не дожидаясь панели.
   */
  it('панель недоступна, ответ в окне — хук выходит сам, без решения', async () => {
    const transcript = join(dir, 'sess-w.jsonl');
    writeFileSync(transcript, useOf('toolu_w'));
    await new Promise<void>((done) => panel.close(() => done()));
    const hook = run({
      hook_event_name: 'PermissionRequest',
      session_id: 'sess-w',
      transcript_path: transcript,
      tool_name: 'Bash',
      tool_input: bashInput,
    });
    await new Promise((done) => setTimeout(done, 800));
    appendFileSync(transcript, resultOf('toolu_w'));
    const started = Date.now();
    const out = await hook;
    expect(out).toEqual({ stdout: '', code: 0 });
    // Без проверки окна хук ждал бы панель до предела (50 мин). Один — ~1 с; под полным
    // прогоном (десятки файлов параллельно) запуск node хука доходил до 12 с.
    expect(Date.now() - started).toBeLessThan(20_000);
    await new Promise<void>((done) => panel.listen(0, '127.0.0.1', done));
  }, 30_000);

  /**
   * Процесс, который панель ставит в чужую сессию, не живёт вечно: ответа нет
   * ни с телефона, ни в окне — хук отпускает запрос и выходит к пределу. Предел
   * укорочен окружением до 1,5 с; длиннее `MAX_MS` его не сделать.
   */
  it('ответа нет нигде, панель всё отвечает pending — хук выходит к пределу и отпускает запрос', async () => {
    const transcript = join(dir, 'sess-d.jsonl');
    writeFileSync(transcript, useOf('toolu_deadline'));
    waitReply = () => ({ state: 'pending' });
    const started = Date.now();
    const out = await run(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 'sess-d',
        transcript_path: transcript,
        tool_name: 'Bash',
        tool_input: bashInput,
      },
      { AGENTDECK_RELAY_MAX_MS: '1500' },
    );
    const took = Date.now() - started;
    expect(out).toEqual({ stdout: '', code: 0 });
    expect(took).toBeGreaterThanOrEqual(1500);
    expect(took).toBeLessThan(8000);
    expect(calls.filter((call) => call.url.includes('/wait')).length).toBeGreaterThan(0);
    expect(calls.at(-1)).toEqual({
      url: 'POST /api/outside/asks/toolu_deadline/release',
      body: {},
    });
  }, 15_000);
});
