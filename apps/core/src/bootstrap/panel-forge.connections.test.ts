import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { integrationKeyId } from '@agentdeck/keys/integration-keys';
import { setStoredKey } from '@agentdeck/keys/provider-keys';
import { startStubForge, type StubForge } from '@agentdeck/stub-forge';
import { afterEach, describe, expect, it } from 'vitest';
import { tempDir } from '../journal/__fixtures__/journal-harness.ts';
import { newId } from '../lib/ids/uuidv7.ts';
import { forgeForRemote, forgeHostsOfPanel } from './panel-forge.ts';

/**
 * Несколько подключений GitLab (P207, P208) через настоящий `forgeForRemote`: каталог панели
 * временный (`state.json` с основным и дополнительным подключением, ключи — настоящим
 * `@agentdeck/keys`), два форжа-заглушки на loopback. Адрес пуша выбирает подключение по хосту, и
 * запрос уходит на сайт ЭТОГО подключения с ЕГО ключом — заглушка узнаёт учётку по значению.
 */

const open: StubForge[] = [];
afterEach(async () => {
  for (const stub of open.splice(0)) await stub.stop();
});

async function forge(user: string): Promise<StubForge> {
  const stub = await startStubForge({
    users: [{ id: 7, username: user, token: `${user}-${newId()}` }],
    projects: [{ id: 101, path: 'acme/app' }],
  });
  open.push(stub);
  return stub;
}

describe('panel forge: several GitLab connections (P207, P208)', () => {
  it('the push host picks the extra connection; its site and only its key are used', async () => {
    const main = await forge('mainuser');
    const lab = await forge('labuser');
    const appData = join(tempDir('panel-forge-conn-'), 'panel');
    mkdirSync(appData, { recursive: true });
    writeFileSync(
      join(appData, 'state.json'),
      JSON.stringify({
        settings: {
          integrations: {
            gitlab: {
              enabled: true,
              baseUrl: main.url,
              extra: [{ id: 'lab', enabled: true, baseUrl: lab.url }],
            },
          },
        },
      }),
    );
    expect(setStoredKey(appData, integrationKeyId('gitlab'), main.tokens['mainuser']!)).toBe(true);
    expect(setStoredKey(appData, integrationKeyId('gitlab', 'lab'), lab.tokens['labuser']!)).toBe(
      true,
    );

    const remote = forgeForRemote(`${lab.url}/acme/app.git`, { appData, fetch: globalThis.fetch });
    expect(remote.project).toMatchObject({
      kind: 'gitlab',
      connection: 'lab',
      baseUrl: lab.url,
      ref: 'acme/app',
    });
    expect(remote.credential).toBe('stored');
    expect(await remote.port.whoAmI()).toMatchObject({ value: { username: 'labuser' } });
    expect(lab.requests.filter((r) => r.tokenId !== null).map((r) => r.tokenId)).toEqual([
      'labuser',
    ]);
    expect(main.requests).toEqual([]);

    const primary = forgeForRemote(`${main.url}/acme/app.git`, {
      appData,
      fetch: globalThis.fetch,
    });
    expect(primary.project.connection).toBe('gitlab');
    expect(await primary.port.whoAmI()).toMatchObject({ value: { username: 'mainuser' } });
    expect(lab.requests.map((r) => r.tokenId)).toEqual(['labuser']);

    // Хосты MCP форжа — каждое включённое подключение, не только основное.
    expect(forgeHostsOfPanel(appData)).toEqual(
      expect.arrayContaining(['gitlab.com', 'github.com', '127.0.0.1']),
    );
  });

  it('an extra connection without its own key never borrows the primary key', async () => {
    const main = await forge('mainuser');
    const lab = await forge('labuser');
    const appData = join(tempDir('panel-forge-conn-'), 'panel');
    mkdirSync(appData, { recursive: true });
    writeFileSync(
      join(appData, 'state.json'),
      JSON.stringify({
        settings: {
          integrations: {
            gitlab: {
              enabled: true,
              baseUrl: main.url,
              extra: [{ id: 'lab', enabled: true, baseUrl: lab.url }],
            },
          },
        },
      }),
    );
    expect(setStoredKey(appData, integrationKeyId('gitlab'), main.tokens['mainuser']!)).toBe(true);
    const remote = forgeForRemote(`${lab.url}/acme/app.git`, { appData, fetch: globalThis.fetch });
    expect(remote.credential).toBe('missing');
    await remote.port.whoAmI();
    expect(lab.requests.every((r) => r.tokenId === null)).toBe(true);
  });
});
