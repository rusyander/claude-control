import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServerContext } from '../../context.ts';
import type { ChatRunRegistry } from '../../domains/chat/ChatRunRegistry/ChatRunRegistry.ts';
import { BRIDGE_LOST_MS } from '../../domains/chat/outside-relay/outside-relay.ts';

/**
 * Сборка ретранслятора сессий вне панели: толчок сверки ответов из Telegram уходит и когда
 * хук отпустил запрос, и когда мост агента пропал, — иначе при стоящем опросе (409) вопрос
 * умершего моста не прислал бы никто.
 *
 * @covers apps/server/src/routes/chat-routes/chat-routes.ts
 */

const dir = mkdtempSync(join(tmpdir(), 'cc-relay-wiring-'));
// Папка флагов лежит рядом с токеном API: в тесте — во временном каталоге, не в доме человека.
vi.mock('../../lib/api-token/api-token.ts', () => ({ apiTokenPath: () => join(dir, 'api-token') }));

afterEach(() => {
  vi.useRealTimers();
});

describe('createOutsideRelay', () => {
  it('мост пропал у ждущего вызова — тот же толчок сверки, что и отпускание запроса', async () => {
    const { createOutsideRelay } = await import('./chat-routes.ts');
    vi.useFakeTimers();
    const kicks: string[] = [];
    const ctx = {
      store: { getOutsideRelay: () => true },
      location: { paths: { appData: dir, root: dir } },
    } as unknown as ServerContext;
    const registry = { active: () => [] } as unknown as ChatRunRegistry;
    const relay = createOutsideRelay(ctx, registry, () => kicks.push('kick'));
    relay.register({ toolUseId: 't1', sessionId: 's1', toolName: 'Bash' });
    relay.noteWatch('t1', false)();
    vi.advanceTimersByTime(BRIDGE_LOST_MS + 100);
    expect(kicks).toEqual(['kick']);
    relay.release('t1');
    expect(kicks).toEqual(['kick', 'kick']);
    rmSync(dir, { recursive: true, force: true });
  });
});
