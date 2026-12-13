/**
 * Клиент-оракул на ответе не той формы (F-120): текст или пустое тело — провал с
 * протоколом, статусом и началом тела, а не голый SyntaxError/TypeError без контекста.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { startStubModel, type StubModel } from '../index.mjs';
import { call } from './call.ts';
import { CLIENTS } from './index.ts';

const open: StubModel[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((stub) => stub.close()));
});

const stubAnswering = async (status: number, body?: string) => {
  const stub = await startStubModel({
    route: ({ path }) => (path.endsWith('/chat/completions') ? { status, body } : undefined),
  });
  open.push(stub);
  return stub;
};

describe('call() on a reply that is not the protocol shape (F-120)', () => {
  it('text/plain body → names the dialect, the status and the body', async () => {
    const stub = await stubAnswering(502, 'bad gateway');
    await expect(call(stub.baseUrl, 'openai-chat', { text: 'x', stream: false })).rejects.toThrow(
      /openai-chat: HTTP 502 text\/plain.*not JSON.*bad gateway/,
    );
  });

  it('empty body (204) → names the status, no TypeError', async () => {
    const stub = await stubAnswering(204);
    await expect(call(stub.baseUrl, 'openai-chat', { text: 'x', stream: false })).rejects.toThrow(
      /openai-chat: HTTP 204 .*empty body/,
    );
  });

  it('media type is matched case-insensitively', async () => {
    const stub = await startStubModel({
      route: () => ({
        headers: { 'content-type': 'Text/Event-Stream' },
        body: 'data: [DONE]\n\n',
      }),
    });
    open.push(stub);
    // Поток разобран как SSE (провал протокола чата), а не как JSON.
    await expect(call(stub.baseUrl, 'openai-chat', { text: 'x', stream: true })).rejects.toThrow(
      /openai-chat stream: /,
    );
  });
});

describe('google-genai request path (F-434)', () => {
  const pathOf = (model: string | undefined, stream: boolean): string => {
    const path = CLIENTS['google-genai'].path;
    if (typeof path === 'string') throw new Error('google path is a function');
    return path({ text: 'x', stream, ...(model === undefined ? {} : { model }) });
  };

  it('the model is encoded into the path; an empty name takes the default, not `/models/:…`', () => {
    expect(pathOf('a/b c', false)).toBe('/v1beta/models/a%2Fb%20c:generateContent');
    expect(pathOf('', true)).toBe('/v1beta/models/gemini-test:streamGenerateContent?alt=sse');
    expect(pathOf(undefined, false)).toBe('/v1beta/models/gemini-test:generateContent');
  });

  it('F-170 F-421 F-422 the model round-trips through the real stub: the scenario and the trace see `a/b c`, not its encoding', async () => {
    const seen: (string | undefined)[] = [];
    const stub = await startStubModel({
      script: (ctx) => {
        seen.push(ctx.info.model);
        return { text: `seen=${ctx.info.model}` };
      },
    });
    open.push(stub);
    for (const stream of [false, true]) {
      const got = await call(stub.baseUrl, 'google-genai', { text: 'x', stream, model: 'a/b c' });
      expect(JSON.stringify(got.reply)).toContain('seen=a/b c');
    }
    expect(seen).toEqual(['a/b c', 'a/b c']);
    expect(stub.requests.map((r) => r.model)).toEqual(['a/b c', 'a/b c']);
  });

  it('F-170 a model name with a broken percent escape stays raw instead of failing the request', async () => {
    const stub = await startStubModel({ script: (ctx) => ({ text: `seen=${ctx.info.model}` }) });
    open.push(stub);
    const res = await fetch(`${stub.baseUrl}/v1beta/models/100%:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'x' }] }] }),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('seen=100%');
  });
});
