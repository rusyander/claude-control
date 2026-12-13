import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AdapterEvent } from '../adapter.types.ts';
import { SdkNormaliser } from '../sdk-stream/normalise.ts';
import { classifyClaudeError, classifyClaudeLogin } from './claude.ts';
import { mapClaudePermission } from './permission.ts';

/**
 * Ход Claude Code, кончившийся ошибкой API (сбой маршрута, а не ответ модели). Фикстура —
 * ЗАПИСАННЫЙ поток CLI 2.1.322 из `bootstrap/conductor-wiring/route-error.live.integration.test.ts`
 * (модель за звеном отвечает 400 «model is not running», как llama-server 11583 с упавшей
 * моделью): синтетическое сообщение `<synthetic>` и итог `terminal_reason: "api_error"`,
 * `api_error_status: 400`, `subtype: "success"` при `is_error: true` — та же форма, что в прогоне
 * P11 13.11 («API Error: 400 model is not loaded»). id заменены, наш uuid команды оставлен.
 */

const FIX = join(import.meta.dirname, '__fixtures__');

function ends(lines: string[]): Extract<AdapterEvent, { type: 'turn.ended' }>[] {
  const n = new SdkNormaliser({
    echo: false,
    mapPermission: mapClaudePermission,
    classifyError: classifyClaudeError,
  });
  n.expect('cmd-1', 'u-1');
  return lines
    .flatMap((line) => n.push(line))
    .filter((e): e is Extract<AdapterEvent, { type: 'turn.ended' }> => e.type === 'turn.ended');
}

const recorded = (file: string): string[] =>
  readFileSync(join(FIX, file), 'utf8').split('\n').filter(Boolean);

const result = (over: object): string =>
  JSON.stringify({ type: 'result', subtype: 'success', num_turns: 1, ...over });

describe('Claude turn ending in an API error (route failure, P11 13.11)', () => {
  it('recorded 2.1.322 stream: the turn ends in error with apiError status 400 and the CLI text; not a lost login', () => {
    const [end] = ends(recorded('api-error-400.stream.jsonl'));
    expect(end).toMatchObject({ isError: true, apiError: { status: 400 } });
    expect(end!.text).toMatch(/^API Error: 400 .*model is not running$/);
    expect(classifyClaudeLogin(end!.text)).toBe(false);
  });

  it('either sign alone is enough: terminal_reason api_error without a status, or a status without the reason', () => {
    const [byReason] = ends([
      result({ is_error: true, terminal_reason: 'api_error', result: 'API Error: socket hang up' }),
    ]);
    expect(byReason?.apiError).toEqual({ status: null });
    const [byStatus] = ends([
      result({ is_error: true, api_error_status: 503, result: 'API Error: 503 overloaded' }),
    ]);
    expect(byStatus?.apiError).toEqual({ status: 503 });
  });

  it('an ordinary turn, an error turn without API signs and a non-error result with a stale null status carry no apiError', () => {
    const [ok] = ends([
      result({
        is_error: false,
        terminal_reason: 'completed',
        api_error_status: null,
        result: 'done',
      }),
    ]);
    expect(ok).toMatchObject({ isError: false });
    expect(ok).not.toHaveProperty('apiError');
    const [plain] = ends([result({ is_error: true, terminal_reason: 'max_turns', result: 'x' })]);
    expect(plain).toMatchObject({ isError: true });
    expect(plain).not.toHaveProperty('apiError');
    const [stale] = ends([result({ is_error: false, api_error_status: 400, result: 'done' })]);
    expect(stale).not.toHaveProperty('apiError');
  });
});
