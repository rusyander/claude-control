import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { declaredTools, declaresTool, startProbeStub } from './probe-stub.ts';

/**
 * @covers domains/portability/probe-stub.ts
 * @scenario codex-cli 0.169.0 на GPT-6 шлёт инструменты элементом `additional_tools` в `input`, а не
 *   полем `tools`: заглушка обязана считать такой запрос ходом и уметь ответить вызовом свободного
 *   инструмента `exec`. Тело — живой снимок 16.11.2026, урезанный до формы (длинные тексты — до
 *   первой строки); выдумывать форму нельзя, иначе тест проверял бы выдумку.
 */

const GPT6 = JSON.parse(
  readFileSync(
    new URL('./probe/__fixtures__/codex-0.169-gpt-6-request.json', import.meta.url),
    'utf8',
  ),
) as Record<string, unknown>;

/** События потока `/responses` как их видит клиент: только кадры `data:`. */
function events(stream: string): Record<string, unknown>[] {
  return stream
    .split('\n\n')
    .map((frame) => frame.split('\n').find((line) => line.startsWith('data: ')))
    .filter((line): line is string => line !== undefined)
    .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
}

describe('форма GPT-6: инструменты в input', () => {
  it('снимок без поля tools, но с инструментами в additional_tools', () => {
    // Сторож самого снимка: поменяй кто-нибудь его форму на прежнюю, тесты ниже
    // перестали бы проверять то, ради чего написаны.
    expect(GPT6.tools).toBeUndefined();
    expect(declaredTools(GPT6).length).toBeGreaterThan(0);
  });

  it('инструмент ищется и внутри пространства имён', () => {
    expect(declaresTool(GPT6, 'custom', 'exec')).toBe(true);
    expect(declaresTool(GPT6, 'function', 'wait')).toBe(true);
    // Функции `exec_command` у модели GPT-6 нет — оболочка только через `exec`.
    expect(declaresTool(GPT6, 'function', 'exec_command')).toBe(false);
    expect(declaresTool(GPT6, 'function', 'exec')).toBe(false);
    // Прежняя форма — верхний уровень `tools`.
    expect(
      declaresTool(
        { tools: [{ type: 'function', name: 'exec_command' }] },
        'function',
        'exec_command',
      ),
    ).toBe(true);
  });

  it('запрос GPT-6 — ход разговора; тот же запрос без additional_tools — реплика в сторону', async () => {
    // До правки такой запрос шёл репликой в сторону: ноль ходов, и живая проба на
    // gpt-6.1-sol кончалась `run_failed` на всех слоях.
    const seen: number[] = [];
    const stub = await startProbeStub((turn) => {
      seen.push(turn);
      return [{ type: 'text', text: `ход ${turn}` }];
    });
    const post = (body: Record<string, unknown>) =>
      fetch(`${stub.baseUrl}/responses`, { method: 'POST', body: JSON.stringify(body) }).then(
        (res) => res.text(),
      );
    try {
      const bare = {
        ...GPT6,
        input: (GPT6.input as { type?: string }[]).filter(
          (item) => item.type !== 'additional_tools',
        ),
      };
      const aside = await post(bare);
      expect(aside).toContain('agentdeck probe');
      expect(seen).toEqual([]);

      await post(GPT6);
      expect(seen).toEqual([0]);
      expect(stub.requests).toHaveLength(1);
    } finally {
      await stub.close();
    }
  });
});

describe('свободный инструмент', () => {
  it('/responses: вызов — `custom_tool_call` со входом строкой', async () => {
    const stub = await startProbeStub(() => [
      { type: 'custom', id: 'probe_code', name: 'exec', input: 'text("hi")' },
    ]);
    try {
      const stream = await (
        await fetch(`${stub.baseUrl}/responses`, { method: 'POST', body: JSON.stringify(GPT6) })
      ).text();
      const items = events(stream)
        .filter((event) => event.type === 'response.output_item.done')
        .map((event) => event.item);
      expect(items).toEqual([
        { type: 'custom_tool_call', name: 'exec', input: 'text("hi")', call_id: 'probe_code' },
      ]);
      expect(events(stream).at(-1)?.type).toBe('response.completed');
    } finally {
      await stub.close();
    }
  });

  it('прочим диалектам свободный вызов не уходит — только обычные', async () => {
    // У Anthropic и Gemini свободного инструмента нет: пошли его заглушка, клиент
    // получил бы вызов `exec` с объектом вместо кода — инструмент, которого у него нет.
    const stub = await startProbeStub(() => [
      { type: 'custom', id: 'probe_code', name: 'exec', input: 'text("hi")' },
      { type: 'tool_use', id: 'probe_a', name: 'bash', input: { command: 'node a.js' } },
    ]);
    const post = async (path: string, body: Record<string, unknown>) =>
      (await (
        await fetch(`${stub.baseUrl}${path}`, { method: 'POST', body: JSON.stringify(body) })
      ).json()) as Record<string, unknown>;
    try {
      const anthropic = await post('/v1/messages', {
        messages: [{ role: 'user', content: 'привет' }],
        tools: [{ name: 'bash' }],
      });
      expect((anthropic.content as { id?: string }[]).map((block) => block.id)).toEqual([
        'probe_a',
      ]);

      const google = (await post('/v1beta/models/probe:generateContent', {
        contents: [{ role: 'user', parts: [{ text: 'привет' }] }],
        tools: [{ functionDeclarations: [{ name: 'bash' }] }],
      })) as { candidates: { content: { parts: { functionCall?: { id: string } }[] } }[] };
      expect(google.candidates[0]?.content.parts.map((part) => part.functionCall?.id)).toEqual([
        'probe_a',
      ]);
    } finally {
      await stub.close();
    }
  });
});
