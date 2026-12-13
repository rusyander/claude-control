import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { integrationKeyId } from '@agentdeck/keys/integration-keys';
import { clearStoredKey, setStoredKey } from '@agentdeck/keys/provider-keys';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { tempDir } from '../journal/__fixtures__/journal-harness.ts';
import { connectionCredential } from './panel-integrations.ts';

/**
 * Ключ подключения читается расшифровкой хранилища панели (scrypt, десятки мс синхронно), и доска
 * звала её на каждом опросе MR (ts-s-01f: 4,7 с из 90 цикла событий ядра). Прочитанное помнится до
 * смены файлов хранилища на диске: смена ключа, его удаление, потеря машинного секрета видны на
 * следующем же чтении; непрочитанное не запоминается.
 */

const decrypts = vi.hoisted(() => ({ count: 0 }));

vi.mock('@agentdeck/keys/secret-crypto', async (importOriginal) => {
  const real = await importOriginal<typeof import('@agentdeck/keys/secret-crypto')>();
  return {
    ...real,
    decryptSecret: (...args: Parameters<typeof real.decryptSecret>) => {
      decrypts.count += 1;
      return real.decryptSecret(...args);
    },
  };
});

const gitlab = { kind: 'gitlab', id: 'gitlab' } as const;
const lab = { kind: 'gitlab', id: 'lab' } as const;

function panel(): string {
  const appData = join(tempDir('cred-memo-'), 'panel');
  mkdirSync(appData, { recursive: true });
  return appData;
}

beforeEach(() => {
  decrypts.count = 0;
});

describe('connectionCredential — one decryption per key-store state', () => {
  it('a stored key is decrypted once across repeated reads', () => {
    const appData = panel();
    setStoredKey(appData, integrationKeyId('gitlab', 'gitlab'), 'tok-1');
    decrypts.count = 0;
    for (let i = 0; i < 5; i++) {
      expect(connectionCredential(appData, gitlab)).toEqual({
        token: 'tok-1',
        credential: 'stored',
      });
    }
    expect(decrypts.count).toBe(1);
  });

  it('a key changed in the panel is read on the very next call', () => {
    const appData = panel();
    setStoredKey(appData, integrationKeyId('gitlab', 'gitlab'), 'tok-1');
    expect(connectionCredential(appData, gitlab).token).toBe('tok-1');
    setStoredKey(appData, integrationKeyId('gitlab', 'gitlab'), 'tok-2');
    expect(connectionCredential(appData, gitlab).token).toBe('tok-2');
    clearStoredKey(appData, integrationKeyId('gitlab', 'gitlab'));
    expect(connectionCredential(appData, gitlab)).toMatchObject({
      token: null,
      credential: 'missing',
    });
  });

  it('a lost machine secret turns the remembered key into an unreadable store at once', () => {
    const appData = panel();
    setStoredKey(appData, integrationKeyId('gitlab', 'gitlab'), 'tok-1');
    expect(connectionCredential(appData, gitlab).credential).toBe('stored');
    rmSync(join(appData, 'provider-keys.key'));
    expect(connectionCredential(appData, gitlab)).toMatchObject({
      token: null,
      credential: 'unreadable',
      problem: expect.stringContaining('master-missing'),
    });
  });

  it('an unreadable store is never remembered: every call decrypts again', () => {
    const appData = panel();
    setStoredKey(appData, integrationKeyId('gitlab', 'gitlab'), 'tok-1');
    writeFileSync(join(appData, 'provider-keys.enc'), 'garbage, not a sealed store');
    decrypts.count = 0;
    for (let i = 0; i < 3; i++) {
      expect(connectionCredential(appData, gitlab).credential).toBe('unreadable');
    }
    expect(decrypts.count).toBe(3);
  });

  it('each connection keeps its own key: the extra one never answers with the main one', () => {
    const appData = panel();
    setStoredKey(appData, integrationKeyId('gitlab', 'gitlab'), 'main-tok');
    expect(connectionCredential(appData, gitlab).token).toBe('main-tok');
    expect(connectionCredential(appData, lab)).toMatchObject({
      token: null,
      credential: 'missing',
    });
    setStoredKey(appData, integrationKeyId('gitlab', 'lab'), 'lab-tok');
    expect(connectionCredential(appData, lab).token).toBe('lab-tok');
    expect(connectionCredential(appData, gitlab).token).toBe('main-tok');
  });
});
