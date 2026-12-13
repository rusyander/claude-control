import { rmSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { claudeRunFacts } from '@agentdeck/providers/claude';
import { startStubModel, type StubModel } from '@agentdeck/stub-model';
import { hasCli } from '../../stub-tasks/__fixtures__/e2e/stand.ts';
import {
  EventTap,
  hookCommand,
  livePin,
  liveRoot,
  liveSpec,
  type LiveRoot,
} from '../conformance/__fixtures__/live.ts';
import { CLAUDE_CHANNELS, createClaudeAdapter } from './claude.ts';

/**
 * Модель живого разговора меняется со следующего хода (фаза N, раунд 2): настоящий Claude Code через
 * переходник (`launch` → ход → `setModel` → ход) над заглушкой модели. Что CLI пошлёт модели, видно
 * в телах запросов заглушки: ход до смены идёт моделью запуска, ход после — названной. Отказа на
 * привязанном маршруте CLI не даёт: имя вне его каталога он принимает и шлёт модели как есть (2.1.322,
 * проверено здесь), поэтому ядро зовёт `set_model` только на маршруте входа CLI, а исход отказа
 * проверяет повтор записи (`claude.set-model.test.ts`). Ключи — метки, модель не тратится.
 */

const present = hasCli(claudeRunFacts.binary.command);
const roots: LiveRoot[] = [];
const stubs: StubModel[] = [];

afterAll(async () => {
  for (const stub of stubs) await stub.close();
  for (const root of roots) rmSync(root.root, { recursive: true, force: true, maxRetries: 5 });
}, 60_000);

/**
 * Модель тел запросов заглушки, в чьих сообщениях есть этот текст хода и нет `without`: тело
 * второго хода несёт и первый (история разговора).
 */
function modelsFor(stub: StubModel, marker: string, without?: string): string[] {
  return stub.bodies
    .filter((body) => body.includes(marker) && !(without && body.includes(without)))
    .map((body) => String((JSON.parse(body) as { model?: unknown }).model));
}

async function twoTurns(newModel: string) {
  const live = liveRoot('claude-setmodel-');
  roots.push(live);
  const stub = await startStubModel({ script: () => 'TURN_DONE' });
  stubs.push(stub);
  const adapter = createClaudeAdapter();
  const spec = liveSpec(live, {
    endpoint: {
      channel: CLAUDE_CHANNELS[0]!,
      endpoint: {
        baseUrl: stub.baseUrl,
        dialect: 'anthropic-messages',
        model: 'stub-model',
        key: 'BOUND-ROUTE-TOKEN',
      },
    },
    model: 'stub-model',
    coreHook: hookCommand('core', live.logs.core),
    env: { pin: livePin(live) },
  });
  const launched = await adapter.launch(spec);
  if (!launched.ok) throw new Error(launched.reason);
  const tap = new EventTap(adapter, launched.handle);
  try {
    await adapter.send(launched.handle, 'FIRST_TURN_MARKER', 'cmd-setmodel-1');
    await tap.until((e) => e.type === 'turn.ended', 120_000);
    const outcome = await adapter.setModel!(launched.handle, newModel, 'set-model:live-1');
    await adapter.send(launched.handle, 'SECOND_TURN_MARKER', 'cmd-setmodel-2');
    await tap.until((e) => e.type === 'turn.ended', 120_000);
    const first = modelsFor(stub, 'FIRST_TURN_MARKER', 'SECOND_TURN_MARKER');
    const second = modelsFor(stub, 'SECOND_TURN_MARKER');
    return { outcome, first, second };
  } finally {
    await adapter.stop(launched.handle, 'soft');
  }
}

describe.skipIf(!present)(
  'claude adapter on the real CLI — the model switches on the next turn',
  () => {
    it('set_model between turns: the next turn goes to the named model in the same process', async () => {
      const { outcome, first, second } = await twoTurns('claude-opus-5-5');
      expect(outcome).toEqual({ ok: true, model: expect.stringContaining('opus') });
      expect(first.length).toBeGreaterThan(0);
      expect(new Set(first)).toEqual(new Set(['stub-model']));
      expect(second.length).toBeGreaterThan(0);
      expect(second.at(-1)).toBe(outcome.ok ? outcome.model : '');
    }, 300_000);

    it('on a bound route an unknown name is not refused: the CLI passes it to the model as is', async () => {
      const { outcome, second } = await twoTurns('no-such-model-zz9');
      expect(outcome).toEqual({ ok: true, model: 'no-such-model-zz9' });
      expect(second.at(-1)).toBe('no-such-model-zz9');
    }, 300_000);
  },
);
