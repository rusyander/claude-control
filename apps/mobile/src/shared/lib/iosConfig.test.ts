import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Готовность к iOS (этап 15.2). Проверяется то, что видно без Mac и без аккаунта Apple:
 * итоговый конфиг Expo (`expo config --type introspect` — это настоящий прогон всех
 * конфиг-плагинов, а не чтение app.json), `eas.json`, имена SF Symbols по списку из
 * `sf-symbols-typescript`, и ветки кода, которые зависят от платформы. Сам iOS-билд и
 * запуск на устройстве отсюда не проверить — это написано в `docs/MOBILE-BUILD.md`.
 * Android-секция сверяется тут же: правки для iOS не должны её сдвинуть.
 */

const platform = { OS: 'ios' as string };
vi.mock('react-native', () => ({ Platform: platform }));
vi.mock('expo-crypto', () => ({ getRandomBytes: (n: number) => new Uint8Array(n).fill(7) }));
vi.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'when-unlocked-this-device',
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 'after-first-unlock-this-device',
  getItemAsync: vi.fn(async () => null),
  setItemAsync: vi.fn(async () => undefined),
  deleteItemAsync: vi.fn(async () => undefined),
}));
vi.mock('expo-notifications', () => ({
  setNotificationChannelAsync: vi.fn(async () => undefined),
  AndroidImportance: { HIGH: 4 },
  AndroidNotificationVisibility: { PUBLIC: 1 },
}));
vi.mock('expo-speech-recognition', () => ({
  ExpoSpeechRecognitionModule: {},
  useSpeechRecognitionEvent: vi.fn(),
}));
vi.mock('../config/i18n', () => ({
  dict: () => ({ push: { channel: 'c' }, composer: {} }),
  useLanguage: () => 'ru',
}));

const mobileDir = fileURLToPath(new URL('../../../', import.meta.url));
const read = (rel: string): string => readFileSync(join(mobileDir, rel), 'utf8');
const json = <T>(rel: string): T => JSON.parse(read(rel)) as T;

type Plist = Record<string, unknown>;
interface Introspected {
  ios: { infoPlist: Plist; bundleIdentifier: string; entitlements?: Plist };
  android: { package: string; permissions: string[]; infoPlist?: unknown };
  locales?: Record<string, string>;
}

let config: Introspected;

beforeAll(() => {
  const cli = join(mobileDir, 'node_modules', 'expo', 'bin', 'cli');
  const run = spawnSync(process.execPath, [cli, 'config', '--type', 'introspect', '--json'], {
    cwd: mobileDir,
    encoding: 'utf8',
    env: { ...process.env, EXPO_NO_TELEMETRY: '1', CI: '1' },
  });
  if (run.status !== 0) throw new Error(`expo config упал: ${run.stderr}`);
  config = JSON.parse(run.stdout) as Introspected;
}, 120_000);

const ENGLISH = /^[\x20-\x7e]+$/;
const USAGE_KEYS = [
  'NSMicrophoneUsageDescription',
  'NSSpeechRecognitionUsageDescription',
  'NSCameraUsageDescription',
  'NSPhotoLibraryUsageDescription',
  'NSLocalNetworkUsageDescription',
] as const;

describe('iOS: итоговый Info.plist', () => {
  it.each(USAGE_KEYS)('%s задан и написан по-английски', (key) => {
    const value = config.ios.infoPlist[key];
    expect(typeof value, `${key} не задан`).toBe('string');
    expect(value as string).toMatch(ENGLISH);
    expect((value as string).length).toBeGreaterThan(20);
  });

  it('http по локальной сети разрешён, а общий обход ATS — нет', () => {
    const ats = config.ios.infoPlist.NSAppTransportSecurity as Plist;
    expect(ats.NSAllowsLocalNetworking).toBe(true);
    // Магазин требует обоснования для NSAllowsArbitraryLoads; туннель — https, локальная сеть
    // закрыта отдельным ключом.
    expect(ats.NSAllowsArbitraryLoads).not.toBe(true);
  });

  it('ссылка agentdeck:// открывает приложение', () => {
    const types = config.ios.infoPlist.CFBundleURLTypes as { CFBundleURLSchemes: string[] }[];
    expect(types.flatMap((t) => t.CFBundleURLSchemes)).toContain('agentdeck');
  });

  it('русские тексты запросов лежат в локали ru, и их набор тот же', () => {
    expect(config.ios.infoPlist.CFBundleAllowMixedLocalizations).toBe(true);
    const path = config.locales?.ru ?? '';
    expect(path, 'в app.json нет locales.ru').not.toBe('');
    const ru = json<{ ios: Record<string, string> }>(path).ios;
    for (const key of USAGE_KEYS) expect(ru[key], `${key} нет в ru`).toMatch(/[А-Яа-я]/);
  });
});

describe('Android: секция не сдвинулась', () => {
  it('пакет, разрешения и расширение сборки', () => {
    expect(config.android.package).toBe('ai.agentdeck.panel');
    expect(config.android.permissions).toEqual(
      expect.arrayContaining([
        'android.permission.CAMERA',
        'android.permission.RECORD_AUDIO',
        'android.permission.INTERNET',
      ]),
    );
    expect(config.android.infoPlist).toBeUndefined();
    const app = json<{ expo: { plugins: unknown[] } }>('app.json').expo;
    const build = app.plugins.find((p) => Array.isArray(p) && p[0] === 'expo-build-properties') as
      | [string, { android: Record<string, unknown> }]
      | undefined;
    expect(build?.[1].android).toEqual({ usesCleartextTraffic: true, minSdkVersion: 31 });
  });
});

describe('eas.json', () => {
  interface Eas {
    cli?: { appVersionSource?: string };
    build: Record<
      string,
      { distribution?: string; ios?: { simulator?: boolean }; android?: { buildType?: string } }
    >;
    submit?: unknown;
  }
  const eas = (): Eas => json<Eas>('eas.json');

  it('preview: симулятор iOS и APK Android; production есть', () => {
    const { build } = eas();
    expect(build.preview?.ios?.simulator).toBe(true);
    expect(build.preview?.android?.buildType).toBe('apk');
    expect(build.production).toBeDefined();
  });

  it('учётных данных нет: репозиторий публичный', () => {
    const text = read('eas.json');
    expect(text).not.toMatch(
      /appleId|ascAppId|appleTeamId|keystore|serviceAccount|password|token/i,
    );
    expect(eas().submit).toBeUndefined();
  });
});

describe('SF Symbols', () => {
  const known = new Set(
    [
      ...readFileSync(
        join(mobileDir, 'node_modules', 'sf-symbols-typescript', 'dist', 'index.d.ts'),
        'utf8',
      ).matchAll(/'([a-z0-9._]+)'/g),
    ].map((m) => m[1]),
  );

  const sources = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) return name === 'node_modules' ? [] : sources(full);
      return /\.tsx?$/.test(name) && !/\.test\./.test(name) ? [full] : [];
    });

  it('каждое имя ios= / ios: есть в списке SF Symbols', () => {
    const used = new Map<string, string>();
    for (const file of [...sources(join(mobileDir, 'src')), ...sources(join(mobileDir, 'app'))]) {
      for (const m of readFileSync(file, 'utf8').matchAll(/\bios(?:=|:\s*)(["'])([\w.]+)\1/g)) {
        used.set(m[2], file);
      }
    }
    expect(used.size).toBeGreaterThan(8);
    const missing = [...used].filter(([name]) => !known.has(name));
    expect(missing).toEqual([]);
  });

  it('список прочитан: в нём есть заведомо известные имена', () => {
    expect(known.has('house')).toBe(true);
    expect(known.has('no.such.symbol')).toBe(false);
  });
});

describe('ветки по платформе', () => {
  beforeEach(() => {
    platform.OS = 'ios';
  });

  it('ключ подписи читается и при заблокированном экране (после первой разблокировки)', async () => {
    const SecureStore = await import('expo-secure-store');
    const { createKey, loadKey } = await import('../api/signing/keyStore');
    await createKey('machine-1');
    const [, , setOptions] = vi.mocked(SecureStore.setItemAsync).mock.calls[0]!;
    expect(setOptions?.keychainAccessible).toBe('after-first-unlock-this-device');
    await loadKey('machine-2');
    const [, getOptions] = vi.mocked(SecureStore.getItemAsync).mock.calls[0]!;
    expect(getOptions?.keychainAccessible).toBe('after-first-unlock-this-device');
  });

  it('канал уведомлений — только Android: на iOS вызова нет', async () => {
    const Notifications = await import('expo-notifications');
    const { ensureChannel } = await import('./ensureChannel');
    await ensureChannel();
    expect(Notifications.setNotificationChannelAsync).not.toHaveBeenCalled();
    platform.OS = 'android';
    await ensureChannel();
    expect(Notifications.setNotificationChannelAsync).toHaveBeenCalledTimes(1);
  });

  it('распознавания нет: Android — по списку служб, iOS — по доступности распознавателя', async () => {
    const { recognitionMissing } = await import('./voice');
    const android = (services: string[]) => ({
      getSpeechRecognitionServices: () => services,
      isRecognitionAvailable: () => false,
    });
    expect(recognitionMissing('android', android([]))).toBe(true);
    expect(recognitionMissing('android', android(['com.google.android.as']))).toBe(false);
    // `getSpeechRecognitionServices` на iOS — не его метод: вызов бросал бы или давал пустоту.
    const ios = (available: boolean) => ({
      getSpeechRecognitionServices: () => {
        throw new Error('Android only');
      },
      isRecognitionAvailable: () => available,
    });
    expect(recognitionMissing('ios', ios(false))).toBe(true);
    expect(recognitionMissing('ios', ios(true))).toBe(false);
  });
});

describe('пути, которых тесту не видно', () => {
  it('ios/ не входит в репозиторий: нативный проект порождается из конфига', () => {
    expect(readFileSync(join(mobileDir, '.gitignore'), 'utf8')).toMatch(/^\/?ios\/?\r?$/m);
    expect(existsSync(join(mobileDir, 'eas.json'))).toBe(true);
  });
});
