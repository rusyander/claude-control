import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bridgeCanSend, hasForeignTelegramBridge } from './foreign-bridge.ts';

/**
 * Свой мост агента в Telegram узнаётся по команде хука в настройках Claude Code;
 * хуки самой панели (`outside-relay-hook`) мостом не считаются. Всё — на
 * временных файлах.
 */
describe('свой мост агента в Telegram в настройках Claude Code', () => {
  let dir: string;
  let settings: string;
  let local: string;

  const write = (file: string, commands: Record<string, string[]>) =>
    writeFileSync(
      file,
      JSON.stringify({
        hooks: Object.fromEntries(
          Object.entries(commands).map(([event, list]) => [
            event,
            [{ matcher: '', hooks: list.map((command) => ({ type: 'command', command })) }],
          ]),
        ),
      }),
    );

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cc-foreign-bridge-'));
    settings = join(dir, 'settings.json');
    local = join(dir, 'settings.local.json');
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('хук со словом telegram в команде — мост есть', () => {
    write(settings, { PermissionRequest: ['node "/home/u/.claude/hooks/telegram-ask-relay.mjs"'] });
    expect(hasForeignTelegramBridge([settings, local])).toBe(true);
  });

  it('мост только в settings.local.json — тоже найден', () => {
    write(settings, { Stop: ['node lint.mjs'] });
    write(local, { Stop: ['node "/home/u/.claude/hooks/Telegram-Stop-Note.mjs"'] });
    expect(hasForeignTelegramBridge([settings, local])).toBe(true);
  });

  it('только хуки панели (outside-relay-hook) — моста нет', () => {
    write(settings, {
      PermissionRequest: ['node "/srv/agentdeck/outside-relay-hook.mjs" --telegram'],
      Stop: ['node "/srv/agentdeck/outside-relay-hook.mjs"'],
    });
    expect(hasForeignTelegramBridge([settings, local])).toBe(false);
  });

  it('хуки без telegram, файлов нет или они битые — моста нет', () => {
    expect(hasForeignTelegramBridge([settings, local])).toBe(false);
    write(settings, { PreToolUse: ['node guard.mjs'] });
    writeFileSync(local, '{ not json');
    expect(hasForeignTelegramBridge([settings, local])).toBe(false);
    writeFileSync(settings, JSON.stringify({ hooks: { Stop: [{ hooks: 'telegram' }, null] } }));
    expect(hasForeignTelegramBridge([settings])).toBe(false);
  });
});

/**
 * Может ли мост правда написать (ревью N1): стоит хук — мало, без ядра инбокса рядом со
 * слоем хуков, бота и чата мост молча выходит. Панель промолчала бы по такой записи —
 * и ход остался бы без сообщения. Раскладка — как у моста: `<root>/hooks/<скрипт>`,
 * `<root>/mcp-servers/telegram-inbox/inbox-core.mjs`, секреты `<root>/.mcp-secrets.env`.
 */
describe('мост агента в Telegram правда может писать (bridgeCanSend)', () => {
  let root: string;
  let files: { settings: string; settingsLocal: string; secretsEnv: string };
  const ASK = (dir: string) => `node "${join(dir, 'hooks', 'telegram-ask-relay.mjs')}"`;

  const settingsWith = (file: string, body: Record<string, unknown>) =>
    writeFileSync(file, JSON.stringify(body));
  const hooks = (event: string, command: string) => ({
    [event]: [{ matcher: '', hooks: [{ type: 'command', command }] }],
  });
  const core = () => {
    mkdirSync(join(root, 'mcp-servers', 'telegram-inbox'), { recursive: true });
    writeFileSync(join(root, 'mcp-servers', 'telegram-inbox', 'inbox-core.mjs'), '');
  };
  const secrets = (text: string, file = files.secretsEnv) => writeFileSync(file, text);

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cc-bridge-sends-'));
    files = {
      settings: join(root, 'settings.json'),
      settingsLocal: join(root, 'settings.local.json'),
      secretsEnv: join(root, '.mcp-secrets.env'),
    };
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('хук, ядро и бот с чатом в файле секретов — пишет', () => {
    settingsWith(files.settings, { hooks: hooks('PermissionRequest', ASK(root)) });
    core();
    secrets('# bot\nTELEGRAM_BOT_TOKEN="1:abc"\nTELEGRAM_CHAT_ID=42\n');
    expect(bridgeCanSend(files, {})).toBe(true);
    expect(bridgeCanSend(files, {}, 'PermissionRequest')).toBe(true);
  });

  it('хук стоит, а секретов нет — не пишет (запись моста есть, сообщения нет)', () => {
    settingsWith(files.settings, { hooks: hooks('PermissionRequest', ASK(root)) });
    core();
    expect(bridgeCanSend(files, {})).toBe(false);
    secrets('TELEGRAM_BOT_TOKEN=1:abc\n');
    expect(bridgeCanSend(files, {})).toBe(false);
  });

  it('чего нет в файле, добирается из окружения сессии: процесс и блоки env настроек', () => {
    settingsWith(files.settings, {
      hooks: hooks('PermissionRequest', ASK(root)),
      env: { TELEGRAM_CHAT_ID: '42' },
    });
    core();
    secrets('TELEGRAM_BOT_TOKEN=1:abc\n');
    expect(bridgeCanSend(files, {})).toBe(true);
    settingsWith(files.settings, { hooks: hooks('PermissionRequest', ASK(root)) });
    expect(bridgeCanSend(files, {})).toBe(false);
    expect(bridgeCanSend(files, { TELEGRAM_CHAT_ID: '42' })).toBe(true);
  });

  it('файл секретов из TG_RELAY_SECRETS_FILE, иначе MCP_SECRETS_FILE', () => {
    settingsWith(files.settings, { hooks: hooks('PermissionRequest', ASK(root)) });
    core();
    const other = join(root, 'other.env');
    secrets('TELEGRAM_BOT_TOKEN=1:abc\nTELEGRAM_CHAT_ID=42\n', other);
    expect(bridgeCanSend(files, {})).toBe(false);
    expect(bridgeCanSend(files, { TG_RELAY_SECRETS_FILE: other })).toBe(true);
    expect(bridgeCanSend(files, { MCP_SECRETS_FILE: other })).toBe(true);
  });

  it('CLAUDE_TG_RELAY=0 (в окружении или в env настроек) — мост выключен', () => {
    settingsWith(files.settingsLocal, {
      hooks: hooks('PermissionRequest', ASK(root)),
      env: { CLAUDE_TG_RELAY: 'off' },
    });
    core();
    secrets('TELEGRAM_BOT_TOKEN=1:abc\nTELEGRAM_CHAT_ID=42\n');
    expect(bridgeCanSend(files, {})).toBe(false);
    settingsWith(files.settingsLocal, { hooks: hooks('PermissionRequest', ASK(root)) });
    expect(bridgeCanSend(files, {})).toBe(true);
    expect(bridgeCanSend(files, { CLAUDE_TG_RELAY: '0' })).toBe(false);
  });

  it('ядра инбокса рядом со слоем хуков нет — не пишет; TG_RELAY_CORE указывает своё', () => {
    settingsWith(files.settings, { hooks: hooks('PermissionRequest', ASK(root)) });
    secrets('TELEGRAM_BOT_TOKEN=1:abc\nTELEGRAM_CHAT_ID=42\n');
    expect(bridgeCanSend(files, {})).toBe(false);
    const own = join(root, 'core.mjs');
    writeFileSync(own, '');
    expect(bridgeCanSend(files, { TG_RELAY_CORE: own })).toBe(true);
    expect(bridgeCanSend(files, { TG_RELAY_CORE: join(root, 'nope.mjs') })).toBe(false);
  });

  it('мост только в Stop — для вопросов (PermissionRequest) его нет; хук панели — не мост', () => {
    settingsWith(files.settings, {
      hooks: hooks('Stop', `node "${join(root, 'hooks', 'telegram-stop-note.mjs')}"`),
    });
    core();
    secrets('TELEGRAM_BOT_TOKEN=1:abc\nTELEGRAM_CHAT_ID=42\n');
    expect(bridgeCanSend(files, {})).toBe(true);
    expect(bridgeCanSend(files, {}, 'PermissionRequest')).toBe(false);
    settingsWith(files.settings, {
      hooks: hooks('PermissionRequest', 'node "/srv/agentdeck/outside-relay-hook.mjs" --telegram'),
    });
    expect(bridgeCanSend(files, {})).toBe(false);
  });
});

/**
 * Паритет с самим мостом: его `openInbox` (слой хуков владельца) копируется во временный
 * каталог вместе с ядром инбокса и решает те же случаи, что `bridgeCanSend`. Слоя на этой
 * машине нет — блок пропускается. Копии не сетевые: `openInbox` только собирает объект.
 */
const LAYER = join(homedir(), '.claude');
const COMMON = join(LAYER, 'hooks', 'lib', 'telegram-relay-common.mjs');
const CORE = join(LAYER, 'mcp-servers', 'telegram-inbox', 'inbox-core.mjs');

describe.skipIf(!existsSync(COMMON) || !existsSync(CORE))('паритет с openInbox моста', () => {
  let root: string;
  let files: { settings: string; settingsLocal: string; secretsEnv: string };
  type OpenInbox = (env: Record<string, string>) => Promise<unknown>;
  let openInbox: OpenInbox;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'cc-bridge-parity-'));
    mkdirSync(join(root, 'hooks', 'lib'), { recursive: true });
    mkdirSync(join(root, 'mcp-servers', 'telegram-inbox'), { recursive: true });
    copyFileSync(COMMON, join(root, 'hooks', 'lib', 'telegram-relay-common.mjs'));
    copyFileSync(CORE, join(root, 'mcp-servers', 'telegram-inbox', 'inbox-core.mjs'));
    const common = (await import(
      pathToFileURL(join(root, 'hooks', 'lib', 'telegram-relay-common.mjs')).href
    )) as { openInbox: OpenInbox };
    openInbox = common.openInbox;
    files = {
      settings: join(root, 'settings.json'),
      settingsLocal: join(root, 'settings.local.json'),
      secretsEnv: join(root, '.mcp-secrets.env'),
    };
    writeFileSync(
      files.settings,
      JSON.stringify({
        hooks: {
          PermissionRequest: [
            {
              matcher: '',
              hooks: [
                {
                  type: 'command',
                  command: `node "${join(root, 'hooks', 'telegram-ask-relay.mjs')}"`,
                },
              ],
            },
          ],
        },
      }),
    );
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const SAFE = (dir: string) =>
    `TELEGRAM_CACHE_FILE=${join(dir, 'cache.json')}\nTELEGRAM_ASKS_FILE=${join(dir, 'asks.json')}\n`;

  const cases: [string, (dir: string) => string | undefined, Record<string, string>][] = [
    [
      'бот и чат в файле',
      (dir) => `${SAFE(dir)}TELEGRAM_BOT_TOKEN=1:abc\nTELEGRAM_CHAT_ID=42\n`,
      {},
    ],
    ['файла секретов нет', () => undefined, {}],
    ['в файле только бот', (dir) => `${SAFE(dir)}TELEGRAM_BOT_TOKEN=1:abc\n`, {}],
    [
      'бот в файле, чат в окружении',
      (dir) => `${SAFE(dir)}TELEGRAM_BOT_TOKEN='1:abc'\n`,
      { TELEGRAM_CHAT_ID: '42' },
    ],
    [
      'чат пустой строкой',
      (dir) => `${SAFE(dir)}TELEGRAM_BOT_TOKEN=1:abc\nTELEGRAM_CHAT_ID=""\n`,
      {},
    ],
    [
      'ядро указано и его нет',
      (dir) => `${SAFE(dir)}TELEGRAM_BOT_TOKEN=1:abc\nTELEGRAM_CHAT_ID=42\n`,
      { TG_RELAY_CORE: 'x/none.mjs' },
    ],
  ];

  for (const [name, text, extra] of cases) {
    it(`${name}: панель решает так же, как мост`, async () => {
      const body = text(root);
      if (body !== undefined) writeFileSync(files.secretsEnv, body);
      const env: Record<string, string> = {
        CLAUDE_CONFIG_DIR: root,
        ...extra,
        ...(extra.TG_RELAY_CORE ? { TG_RELAY_CORE: join(root, extra.TG_RELAY_CORE) } : {}),
      };
      const bridge = (await openInbox(env)) !== null;
      expect(bridgeCanSend(files, env, 'PermissionRequest')).toBe(bridge);
    });
  }

  it('случаи разные: мост пишет хоть в одном и молчит хоть в одном', async () => {
    writeFileSync(files.secretsEnv, `${SAFE(root)}TELEGRAM_BOT_TOKEN=1:abc\nTELEGRAM_CHAT_ID=42\n`);
    expect(await openInbox({ CLAUDE_CONFIG_DIR: root })).not.toBeNull();
    writeFileSync(files.secretsEnv, SAFE(root));
    expect(await openInbox({ CLAUDE_CONFIG_DIR: root })).toBeNull();
  });
});
