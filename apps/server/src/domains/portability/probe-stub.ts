import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * ЗАГЛУШКА ВМЕСТО МОДЕЛИ для приёмочной пробы (§9 плана, третий этаж доктрины).
 *
 * Проба обязана поднять НАСТОЯЩИЙ целевой CLI — иначе она мерит не его, — но
 * настоящую модель ей звать нечем и незачем: это чужие деньги, чужой трафик и
 * недетерминированный ответ там, где нужен известный заранее. Поэтому CLI
 * переводится на локальный адрес документированной переменной окружения
 * (`endpointConfig` каталога), а отвечает ему вот этот сервер — по сценарию.
 *
 * ОН ЖЕ И ЕСТЬ ГЛАВНАЯ ПОВЕРХНОСТЬ НАБЛЮДЕНИЯ. Всё, что CLI собрал из
 * перенесённых файлов, он присылает в запросе: системный промпт со скиллами,
 * список инструментов вместе с инструментами MCP-серверов, развёрнутый текст
 * слэш-команды. Проверять это чтением тех же файлов было бы проверкой файла
 * самим файлом; здесь же видно, что ДОЕХАЛО ДО МОДЕЛИ.
 *
 * Сервер слушает только петлю (`127.0.0.1`) и живёт ровно один прогон.
 */

/**
 * Блок ответа заглушки. Третий вид — вызов СВОБОДНОГО инструмента (`custom_tool_call`
 * ручки `/responses`): вход у него строкой, а не объектом. Он есть только у этой ручки,
 * и в другие диалекты не уходит вовсе.
 */
export type StubBlock =
  | WireBlock
  | {
      readonly type: 'custom';
      readonly id: string;
      readonly name: string;
      readonly input: string;
    };

/** Блоки, которые умеет каждый диалект. */
type WireBlock =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'tool_use';
      readonly id: string;
      readonly name: string;
      readonly input: Record<string, unknown>;
    };

/**
 * Инструменты, которые запрос объявил модели, — В ОБОИХ местах, где их кладёт ручка
 * `/responses`.
 *
 * `codex-cli 0.169.0` на моделях GPT-6 (`gpt-6.1-sol`, умолчание CLI) поля `tools` не
 * шлёт: тот же список едет элементом `input` вида `additional_tools` — пространства имён
 * с вложенными инструментами, а оболочка спрятана в свободный инструмент `exec` (живой
 * снимок 16.11.2026). Смотри заглушка только на `tools`, такой запрос был бы репликой в
 * сторону: ноль ходов и `run_failed` на всех слоях — проба молчала о модели, которой
 * пользуется сам CLI.
 */
export function declaredTools(body: Record<string, unknown>): readonly unknown[] {
  const top = Array.isArray(body.tools) ? body.tools : [];
  const inline = Array.isArray(body.input)
    ? body.input.flatMap((item: unknown) => {
        const record = item as { type?: unknown; tools?: unknown } | null;
        return record?.type === 'additional_tools' && Array.isArray(record.tools)
          ? record.tools
          : [];
      })
    : [];
  return [...top, ...inline];
}

/**
 * Объявлен ли инструмент этого вида с этим именем — на верхнем уровне или внутри
 * пространства имён (`additional_tools` → `namespace` → `tools`). Вид — поле `type`
 * ручки `/responses`: `function` или свободный `custom`.
 */
export function declaresTool(
  body: Record<string, unknown>,
  type: 'function' | 'custom',
  name: string,
): boolean {
  const walk = (tools: readonly unknown[]): boolean =>
    tools.some((tool) => {
      const record = tool as { type?: unknown; name?: unknown; tools?: unknown } | null;
      if (record?.type === type && record.name === name) return true;
      return record?.type === 'namespace' && Array.isArray(record.tools) && walk(record.tools);
    });
  return walk(declaredTools(body));
}

/**
 * Сценарий: что заглушка отвечает на N-й запрос. Номер начинается с нуля.
 * Сценарий кончился — заглушка отвечает пустым текстом и останавливает разговор:
 * бесконечный обмен подвесил бы прогон ровно там, где он обязан завершиться.
 */
export type StubScript = (turn: number, body: Record<string, unknown>) => readonly StubBlock[];

/** Поднятая заглушка: адрес, запись всего, что пришло, и остановка. */
export interface ProbeStub {
  /** Базовый адрес без хвостового слэша — он уходит в переменную окружения CLI. */
  readonly baseUrl: string;
  /** Тела всех запросов в порядке поступления — их и разбирает наблюдение. */
  readonly requests: readonly Record<string, unknown>[];
  close(): Promise<void>;
}

/**
 * Поднять заглушку на свободном порту петли.
 *
 * Порт выбирает ОС (`listen(0)`): фиксированный номер столкнулся бы с чужим
 * процессом ровно тогда, когда проба идёт не одна, и красный получился бы про
 * порт, а не про перенос.
 */
export async function startProbeStub(
  script: StubScript,
  options: {
    /**
     * Цель, модель которой инструментов не получает вовсе (aider): у неё КАЖДЫЙ
     * запрос — ход, и отсеивать их как реплики в сторону значило бы записать
     * ноль ходов при настоящем разговоре.
     */
    readonly toolless?: boolean;
  } = {},
): Promise<ProbeStub> {
  const requests: Record<string, unknown>[] = [];

  const server: Server = createServer((request, response) => {
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      raw += chunk;
    });
    request.on('end', () => {
      // Счёт токенов CLI спрашивает отдельным маршрутом и ответ на него в
      // разговор не входит: считать такой запрос ходом сценария значило бы
      // сдвинуть сценарий на шаг от одной лишь смены версии CLI.
      if (request.url?.includes('count_tokens')) {
        return sendJson(response, { input_tokens: 1 });
      }
      if (request.url?.includes(':countTokens')) {
        return sendJson(response, { totalTokens: 1 });
      }

      let body: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') body = parsed as Record<string, unknown>;
      } catch {
        body = {};
      }

      // ХОД РАЗГОВОРА — только запрос С РЕПЛИКАМИ. Всё остальное, чем CLI
      // трогает свой адрес модели, — проверка доступности (`HEAD /api/hello`),
      // опрос возможностей, телеметрия, — отвечается вежливо и в разговор НЕ
      // записывается.
      //
      // Живой прогон 20.09.2026 (claude 2.1.263) показал, чем стоит обратное:
      // `HEAD /api/hello` встал нулевым ходом, весь сценарий сдвинулся на шаг,
      // настоящая первая реплика получила ответ, заготовленный для второй, — и
      // отчёт показал четыре расхождения и ДВА ЗЕЛЁНЫХ. Зелёные и есть худшее:
      // хук и право признаются сработавшими по отсутствию условленного вывода,
      // а вывода не было потому, что вызовов не делали вовсе.
      //
      // Диалект узнаётся по ИМЕНИ поля с репликами, а не по маршруту: у клиента
      // Anthropic это `messages`, у ручки `/responses` — `input`. Маршрут для
      // этого не годится: CLI зовёт заглушку по адресу, который сам же и
      // составляет, и хвост у него свой.
      //
      // Одно исключение: `/chat/completions` (OpenCode, Continue, Aider, Goose)
      // тоже шлёт `messages`, и по полю его не отличить от Anthropic. Зато хвост
      // этой ручки у всех её клиентов один и тот же — по нему и узнаётся.
      //
      // Gemini (`generateContent` Google) кладёт реплики в `contents`, и поток он
      // просит не полем тела, а хвостом адреса `?alt=sse`.
      const dialect = !Array.isArray(body.messages)
        ? Array.isArray(body.input)
          ? 'responses'
          : Array.isArray(body.contents)
            ? 'google'
            : null
        : request.url?.includes('chat/completions')
          ? 'chat'
          : 'anthropic';
      const sse = request.url?.includes('alt=sse') === true;
      if (!dialect) {
        return sendJson(response, { ok: true });
      }

      // Запрос БЕЗ инструментов — тоже не ход: так CLI заказывает подпись сессии
      // у малой модели. Живая проба 09.10.2026 (opencode 1.18.35): такой запрос
      // встал нулевым ходом, вызовы ушли в него и не исполнились, настоящий ход
      // получил «завершено» — и право по негативу вышло ЗЕЛЁНЫМ без единого
      // вызова. Ответ — короткий текст, в запись не идёт.
      // Инструменты ищутся и в `input` (`declaredTools`): у GPT-6 codex кладёт их туда.
      if (!options.toolless && declaredTools(body).length === 0) {
        const aside: WireBlock[] = [{ type: 'text', text: 'agentdeck probe' }];
        if (dialect === 'responses') return sendResponsesStream(response, aside);
        if (dialect === 'chat') return sendChat(response, aside, body.stream === true);
        if (dialect === 'google') return sendGoogle(response, aside, sse);
        if (body.stream === true) return sendStream(response, aside, 'end_turn');
        return sendJson(response, message(aside, 'end_turn'));
      }

      const turn = requests.length;
      requests.push(body);
      const all = script(turn, body);
      // Ручка `/responses` отвечает ТОЛЬКО потоком: цельного ответа её клиенты
      // не ждут, и `stream` в теле они не присылают вовсе.
      if (dialect === 'responses') return sendResponsesStream(response, all);

      // Свободный инструмент бывает только у `/responses`; прочим диалектам его не послать.
      const blocks = all.filter((block): block is WireBlock => block.type !== 'custom');
      const stopReason = blocks.some((block) => block.type === 'tool_use')
        ? 'tool_use'
        : 'end_turn';
      if (dialect === 'chat') sendChat(response, blocks, body.stream === true);
      else if (dialect === 'google') sendGoogle(response, blocks, sse);
      else if (body.stream === true) sendStream(response, blocks, stopReason);
      else sendJson(response, message(blocks, stopReason));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Ответ целиком — для CLI, который не просил потока. */
function message(blocks: readonly WireBlock[], stopReason: string): Record<string, unknown> {
  return {
    id: 'msg_agentdeck_probe',
    type: 'message',
    role: 'assistant',
    model: 'agentdeck-probe-stub',
    content: blocks,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
}

function sendJson(response: ServerResponse, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(200, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text),
  });
  response.end(text);
}

/**
 * Тот же ответ потоком событий.
 *
 * Поток здесь не роскошь: клиенты Anthropic просят его сами (`stream: true`), и
 * заглушка, умеющая только цельный ответ, повисла бы на первом же настоящем CLI
 * — то есть проба краснела бы про себя, а не про перенос.
 */
function sendStream(
  response: ServerResponse,
  blocks: readonly WireBlock[],
  stopReason: string,
): void {
  response.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });

  const send = (event: string, data: unknown): void => {
    response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  send('message_start', {
    type: 'message_start',
    message: { ...message([], stopReason), content: [], stop_reason: null },
  });

  blocks.forEach((block, index) => {
    if (block.type === 'text') {
      send('content_block_start', {
        type: 'content_block_start',
        index,
        content_block: { type: 'text', text: '' },
      });
      send('content_block_delta', {
        type: 'content_block_delta',
        index,
        delta: { type: 'text_delta', text: block.text },
      });
    } else {
      send('content_block_start', {
        type: 'content_block_start',
        index,
        content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} },
      });
      send('content_block_delta', {
        type: 'content_block_delta',
        index,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) },
      });
    }
    send('content_block_stop', { type: 'content_block_stop', index });
  });

  send('message_delta', {
    type: 'message_delta',
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: { output_tokens: 1 },
  });
  send('message_stop', { type: 'message_stop' });
  response.end();
}

/**
 * Тот же сценарий на ручке `/responses` — диалекте, на котором сегодня говорит
 * codex и всё, что построено на нём.
 *
 * Событий ровно три вида, и это не экономия: клиент ждёт открытия ответа,
 * готовых элементов вывода и закрытия. Промежуточные дельты текста ему не
 * нужны — заглушка знает свою реплику целиком, и «печатать по буквам» значило
 * бы усложнять то, что проба не измеряет.
 *
 * Вызов инструмента здесь — отдельный ВИД ЭЛЕМЕНТА (`function_call`), а не блок
 * внутри сообщения, и аргументы едут СТРОКОЙ: у этой ручки так, и заглушка,
 * пославшая объект, получила бы разбор чужого клиента вместо вызова.
 */
function sendResponsesStream(response: ServerResponse, blocks: readonly StubBlock[]): void {
  response.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });

  const send = (event: string, data: unknown): void => {
    response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const id = 'resp_agentdeck_probe';
  send('response.created', { type: 'response.created', response: { id } });

  for (const block of blocks) {
    send('response.output_item.done', {
      type: 'response.output_item.done',
      item: responsesItem(block),
    });
  }

  send('response.completed', {
    type: 'response.completed',
    response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
  });
  response.end();
}

/**
 * Элемент вывода `/responses`. Свободный инструмент (`custom_tool_call`) везёт вход
 * строкой как есть: так `codex-cli 0.169.0` зовёт `exec` на GPT-6 — JavaScript, из
 * которого уже вызывается `exec_command`.
 */
function responsesItem(block: StubBlock): Record<string, unknown> {
  if (block.type === 'text') {
    return {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: block.text }],
    };
  }
  if (block.type === 'custom') {
    return { type: 'custom_tool_call', name: block.name, input: block.input, call_id: block.id };
  }
  return {
    type: 'function_call',
    name: block.name,
    arguments: JSON.stringify(block.input),
    call_id: block.id,
  };
}

/**
 * Тот же сценарий на ручке `/chat/completions` — диалекте OpenCode
 * (`@ai-sdk/openai-compatible`), Continue (`provider: openai`), Aider (LiteLLM)
 * и Goose (`GOOSE_PROVIDER=openai`).
 *
 * Вызовы инструментов здесь — массив `tool_calls` в реплике, аргументы СТРОКОЙ, а
 * конец хода с вызовами — `finish_reason: "tool_calls"`: клиент, получивший
 * `stop`, вызовов не исполнит и пробу не продолжит. Поток — куски
 * `chat.completion.chunk` и `[DONE]`; у каждого вызова в первом же куске есть
 * `id`, `type` и имя, иначе клиент не соберёт вызов из дельт.
 */
function sendChat(response: ServerResponse, blocks: readonly WireBlock[], stream: boolean): void {
  const text = blocks
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('');
  const calls = blocks.flatMap((block, index) =>
    block.type === 'tool_use'
      ? [
          {
            index,
            id: block.id,
            type: 'function',
            function: { name: block.name, arguments: JSON.stringify(block.input) },
          },
        ]
      : [],
  );
  const finish = calls.length > 0 ? 'tool_calls' : 'stop';
  const base = { id: 'chatcmpl_agentdeck_probe', created: 0, model: 'agentdeck-probe-stub' };
  const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };

  if (!stream) {
    const toolCalls = calls.map(({ index: _index, ...call }) => call);
    return sendJson(response, {
      ...base,
      object: 'chat.completion',
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: text || null,
            ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
          },
          finish_reason: finish,
        },
      ],
      usage,
    });
  }

  response.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  const chunk = (choice: Record<string, unknown>, extra: Record<string, unknown> = {}): void => {
    response.write(
      `data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, ...choice }], ...extra })}\n\n`,
    );
  };
  chunk({ delta: { role: 'assistant', content: text }, finish_reason: null });
  calls.forEach((call, index) => {
    chunk({ delta: { tool_calls: [{ ...call, index }] }, finish_reason: null });
  });
  chunk({ delta: {}, finish_reason: finish }, { usage });
  response.write('data: [DONE]\n\n');
  response.end();
}

/**
 * Тот же сценарий на `generateContent` Google — диалекте Gemini CLI.
 *
 * Вызов инструмента — часть реплики `functionCall` с аргументами ОБЪЕКТОМ, не
 * строкой; конец хода — `finishReason: "STOP"` и с вызовами тоже: исполнять их
 * или нет, клиент решает по самим частям. Поток (`?alt=sse`) — тот же кусок
 * строкой `data:`, без имён событий; снят живой пробой 10.10.2026 (gemini 0.63.0).
 */
function sendGoogle(response: ServerResponse, blocks: readonly WireBlock[], sse: boolean): void {
  const parts = blocks.map((block) =>
    block.type === 'text'
      ? { text: block.text }
      : { functionCall: { id: block.id, name: block.name, args: block.input } },
  );
  const chunk = {
    candidates: [{ index: 0, content: { role: 'model', parts }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
  };
  if (!sse) return sendJson(response, chunk);
  response.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  response.write(`data: ${JSON.stringify(chunk)}\r\n\r\n`);
  response.end();
}
