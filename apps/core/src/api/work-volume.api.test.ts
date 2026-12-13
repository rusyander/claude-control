import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CoreWorkVolumeReply } from '@agentdeck/contracts/work-volume';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createWorkVolume } from '../bootstrap/work-volume/state.ts';
import { startStand, TOKENS, type Stand } from './__fixtures__/api-harness.ts';

/**
 * `GET /v1/work-volume`: настоящий читатель настройки ядра с диска и настоящий вид тома
 * (`createWorkVolume`), здоровье тома — внешняя граница (`Get-Volume`), подменённая фактом. Видно:
 * включённый раздел отвечает замером и вердиктом той же меркой, что у копий; суд чтения как у
 * `/v1/config` (токену сессии — 401); без порта — 501.
 */

const tmp = mkdtempSync(join(tmpdir(), 'wv-api-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
let stand: Stand | undefined;
afterEach(async () => {
  await stand?.close();
  stand = undefined;
});

type Applicable = Extract<CoreWorkVolumeReply, { applicable: true }>;

function portFor(section: unknown, os: 'win32' | 'linux' = 'win32') {
  const configPath = join(tmp, `config-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(configPath, JSON.stringify({ workVolume: section }));
  return createWorkVolume({
    configPath,
    os,
    health: () =>
      Promise.resolve({
        value: { fs: 'ReFS', label: 'dev', freeBytes: 40e9, sizeBytes: 50e9, health: 'Healthy' },
      }),
  });
}

describe('GET /v1/work-volume — the core’s own view of the work volume', () => {
  it('an enabled section answers with the facts, the floor and a usable verdict', async () => {
    const port = portFor({ enabled: true, root: 'V:\\wt' });
    stand = await startStand(undefined, { workVolume: () => port });
    const res = await stand.get('/v1/work-volume', TOKENS.panel);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Applicable;
    expect(body.applicable).toBe(true);
    expect(body.setting).toEqual({ state: 'on', root: 'V:\\wt', copies: true, temp: true });
    expect(body.volume?.fs).toBe('ReFS');
    expect(body.floorBytes).toBe(2.5e9);
    expect(body.verdict).toEqual({ ok: true });
  });

  it('off Windows the reply is only { applicable: false }, even with a section switched on', async () => {
    const port = portFor({ enabled: true, root: '/mnt/fast/wt' }, 'linux');
    stand = await startStand(undefined, { workVolume: () => port });
    const res = await stand.get('/v1/work-volume', TOKENS.panel);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ applicable: false });
  });

  it('reads like /v1/config: the session token is refused 401, no port answers 501', async () => {
    const port = portFor({ enabled: false, root: 'V:\\wt' });
    stand = await startStand(undefined, { workVolume: () => port });
    expect((await stand.get('/v1/work-volume', TOKENS.session)).status).toBe(401);
    const res = await stand.get('/v1/work-volume', TOKENS.core);
    expect(res.status).toBe(200);
    expect(((await res.json()) as Applicable).setting).toEqual({ state: 'off' });
    await stand.close();
    stand = await startStand();
    expect((await stand.get('/v1/work-volume', TOKENS.panel)).status).toBe(501);
  });
});
