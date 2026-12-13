import { mkdirSync, rmSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { claudeRunFacts } from '@agentdeck/providers/claude';
import type { SessionHandle } from '../adapter.types.ts';
import { EventTap, liveRoot, liveSpec, type LiveRoot } from '../conformance/__fixtures__/live.ts';
import {
  fixturePath,
  installReplay,
  readDump,
  replayEnv,
} from '../conformance/__fixtures__/replay.ts';
import { CLAUDE_PROFILE } from '../conformance/__fixtures__/profiles/claude.ts';
import { QWEN_PROFILE } from '../conformance/__fixtures__/profiles/qwen.ts';
import type { SdkAdapter } from '../sdk-stream/sdk-adapter.ts';

/**
 * Отказ и молчание CLI на `set_model` (фаза N, раунд 2) — через настоящий запуск, хост сессии и
 * насос; CLI — подставной, проигрывает запись Claude Code 2.1.322 (`basic.jsonl`) и отвечает на наш
 * управляющий запрос строкой записи с тем же id. Живой CLI с адресом маршрута принимает любое имя
 * модели (живой тест `claude.set-model.live`), поэтому его отказ показывается записью: текст ошибки —
 * дословно из обработчика `set_model` 2.1.322 («model must be a string»).
 */

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const roots: LiveRoot[] = [];
const open: { adapter: SdkAdapter; handle: SessionHandle }[] = [];

afterAll(async () => {
  for (const o of open) await o.adapter.stop(o.handle, 'soft').catch(() => undefined);
  for (const root of roots) rmSync(root.root, { recursive: true, force: true, maxRetries: 5 });
}, 60_000);

async function launch(fixture: string) {
  const live = liveRoot('claude-setmodel-replay-');
  roots.push(live);
  const bin = join(live.root, 'bin');
  mkdirSync(bin, { recursive: true });
  installReplay(bin, claudeRunFacts.binary.command);
  const dump = join(live.root, 'dump.json');
  const adapter = CLAUDE_PROFILE.make({ pollMs: 20 });
  const base = liveSpec(live);
  const spec = liveSpec(live, {
    endpoint: CLAUDE_PROFILE.endpoint,
    env: {
      pin: { ...base.env.pin, ...replayEnv({ fixture: fixturePath('claude', fixture), dump }) },
      session: { PATH: [bin, dirname(process.execPath), process.env.PATH ?? ''].join(delimiter) },
    },
  });
  const launched = await adapter.launch(spec);
  if (!launched.ok) throw new Error(`launch refused: ${launched.reason}`);
  open.push({ adapter, handle: launched.handle });
  return { adapter, handle: launched.handle, dump, tap: new EventTap(adapter, launched.handle) };
}

describe('claude adapter — set_model refused or unanswered leaves the model as it was', () => {
  it('the CLI answers error: ok false with its words; the request has the SDK set_model shape; the next turn still runs', async () => {
    const { adapter, handle, dump, tap } = await launch('set-model-refused');
    await adapter.send(handle, 'hello one', A);
    await tap.until((e) => e.type === 'turn.ended', 30_000);
    const outcome = await adapter.setModel!(handle, 'claude-opus-5-5', 'set-model:replay-refused');
    expect(outcome).toEqual({ ok: false, reason: 'set_model: model must be a string' });
    const request = readDump(dump)?.stdin.find((line) => line.type === 'control_request');
    expect(request).toEqual({
      type: 'control_request',
      request_id: 'set-model:replay-refused',
      request: { subtype: 'set_model', model: 'claude-opus-5-5' },
    });
    await adapter.send(handle, 'second', B);
    const next = await tap.until((e) => e.type === 'turn.ended', 30_000);
    expect(next.type === 'turn.ended' && next.text).toBe('REPLY_1');
  }, 60_000);

  it('the CLI stays silent: ok false naming the wait, the session keeps going', async () => {
    const { adapter, handle, tap } = await launch('basic');
    await adapter.send(handle, 'hello one', A);
    await tap.until((e) => e.type === 'turn.ended', 30_000);
    const pump = adapter.session(handle)!;
    const outcome = await pump.setModel('set-model:replay-silent', 'claude-opus-5-5', 300);
    expect(outcome).toEqual({ ok: false, reason: 'no answer in 300 ms' });
    await adapter.send(handle, 'second', B);
    const next = await tap.until((e) => e.type === 'turn.ended', 30_000);
    expect(next.type === 'turn.ended' && next.text).toBe('REPLY_1');
  }, 60_000);

  it('only an adapter whose CLI takes set_model declares the method', () => {
    expect(typeof CLAUDE_PROFILE.make({}).setModel).toBe('function');
    expect(QWEN_PROFILE.make({}).setModel).toBeUndefined();
  });
});
