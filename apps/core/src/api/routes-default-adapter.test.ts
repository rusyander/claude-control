import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { RoutesReply } from '@agentdeck/contracts/core/panel-api';
import { bootCore, type BootedCore } from '../bootstrap/boot.ts';
import { tempDir } from '../journal/__fixtures__/journal-harness.ts';
import { ensureCoreHome } from '../platform/core-home.ts';
import { createCliLoginRoute } from '../routes/cli-login/cli-login.ts';
import { createRouteRegistry } from '../routes/registry.ts';

/**
 * Провайдер по умолчанию D в `/v1/routes` на настоящей загрузке (этап 18, F-377): панель берёт D
 * отсюда, а не из литерала. Реестр маршрутов подставлен — без входа Claude первый вход у Qwen Code,
 * и D называет его; без единого входа D — `null`.
 */

let core: BootedCore | undefined;
afterEach(async () => {
  await core?.stop();
  core = undefined;
});

async function routesOf(logins: readonly string[]): Promise<RoutesReply> {
  const home = join(tempDir('routes-d-'), 'core');
  const layout = ensureCoreHome(home);
  core = await bootCore({
    home,
    build: 'routes-d',
    routes: createRouteRegistry(logins.map((id) => createCliLoginRoute({ id }))),
  });
  const token = readFileSync(layout.token, 'utf8').trim();
  const res = await fetch(`${core.url}/v1/routes`, {
    headers: { authorization: `Bearer ${token}` },
  });
  expect(res.status).toBe(200);
  return (await res.json()) as RoutesReply;
}

describe('GET /v1/routes on a real boot: the default provider D (stage 18 F-377)', () => {
  it('no Claude login: D is the first CLI with a login, here Qwen Code', async () => {
    expect((await routesOf(['qwen'])).defaultAdapter).toBe('qwen');
  }, 60_000);

  it('Claude and Qwen Code logins: D is Claude, the first in the adapter registry', async () => {
    expect((await routesOf(['qwen', 'claude'])).defaultAdapter).toBe('claude');
  }, 60_000);

  it('no CLI login at all: D is null, not a guessed Claude', async () => {
    expect(await routesOf([])).toHaveProperty('defaultAdapter', null);
  }, 60_000);
});
