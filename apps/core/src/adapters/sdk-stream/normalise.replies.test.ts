import { describe, expect, it } from 'vitest';
import { SdkNormaliser } from './normalise.ts';

/**
 * Ответы CLI на наши управляющие запросы (`control_response`, фаза N): насос сессии ждёт по ним
 * исход `set_model`. Конверт — `SDKControlResponse` Agent SDK 0.3.325: `success` с телом ответа или
 * `error` с текстом; строка без id запроса — не наш ответ. Событий потока ответы не дают.
 */

const rule = {
  echo: true,
  mapPermission: () => ({ action: 'exec' as const, target: '', tool: '', display: '' }),
};

const line = (response: unknown) => JSON.stringify({ type: 'control_response', response });

describe('sdk normaliser — replies to our control requests', () => {
  it('success and error envelopes are collected by request id; no event reaches the stream; take empties', () => {
    const n = new SdkNormaliser(rule);
    expect(
      n.push(
        line({
          subtype: 'success',
          request_id: 'set-model:a',
          response: { model: 'claude-opus-5-5' },
        }),
      ),
    ).toEqual([]);
    expect(
      n.push(
        line({
          subtype: 'error',
          request_id: 'set-model:b',
          error: 'set_model: model must be a string',
        }),
      ),
    ).toEqual([]);
    expect(n.takeReplies()).toEqual([
      { requestId: 'set-model:a', ok: true, response: { model: 'claude-opus-5-5' } },
      { requestId: 'set-model:b', ok: false, error: 'set_model: model must be a string' },
    ]);
    expect(n.takeReplies()).toEqual([]);
  });

  it('a reply without a request id is not ours; a success without a body gives an empty body; an error without words names its subtype', () => {
    const n = new SdkNormaliser(rule);
    n.push(line({ subtype: 'success', response: { model: 'x' } }));
    n.push(JSON.stringify({ type: 'control_response', response: 'not an object' }));
    n.push(line({ subtype: 'success', request_id: 'r1' }));
    n.push(line({ subtype: 'weird', request_id: 'r2' }));
    expect(n.takeReplies()).toEqual([
      { requestId: 'r1', ok: true, response: {} },
      { requestId: 'r2', ok: false, error: 'subtype weird' },
    ]);
  });
});
