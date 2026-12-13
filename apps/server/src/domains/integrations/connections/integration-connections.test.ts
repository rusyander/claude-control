import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { integrationsSettingsSchema } from '@agentdeck/contracts';
import {
  CONNECTIONS_EXTRA_MAX,
  connectionById,
  connectionIdFrom,
  connectionsOf,
  hostOfUrl,
  resolveConnection,
} from '@agentdeck/contracts/integration-connections';
import { AppStore } from '../../../lib/app-store/app-store.ts';
import { getStoredKey } from '../../../lib/provider-keys/provider-keys.ts';
import { codeOf } from '../../../lib/server-text/server-text.ts';
import { INTEGRATION_TITLES, readIntegrations, writeSettings, writeToken } from '../store/store.ts';
import {
  describeConnections,
  findConnection,
  forgetConnection,
  removeConnection,
  requireConnection,
  saveConnection,
} from './connections.ts';

/**
 * Несколько подключений одной системы (P207): один читатель `contracts/integration-connections`,
 * порядок выбора, отказ на названном-но-отсутствующем, сохранение дополнительных при записи
 * основного и импорте снимка; сторож — никто, кроме читателя и хранилища, не лезет в адрес / почту /
 * репозиторий сайта напрямую.
 */

// ── Читатель (чистый модуль, без IO) ────────────────────────────────────────────────────────────

const OLD_FILE = {
  jira: { enabled: true, baseUrl: 'https://acme.atlassian.net/', email: 'qa@acme.io' },
  confluence: { enabled: false, baseUrl: '', email: '' },
  gitlab: { enabled: true, baseUrl: 'https://gitlab.acme.local', repo: 'a/b' },
  github: { enabled: false, baseUrl: '', repo: '' },
};

const TWO_JIRA = {
  jira: {
    enabled: true,
    baseUrl: 'https://jira.acme.local:8443',
    email: 'a@acme.io',
    extra: [
      {
        id: 'ops',
        label: 'Ops',
        enabled: true,
        baseUrl: 'https://ops.atlassian.net',
        email: 'o@x',
      },
      { id: 'same', label: '', enabled: true, baseUrl: 'https://ops.atlassian.net/', email: '' },
      { id: 'off', label: '', enabled: false, baseUrl: 'https://off.example.com', email: '' },
      { id: 'other-port', enabled: true, baseUrl: 'https://jira.acme.local:9443', email: '' },
    ],
  },
};

describe('contracts/integration-connections — читатель', () => {
  it('старый файл: одно основное подключение, id = вид, корень без хвостового `/`', () => {
    const [jira] = connectionsOf(OLD_FILE, 'jira');
    expect(connectionsOf(OLD_FILE, 'jira')).toHaveLength(1);
    expect(jira).toMatchObject({
      id: 'jira',
      primary: true,
      enabled: true,
      siteUrl: 'https://acme.atlassian.net',
      host: 'acme.atlassian.net',
      email: 'qa@acme.io',
      label: '',
    });
    // Форж с пустым адресом — облако своего вида.
    expect(connectionsOf(OLD_FILE, 'github')[0]).toMatchObject({ host: 'github.com' });
    // Старый файл схемой с `extra` разбирается без потерь, а новый старой схемой — основное цело.
    expect(integrationsSettingsSchema.safeParse({ ...OLD_FILE }).success).toBe(true);
  });

  it('испорченное — пустой список; плохой, повторный и равный виду id `extra` пропущен', () => {
    expect(connectionsOf(null, 'jira')).toEqual([]);
    expect(connectionsOf({ jira: 'x' }, 'jira')).toEqual([]);
    const ids = connectionsOf(
      {
        jira: {
          enabled: true,
          baseUrl: 'https://a.example',
          extra: [{ id: 'jira' }, { id: 'Bad Id' }, { id: 'ok' }, { id: 'ok' }, 'garbage'],
        },
      },
      'jira',
    ).map((c) => c.id);
    expect(ids).toEqual(['jira', 'ok']);
  });

  it('хост: порт у http(s) сохранён, у ssh — только имя', () => {
    expect(hostOfUrl('https://Jira.Acme.local:8443/browse/X-1')).toBe('jira.acme.local:8443');
    expect(hostOfUrl('git@gitlab.acme.local:a/b.git')).toBe('gitlab.acme.local');
    expect(hostOfUrl('ssh://git@gitlab.acme.local:2222/a/b.git')).toBe('gitlab.acme.local');
    expect(hostOfUrl('не адрес')).toBe('');
  });

  it('порядок: явное ⇒ хост адреса ⇒ закрепление ⇒ origin ⇒ первое подключённое', () => {
    const pick = (ref: Parameters<typeof resolveConnection>[2]) => {
      const out = resolveConnection(TWO_JIRA, 'jira', ref);
      return 'connection' in out ? `${out.by}:${out.connection.id}` : out;
    };
    expect(pick({ explicit: 'ops', url: 'https://jira.acme.local:8443/browse/A-1' })).toBe(
      'explicit:ops',
    );
    expect(pick({ url: 'https://ops.atlassian.net/browse/A-1', pin: 'jira' })).toBe('url:ops');
    expect(pick({ url: 'https://elsewhere.example/browse/A-1', pin: 'ops' })).toBe('pin:ops');
    expect(pick({ origin: 'https://ops.atlassian.net/a/b.git' })).toBe('origin:ops');
    expect(pick({})).toBe('default:jira');
  });

  it('два подключения на одном хосте — первое по порядку; другой порт — другое подключение', () => {
    const byUrl = (url: string) => {
      const out = resolveConnection(TWO_JIRA, 'jira', { url });
      return 'connection' in out ? out.connection.id : '';
    };
    expect(byUrl('https://ops.atlassian.net/browse/A-1')).toBe('ops');
    expect(byUrl('https://jira.acme.local:9443/browse/A-1')).toBe('other-port');
    expect(byUrl('https://jira.acme.local:8443/browse/A-1')).toBe('jira');
  });

  it('выключенное по адресу и по умолчанию не выбирается', () => {
    const out = resolveConnection(TWO_JIRA, 'jira', { url: 'https://off.example.com/browse/A-1' });
    expect('connection' in out && out.connection.id).toBe('jira');
    const allOff = { jira: { ...TWO_JIRA.jira, enabled: false, extra: [] } };
    expect(resolveConnection(allOff, 'jira', {})).toEqual({ none: true });
  });

  it('названное и не найденное — `missing`, никакого запасного выбора', () => {
    expect(resolveConnection(TWO_JIRA, 'jira', { explicit: 'gone' })).toEqual({
      missing: 'jira connection gone not found',
    });
    expect(
      resolveConnection(TWO_JIRA, 'jira', { pin: 'gone', origin: 'https://ops.atlassian.net' }),
    ).toEqual({ missing: 'jira connection gone not found' });
  });

  it('id из подписи: латиница, занятый — с хвостом, кириллица — `<вид>-2`', () => {
    expect(connectionIdFrom('Ops Jira!', 'jira', [])).toBe('ops-jira');
    expect(connectionIdFrom('Ops', 'jira', ['ops'])).toBe('ops-2');
    expect(connectionIdFrom('Своя', 'jira', [])).toBe('jira-2');
    expect(connectionById(TWO_JIRA, 'jira', 'ops')?.label).toBe('Ops');
  });
});

// ── Сервер: хранилище, ключи, отказ без запасного выбора ───────────────────────────────────────

let dir: string;
let store: AppStore;
const KEY_A = ['tok', 'conn', 'a1'].join('-');
const KEY_B = ['tok', 'conn', 'b2'].join('-');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cc-conn-'));
  store = new AppStore(dir);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

function twoJira(): void {
  writeSettings(store, 'jira', {
    enabled: true,
    baseUrl: 'https://a.example',
    email: 'a@x',
    deployment: '',
  });
  writeToken(dir, 'jira', KEY_A);
  saveConnection(
    store,
    dir,
    'jira',
    'ops',
    { label: 'Ops', enabled: true, baseUrl: 'https://b.example', email: 'b@x', deployment: '' },
    KEY_B,
  );
}

describe('integrations/connections — сервер', () => {
  it('ключ дополнительного — своё место `int:jira:ops`; экран видит маску, а не ключ', () => {
    twoJira();
    expect(getStoredKey(dir, 'int:jira:ops')).toBe(KEY_B);
    expect(getStoredKey(dir, 'int:jira')).toBe(KEY_A);
    const listed = describeConnections(store, dir, 'jira');
    expect(listed.map((c) => [c.id, c.host, c.primary, c.hasToken])).toEqual([
      ['jira', 'a.example', true, true],
      ['ops', 'b.example', false, true],
    ]);
    expect(JSON.stringify(listed)).not.toContain(KEY_A);
    expect(JSON.stringify(listed)).not.toContain(KEY_B);
  });

  it('ключ уходит только со своим подключением: адрес выбирает и подключение, и ключ', () => {
    twoJira();
    const b = requireConnection(store, dir, 'jira', { url: 'https://b.example/browse/X-1' });
    expect([b.connection.id, b.connection.siteUrl, b.token]).toEqual([
      'ops',
      'https://b.example',
      KEY_B,
    ]);
    const a = requireConnection(store, dir, 'jira');
    expect([a.connection.id, a.token]).toEqual(['jira', KEY_A]);
  });

  it('названное и отсутствующее — отказ с его именем, а не соседнее подключение', () => {
    twoJira();
    expect(() => requireConnection(store, dir, 'jira', { explicit: 'gone' })).toThrow(
      /Jira «gone» не подключена/,
    );
    expect(findConnection(store, dir, 'jira', { pin: 'gone' })).toBeUndefined();
  });

  it('явно выбранное без ключа — отказ; по умолчанию — первое с ключом', () => {
    writeSettings(store, 'jira', {
      enabled: true,
      baseUrl: 'https://a.example',
      email: '',
      deployment: '',
    });
    saveConnection(
      store,
      dir,
      'jira',
      'ops',
      { label: '', enabled: true, baseUrl: 'https://b.example', email: '', deployment: '' },
      KEY_B,
    );
    expect(() => requireConnection(store, dir, 'jira', { explicit: 'jira' })).toThrow(
      /^Jira не подключена/,
    );
    expect(requireConnection(store, dir, 'jira').connection.id).toBe('ops');
  });

  it('запись основного старым телом (без `extra`/`label`) дополнительные не стирает', () => {
    twoJira();
    writeSettings(store, 'jira', {
      enabled: true,
      baseUrl: 'https://a2.example',
      email: 'a@x',
      deployment: '',
    });
    expect(connectionsOf(readIntegrations(store), 'jira').map((c) => c.id)).toEqual([
      'jira',
      'ops',
    ]);
    expect(readIntegrations(store).jira.baseUrl).toBe('https://a2.example');
  });

  it('импорт снимка без `extra` оставляет здешние; `extra: []` — честно убирает', () => {
    twoJira();
    const snapshot = structuredClone(store.exportState()) as {
      settings: { integrations: { jira: Record<string, unknown> } };
    };
    delete snapshot.settings.integrations.jira.extra;
    store.importState(snapshot);
    expect(connectionsFor()).toEqual(['jira', 'ops']);
    store.importForeignState(snapshot);
    expect(connectionsFor()).toEqual(['jira', 'ops']);
    snapshot.settings.integrations.jira.extra = [];
    store.importState(snapshot);
    expect(connectionsFor()).toEqual(['jira']);
  });

  it('отказы несут код текста: основное не удаляется, дополнительных не больше предела', () => {
    twoJira();
    const refusal = (run: () => void): unknown => {
      try {
        run();
      } catch (error) {
        return error;
      }
      return undefined;
    };
    const primary = refusal(() => removeConnection(store, dir, 'jira', 'jira'));
    expect(codeOf(primary)).toEqual({
      messageCode: 'integration-primary-not-removable',
      params: { title: INTEGRATION_TITLES.jira },
    });
    const fields = { label: 'X', enabled: false, baseUrl: '', email: '', deployment: '' as const };
    for (let i = 1; i < CONNECTIONS_EXTRA_MAX; i += 1)
      saveConnection(store, dir, 'jira', `extra-${i}`, fields);
    const over = refusal(() => saveConnection(store, dir, 'jira', 'one-too-many', fields));
    expect(codeOf(over)).toEqual({
      messageCode: 'request-connections-extra-max',
      params: { field: 'id', max: CONNECTIONS_EXTRA_MAX },
    });
    expect((over as Error).message).toBe(
      `Запрос не принят: не больше ${CONNECTIONS_EXTRA_MAX} дополнительных подключений (id).`,
    );
  });

  it('основное не удаляется (409), дополнительное уходит вместе с ключом; «забыть» гасит', () => {
    twoJira();
    expect(() => removeConnection(store, dir, 'jira', 'jira')).toThrow(/только забыть/);
    forgetConnection(store, dir, 'jira', 'ops');
    expect(getStoredKey(dir, 'int:jira:ops')).toBeFalsy();
    expect(describeConnections(store, dir, 'jira')[1]).toMatchObject({
      id: 'ops',
      enabled: false,
      hasToken: false,
      host: 'b.example',
    });
    removeConnection(store, dir, 'jira', 'ops');
    expect(connectionsFor()).toEqual(['jira']);
    expect(getStoredKey(dir, 'int:jira')).toBe(KEY_A);
    expect(() => removeConnection(store, dir, 'jira', 'ops')).toThrow(/«ops» не подключена/);
  });
});

function connectionsFor(): string[] {
  return connectionsOf(readIntegrations(store), 'jira').map((c) => c.id);
}

// ── Сторож: прямые чтения сайта только у читателя и хранилища ─────────────────────────────────

const ROOT = resolve(import.meta.dirname, '../../../../../..');

/** Признаки прямого чтения подключения мимо читателя. */
const DIRECT = [
  /\.(jira|confluence|gitlab|github)\??\.(baseUrl|email|repo)\b/, // поле сайта по имени вида
  /integrations\??\.(jira|confluence|gitlab|github)\b/, // объект сайта из настроек
  /integrations\??\[\s*kind\s*\]/, // объект сайта по переменной вида
];

const OWNERS =
  /^(packages\/contracts\/src\/integration-connections\.ts|apps\/server\/src\/domains\/integrations\/(store|connections)\/|apps\/server\/src\/lib\/app-store\/)/;
const SKIP = /\.test\.|__fixtures__|\.d\.m?ts$/;
/** Ещё не переведены (этап 5 плана): веб-сущность ссылок. Новый файл сюда — только с причиной. */
const PENDING = new Set(['apps/web/src/entities/Integration/model/linkRows.ts']);

function sources(): string[] {
  const out = execFileSync(
    'git',
    [
      'ls-files',
      '--cached',
      '--others',
      '--exclude-standard',
      '--',
      ':(glob)apps/*/src/**',
      ':(glob)packages/*/src/**',
    ],
    { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  return out
    .split('\n')
    .map((line) => line.trim())
    .filter(
      (path) =>
        /\.(ts|tsx|mts|mjs|js)$/.test(path) &&
        !OWNERS.test(path) &&
        !SKIP.test(path) &&
        !PENDING.has(path) &&
        existsSync(join(ROOT, path)),
    );
}

function directLines(path: string, text: string): string[] {
  return text
    .split('\n')
    .flatMap((line, index) =>
      DIRECT.some((pattern) => pattern.test(line)) ? [`${path}:${index + 1}: ${line.trim()}`] : [],
    );
}

describe('integration-connections — сторож', () => {
  it('признаки ловят прежние чтения (проверка не может быть всегда зелёной)', () => {
    const old = [
      '  const raw = integrations.jira;',
      '    const site = siteOf(integrations[kind]);',
      '      url: jiraIssueUrl(sites.jira.baseUrl, link.jiraIssueKey),',
      '  const host = settings.integrations?.gitlab?.repo;',
    ].join('\n');
    expect(directLines('planted.ts', old)).toHaveLength(4);
    expect(directLines('ok.ts', 'const c = connectionsOf(integrations, "jira");')).toEqual([]);
  });

  it('адрес, почту и репозиторий подключения читает только `contracts/integration-connections`', () => {
    const files = sources();
    expect(files.length).toBeGreaterThan(100);
    const found = files.flatMap((path) =>
      directLines(path, readFileSync(join(ROOT, path), 'utf8')),
    );
    expect(found).toEqual([]);
  });
});
