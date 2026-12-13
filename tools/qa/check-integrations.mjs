/**
 * Прогон раздела «Интеграции» — вкладка настроек и привязка проекта.
 *
 * Проверяется то, ради чего раздел заведён: каждая система — своя карточка, и в
 * списке только заведённые; остальные добавляются выбором, а уже работающие у
 * агента MCP-серверы переносятся «Найти уже подключённые» — с подтверждением,
 * маской вместо ключа и живой проверкой после переноса. Сохранение уносит
 * настройки И токен ОДНИМ запросом, само значение токена на экран не попадает ни
 * разу, живая проверка ходит своим маршрутом и её итог виден в карточке,
 * «Забыть» стирает ключ, события Telegram уходят списком, а в разделе тестов
 * привязку можно найти поиском и прикрепить к проекту.
 *
 * Весь API подменён: настоящая проверка связи ходит в чужой Atlassian, которого
 * на машине проверяющего нет и быть не должно. Тем же приёмом живут
 * `check-project-tests.mjs`, `check-attention.mjs` и `check-project-code.mjs`.
 *
 * Запуск: `node tools/qa/check-integrations.mjs` при поднятом `pnpm dev`.
 */
import { chromium } from 'playwright';
import { bypassOnboarding } from './bypass-onboarding.mjs';

const BASE = process.env.APP_URL ?? 'http://localhost:8888';
const PROJECT = { name: 'QA проект', path: 'C:/qa-project' };

/** Настоящее значение ключа: оно не должно появиться на экране никогда. */
const SECRET = ['atl', 'secret', 'value', '0000'].join('-');

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });

const SITE = { enabled: false, baseUrl: '', email: '', deployment: '' };
const FORGE = { enabled: false, baseUrl: '', repo: '' };
const TMS = { enabled: false, baseUrl: '', projectKey: '', groupId: '' };

/**
 * Состояние «сервера»: настройки интеграций и итоги проверок. Заведены две —
 * Jira (адрес и ключ) и Telegram (чат); остальные восемь пусты и в списке
 * стоять не должны.
 */
let settings = {
  jira: {
    ...SITE,
    baseUrl: 'https://site.atlassian.net',
    email: 'qa@example.com',
    deployment: 'cloud',
  },
  confluence: SITE,
  gitlab: FORGE,
  github: FORGE,
  telegram: { enabled: false, chatId: '@qa', events: [] },
  zephyr: TMS,
  xray: TMS,
  testit: TMS,
  ci: { enabled: false, kind: '', repo: '', workflow: '', artifact: '' },
  webhook: { enabled: false, url: '', events: [] },
};

const IDS = Object.keys(settings);
const bare = (id) => ({
  id,
  enabled: false,
  hasToken: false,
  maskedToken: '',
  state: 'unchecked',
  detail: '',
});
// Telegram с токеном и чатом — карточка «подключено»: без токена она показывает только шаги
// подключения, и проверке событий и пробного сообщения нечего нажать.
const TOKENS = { jira: 'atl…0000', telegram: '7000…GH' };
let statuses = IDS.map((id) =>
  TOKENS[id] ? { ...bare(id), hasToken: true, maskedToken: TOKENS[id] } : bare(id),
);

/** Находки среди MCP-серверов: полная, её проектный дубль, неполная и уже подключённая. */
const FOUND = [
  {
    key: 'user:gl:gitlab',
    id: 'gitlab',
    server: 'gitlab-acme',
    source: 'user',
    launch: 'npx',
    package: '@zereight/mcp-gitlab',
    fields: { baseUrl: 'https://gitlab.acme.local' },
    hasToken: true,
    maskedToken: 'glp…7f3a',
    missing: [],
    alreadyConnected: false,
    replaces: false,
  },
  {
    key: 'project:gl:gitlab',
    id: 'gitlab',
    server: 'gitlab-repo',
    source: 'mcp-json',
    project: 'C:/qa-project',
    launch: 'npx',
    package: '@zereight/mcp-gitlab',
    fields: { baseUrl: 'https://gitlab.acme.local' },
    hasToken: true,
    maskedToken: 'glp…91c2',
    missing: [],
    alreadyConnected: false,
    replaces: false,
  },
  {
    key: 'user:tg:telegram',
    id: 'telegram',
    server: 'telegram-inbox',
    source: 'user',
    launch: 'command',
    package: '',
    fields: {},
    hasToken: true,
    maskedToken: '123…abcd',
    missing: ['chatId'],
    alreadyConnected: false,
    replaces: false,
  },
  {
    key: 'user:atl:jira',
    id: 'jira',
    server: 'atlassian',
    source: 'user',
    launch: 'docker',
    package: 'ghcr.io/sooperset/mcp-atlassian:latest',
    fields: { baseUrl: 'https://site.atlassian.net', deployment: 'cloud' },
    hasToken: true,
    maskedToken: 'atl…0000',
    missing: [],
    alreadyConnected: true,
    replaces: false,
  },
];

/** Что ушло на сервер — по этому проверяется, что кнопки делают обещанное. */
let saved;
let checked = [];
let forgotten;
let telegramTested = false;
let savedLink;
let applied;

// Заплата настроек держится ссылкой: проверка меняет карточки по ходу, а
// `bypassOnboarding` захватывает объект один раз — переприсваивание `settings`
// до страницы бы не дошло.
const settingsPatch = { integrations: settings };
await bypassOnboarding(page, settingsPatch);

const problems = [];
page.on('pageerror', (error) => problems.push(error.message));
page.on('console', (message) => message.type() === 'error' && problems.push(message.text()));
// «Failed to load resource» в консоли без адреса — красное должно назвать, какой запрос отказал.
page.on('response', (response) => {
  if (response.status() >= 400) {
    problems.push(
      `${response.status()} ${response.request().method()} ${new URL(response.url()).pathname}`,
    );
  }
});

const statusOf = (id) => statuses.find((item) => item.id === id);
const setSettings = (next) => {
  settings = next;
  settingsPatch.integrations = settings;
};

// Общее раньше частного: Playwright отдаёт запрос ПОСЛЕДНЕМУ подходящему
// обработчику, а `/integrations/links` подходит и к `/integrations/*`.
await page.route('**/api/integrations', async (route) => route.fulfill({ json: statuses }));

await page.route('**/api/integrations/*', async (route) => {
  const request = route.request();
  const id = new URL(request.url()).pathname.split('/').pop();

  if (request.method() === 'DELETE') {
    forgotten = id;
    statuses = statuses.map((item) =>
      item.id === id ? { ...item, hasToken: false, maskedToken: '', enabled: false } : item,
    );
    return route.fulfill({ json: statusOf(id) });
  }

  if (request.method() === 'PUT') {
    saved = { id, ...request.postDataJSON() };
    setSettings({ ...settings, [id]: { ...settings[id], ...saved.settings } });
    statuses = statuses.map((item) =>
      item.id === id
        ? {
            ...item,
            enabled: Boolean(saved.settings.enabled),
            hasToken: item.hasToken || Boolean(saved.token),
            maskedToken: saved.token ? 'atl…0000' : item.maskedToken,
          }
        : item,
    );
    return route.fulfill({ json: statusOf(id) });
  }

  return route.fulfill({ json: statusOf(id) });
});

// Карточка Telegram читает бота ответов вложенным путём (`*` выше его не ловит), а стенд отдаёт его
// только проверенному устройству (human:secret) — без подмены безголовый браузер получает 403.
await page.route('**/api/integrations/telegram/answers', async (route) =>
  route.fulfill({
    json: {
      settings: { enabled: false, afterMinutes: 3, ownerId: '', ownerName: '' },
      hasToken: false,
      maskedToken: '',
      usesNotifyBot: false,
      status: { state: 'off' },
      open: 0,
    },
  }),
);
await page.route('**/api/integrations/telegram/connect', async (route) =>
  route.request().method() === 'GET'
    ? route.fulfill({ json: { state: 'idle' } })
    : route.fallback(),
);
await page.route('**/api/integrations/telegram/answers/core-binding', async (route) =>
  route.fulfill({
    json: { fingerprint: null, bound: false, reachable: true, ownerName: '', listening: false },
  }),
);

await page.route('**/api/integrations/discover', async (route) => {
  const request = route.request();
  if (request.method() === 'POST') {
    applied = request.postDataJSON().keys;
    const chosen = FOUND.filter((item) => applied.includes(item.key));
    for (const item of chosen) {
      setSettings({
        ...settings,
        [item.id]: { ...settings[item.id], ...item.fields, enabled: true },
      });
      statuses = statuses.map((card) =>
        card.id === item.id
          ? { ...card, enabled: true, hasToken: true, maskedToken: item.maskedToken }
          : card,
      );
    }
    return route.fulfill({ json: chosen.map((item) => statusOf(item.id)) });
  }
  return route.fulfill({ json: { found: FOUND, scanned: 6 } });
});

await page.route('**/api/integrations/*/check', async (route) => {
  const id = new URL(route.request().url()).pathname.split('/').at(-2);
  checked.push(id);
  statuses = statuses.map((item) =>
    item.id === id
      ? {
          ...item,
          state: 'ok',
          detail: 'связь есть',
          account: 'QA Робот',
          deployment: id === 'jira' ? 'cloud' : undefined,
          checkedAt: '2026-09-07T10:00:00.000Z',
        }
      : item,
  );
  return route.fulfill({ json: statusOf(id) });
});

await page.route('**/api/integrations/telegram/test', async (route) => {
  telegramTested = true;
  return route.fulfill({ json: { ok: true } });
});

await page.route('**/api/integrations/mcp/connect', async (route) =>
  route.fulfill({ json: { name: 'atlassian' } }),
);

await page.route('**/api/integrations/jira/projects*', async (route) =>
  route.fulfill({ json: [{ id: '1', key: 'QA', name: 'Качество' }] }),
);

const jiraSearchUrls = [];
await page.route('**/api/integrations/jira/search*', async (route) => {
  jiraSearchUrls.push(route.request().url());
  return route.fulfill({
    json: [
      {
        key: 'QA-42',
        summary: 'Оплата картой не проходит',
        status: 'В работе',
        type: 'Bug',
        url: 'https://site.atlassian.net/browse/QA-42',
      },
    ],
  });
});

await page.route('**/api/integrations/confluence/search*', async (route) =>
  route.fulfill({
    json: [
      {
        id: '77',
        title: 'Требования к оплате',
        spaceKey: 'QA',
        url: 'https://site.atlassian.net/wiki/x/77',
      },
    ],
  }),
);

let links = { project: {}, groups: {} };
await page.route('**/api/integrations/links*', async (route) => {
  const request = route.request();
  if (request.method() === 'PUT') {
    savedLink = request.postDataJSON();
    const link = savedLink.link;
    links = savedLink.groupId
      ? { ...links, groups: { ...links.groups, [savedLink.groupId]: link } }
      : { ...links, project: link };
  }
  if (request.method() === 'DELETE') links = { project: {}, groups: {} };
  return route.fulfill({ json: links });
});

// ── Другие подключения (P207): `extra[]` в настройках + список подключений с маской ─────────────
// Второй ключ — своё значение: ни он, ни SECRET не должны появиться ни в одном ответе на экране.
const SECRET_EXTRA = ['ops', 'secret', 'value', '1111'].join('-');
settings.jira.extra = [
  {
    id: 'ops',
    label: 'Эксплуатация',
    enabled: true,
    baseUrl: 'https://ops.example.com',
    email: 'ops@example.com',
    deployment: 'server',
  },
];
const extraState = { ops: { state: 'unchecked', hasToken: true, maskedToken: 'ops…1111' } };
const connectionCalls = [];
const hostOf = (url) => {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
};
const connectionsList = () => [
  {
    kind: 'jira',
    id: 'jira',
    label: '',
    host: 'site.atlassian.net',
    primary: true,
    enabled: false,
    hasToken: true,
    maskedToken: 'atl…0000',
    state: 'unchecked',
  },
  ...(settings.jira.extra ?? []).map((row) => ({
    kind: 'jira',
    id: row.id,
    label: row.label,
    host: hostOf(row.baseUrl),
    primary: false,
    enabled: row.enabled,
    hasToken: extraState[row.id]?.hasToken ?? false,
    maskedToken: extraState[row.id]?.maskedToken ?? '',
    state: extraState[row.id]?.state ?? 'unchecked',
    ...(row.id === 'ops' ? { sources: 2 } : {}),
  })),
];
// Позже общего `**/api/integrations/*`: последний подходящий обработчик выигрывает.
await page.route('**/api/integrations/connections', async (route) =>
  route.fulfill({ json: connectionsList() }),
);
await page.route('**/api/integrations/connections/*/*', async (route) => {
  const request = route.request();
  const [, kind, connId] = new URL(request.url()).pathname.match(/connections\/([^/]+)\/([^/]+)$/);
  const body = request.method() === 'PUT' ? request.postDataJSON() : undefined;
  connectionCalls.push({ method: request.method(), kind, connId, body });
  const rows = settings.jira.extra ?? [];
  if (request.method() === 'DELETE') {
    settings.jira.extra = rows.filter((row) => row.id !== connId);
    return route.fulfill({ json: { ok: true } });
  }
  const row = { id: connId, ...body.settings };
  settings.jira.extra = rows.some((r) => r.id === connId)
    ? rows.map((r) => (r.id === connId ? row : r))
    : [...rows, row];
  if (body.token)
    extraState[connId] = { state: 'unchecked', hasToken: true, maskedToken: 'sec…2222' };
  return route.fulfill({ json: connectionsList().find((c) => c.id === connId) });
});
await page.route('**/api/integrations/connections/*/*/check', async (route) => {
  const connId = new URL(route.request().url()).pathname.split('/').at(-2);
  connectionCalls.push({ method: 'CHECK', connId });
  extraState[connId] = { ...extraState[connId], state: 'ok' };
  return route.fulfill({ json: { id: connId, state: 'ok', detail: '', account: 'Ops QA' } });
});

// Разделы, которые страница дёргает попутно: молчащий маршрут дал бы 404 в
// консоль вместо проверки.
await page.route('**/api/mcp', async (route) => route.fulfill({ json: [] }));
await page.route('**/api/project-git*', async (route) =>
  route.fulfill({
    json: { isRepo: false, detached: false, unborn: false, branches: [], changes: [] },
  }),
);
await page.route('**/api/chats/projects*', async (route) =>
  route.fulfill({
    json: [
      {
        path: PROJECT.path,
        name: PROJECT.name,
        exists: true,
        lastActivity: '2026-09-01T10:00:00.000Z',
        chats: [],
      },
    ],
  }),
);
await page.route('**/api/project-tests/runs*', async (route) =>
  route.fulfill({ json: { runs: [] } }),
);
await page.route('**/api/project-tests/plans*', async (route) =>
  route.fulfill({ json: { plans: [] } }),
);
await page.route('**/api/project-tests/manual*', async (route) => route.fulfill({ json: {} }));
// Разбор, риск, карантин и веха спрашиваются самим разделом при открытии. Проект
// здесь выдуман, поэтому без подмены это 400 в консоли — то есть красная проверка
// «ошибок нет» про чужую страницу, а не про интеграции.
await page.route('**/api/project-tests/lint*', async (route) =>
  route.fulfill({
    json: {
      findings: [],
      byRule: [],
      duplicates: [],
      checked: 0,
      checkedAt: '2026-09-08T10:00:00.000Z',
    },
  }),
);
await page.route('**/api/project-tests/risk*', async (route) =>
  route.fulfill({ json: { items: [], checkedAt: '2026-09-08T10:00:00.000Z' } }),
);
await page.route('**/api/project-tests/quarantine*', async (route) =>
  route.fulfill({
    json: {
      lift: [],
      quarantine: [],
      stale: [],
      thresholds: { greenStreak: 5, stability: 70, minRuns: 4 },
      checkedAt: '2026-09-08T10:00:00.000Z',
    },
  }),
);
await page.route('**/api/project-tests/release*', async (route) =>
  route.fulfill({ json: { releases: [] } }),
);
await page.route('**/api/project-tests/impact*', async (route) =>
  route.fulfill({ json: { files: [], cases: [] } }),
);
await page.route('**/api/project-tests?*', async (route) =>
  route.fulfill({
    json: {
      projectPath: PROJECT.path,
      dir: '.agent/tests',
      hasConvention: true,
      sharedSteps: [],
      environments: [],
      schema: { attributes: [], statuses: [] },
      views: [],
      plans: [],
      groups: [{ id: 'gui', title: 'GUI', file: '.agent/tests/gui.tests.json', cases: [] }],
    },
  }),
);
// История кейса и отметки «нестабилен» библиотеки — свои ручки; без заглушки
// запрос ушёл бы на реальный стенд с выдуманным путём проекта.
await page.route('**/api/project-tests/flaky*', async (route) =>
  route.fulfill({ json: { window: 10, minFlips: 2, cases: [] } }),
);
await page.route('**/api/project-tests/case-history*', async (route) =>
  route.fulfill({
    json: { groupId: '', caseId: '', entries: [], flaky: { isFlaky: false, flips: 0, runs: 0 } },
  }),
);

let bad = 0;
const check = (ok, text) => {
  console.log(`${ok ? 'ок  ' : 'ПЛОХО'} ${text}`);
  if (!ok) bad += 1;
};

const main = page.getByRole('main').or(page.locator('body')).first();
// Карточка — по заголовку целиком: «Jira» встречается и в подсказках Confluence.
const cardOf = (title) =>
  page
    .locator('div[class*="padding-md"]')
    .filter({
      has: page.locator('[data-agent-anchor] > span:first-child', {
        hasText: new RegExp(`^${title}$`),
      }),
    })
    .last();
const cardTitles = () =>
  page.locator('div[class*="padding-md"] [data-agent-anchor] > span:first-child').allInnerTexts();

// ── Вкладка настроек: только заведённые ─────────────────────────────────────
await page.goto(`${BASE}/settings?tab=integrations`, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('nav');
await page.waitForTimeout(1500);

const opened = (await main.getByRole('tab', { name: /Интеграции/ }).count()) > 0;
check(opened, 'в настройках есть вкладка «Интеграции»');
if (!opened) {
  console.log('\nВкладка не открылась — остальные проверки не выполнялись.');
  await browser.close();
  process.exit(1);
}

const initial = await cardTitles();
check(
  initial.join(',') === 'Jira,Telegram',
  `в списке только заведённые (Jira с ключом, Telegram с чатом): ${initial.join(', ')}`,
);

// Маска вместо ключа. Проверяем ВЕСЬ текст страницы: секрет не должен
// оказаться ни в подписи, ни в подсказке, ни в значении поля.
const pageText = await page.evaluate(() => document.body.innerText);
const inputs = await page
  .locator('input')
  .evaluateAll((nodes) => nodes.map((node) => node.value ?? '').join(' | '));
check(!pageText.includes(SECRET) && !inputs.includes(SECRET), 'сырой токен на экране не появился');
check(pageText.includes('atl…0000'), 'сохранённый ключ показан маской');

// ── «Другие подключения» в карточке Jira (P207) ─────────────────────────────
{
  const extra = cardOf('Jira').locator('[data-extra-connections="jira"]');
  const ops = extra.locator('[data-extra-connection="ops"]');
  const opsText = (await ops.innerText().catch(() => '')).replace(/\s+/g, ' ');
  check(
    /Эксплуатация/.test(opsText) &&
      /ops\.example\.com/.test(opsText) &&
      /ключ ops…1111/.test(opsText) &&
      /2 источника входящих/.test(opsText),
    `в карточке Jira — «Другие подключения»: «Эксплуатация», хост, маска ключа, 2 источника: ${opsText.slice(0, 160)}`,
  );
  check(
    (await cardOf('Telegram').locator('[data-extra-connections]').count()) === 0,
    'у Telegram «Других подключений» нет — одиночная система',
  );
  // Кадр блока для глаз (SHOTS_DIR задан — снимаем; без него проверка ничего не пишет).
  if (process.env.SHOTS_DIR) {
    await extra.screenshot({ path: `${process.env.SHOTS_DIR}/extra-connections.png` });
  }

  await extra.locator('[data-extra-add="jira"]').click();
  const form = extra.locator('[data-extra-form="new"]');
  await form.getByLabel('Название').fill('Второй сайт');
  check(
    await form.locator('[data-extra-save]').isDisabled(),
    'без адреса сайта новое подключение не сохраняется',
  );
  await form.getByLabel(/Адрес/).first().fill('https://second.example.com');
  check(
    (await form.locator('[data-extra-id]').getAttribute('data-extra-id')) === 'second-example-com',
    'имя для источников из хоста (у кириллического названия латиницы нет): second-example-com',
  );
  await form.getByLabel('Ключ доступа').fill(SECRET_EXTRA);
  await form.locator('[data-extra-save]').click();
  await extra.locator('[data-extra-connection="second-example-com"]').waitFor({ timeout: 5000 });
  const put = connectionCalls.find((c) => c.method === 'PUT' && c.connId === 'second-example-com');
  check(
    put?.kind === 'jira' &&
      put.body.token === SECRET_EXTRA &&
      put.body.settings.baseUrl === 'https://second.example.com' &&
      put.body.settings.label === 'Второй сайт' &&
      put.body.settings.enabled === true &&
      !JSON.stringify(put.body.settings).includes(SECRET_EXTRA),
    'сохранение — PUT /connections/jira/second-example-com: поля сайта, ключ отдельным полем',
  );
  check(
    (await extra.locator('[data-extra-form]').count()) === 0 &&
      /ключ sec…2222/.test(
        await extra.locator('[data-extra-connection="second-example-com"]').innerText(),
      ),
    'форма закрылась, новое подключение в списке с маской ключа',
  );

  await extra.locator('[data-extra-edit="second-example-com"]').click();
  const edit = extra.locator('[data-extra-form="second-example-com"]');
  await edit.getByLabel('Название').fill('Второй');
  await edit.locator('[data-extra-save]').click();
  await extra.locator('[data-extra-form]').waitFor({ state: 'detached', timeout: 5000 });
  const renamed = connectionCalls.filter((c) => c.method === 'PUT').at(-1);
  check(
    renamed?.connId === 'second-example-com' &&
      renamed.body.settings.label === 'Второй' &&
      !('token' in renamed.body),
    'правка — тот же id, пустой ключ не уходит (ключ не стирается)',
  );

  await extra.locator('[data-extra-check="ops"]').click();
  await page.waitForTimeout(800);
  check(
    connectionCalls.some((c) => c.method === 'CHECK' && c.connId === 'ops') &&
      /связь есть/.test(await ops.innerText()),
    '«Проверить связь» — своим маршрутом, итог в строке подключения',
  );

  await extra.locator('[data-extra-remove="ops"]').click();
  const confirm = page.getByRole('alertdialog').or(page.getByRole('dialog')).last();
  const confirmText = (await confirm.innerText().catch(() => '')).replace(/\s+/g, ' ');
  check(
    /Удалить подключение «Эксплуатация»/.test(confirmText) &&
      /2 источника входящих/.test(confirmText) &&
      /перестанут читаться/.test(confirmText),
    `удаление предупреждает числом источников: ${confirmText.slice(0, 200)}`,
  );
  await confirm.getByRole('button', { name: 'Удалить' }).click();
  await ops.waitFor({ state: 'detached', timeout: 5000 }).catch(() => undefined);
  check(
    connectionCalls.some((c) => c.method === 'DELETE' && c.connId === 'ops') &&
      (await ops.count()) === 0,
    'подтверждено — DELETE /connections/jira/ops, строка ушла',
  );

  const after = await page.evaluate(() => document.body.innerText);
  const fields = await page
    .locator('input')
    .evaluateAll((nodes) => nodes.map((node) => node.value ?? '').join(' | '));
  check(
    !after.includes(SECRET_EXTRA) && !fields.includes(SECRET_EXTRA),
    'ключ второго подключения на экране не остался',
  );
}

// ── «Добавить интеграцию» ───────────────────────────────────────────────────
const addSelect = main.getByLabel(/Добавить интеграцию/).first();
check((await addSelect.count()) > 0, 'есть выбор «Добавить интеграцию»');
const addOptions = await addSelect.locator('option').allInnerTexts();
check(
  !addOptions.includes('Jira') &&
    addOptions.includes('Confluence') &&
    addOptions.includes('Test IT'),
  `в выборе — только незаведённые: ${addOptions.join(', ')}`,
);
await addSelect.selectOption({ label: 'Confluence' });
await page.waitForTimeout(400);
check(
  (await cardTitles()).join(',') === 'Jira,Confluence,Telegram',
  `добавленная карточка встала на своё место в общем порядке: ${(await cardTitles()).join(', ')}`,
);
check(
  !(await addSelect.locator('option').allInnerTexts()).includes('Confluence'),
  'добавленная из выбора ушла',
);

// ── «Найти уже подключённые» ────────────────────────────────────────────────
await main.getByRole('button', { name: /Найти уже подключённые/ }).click();
await page.waitForTimeout(1000);
const panel = page
  .locator('div[class*="padding-md"]')
  .filter({ hasText: 'Найдено среди MCP-серверов' })
  .last();
check((await panel.count()) > 0, 'панель находок открылась');
const panelText = await panel.innerText();
check(
  panelText.includes('gitlab-acme') && panelText.includes('telegram-inbox'),
  'видно, в каком MCP-сервере что найдено',
);
check(
  panelText.includes('glp…7f3a') && !panelText.includes(SECRET),
  'ключ находки — только маской',
);
check(/не хватает: Чат/.test(panelText), 'неполная находка называет, чего не хватает');
check(/уже подключено/.test(panelText), 'уже подключённая помечена');
const boxes = panel.locator('input[type="checkbox"]');
check(
  (await boxes.nth(0).isChecked()) && !(await boxes.nth(1).isChecked()),
  'по умолчанию отмечена одна находка на систему — общая, не проектный дубль',
);
check(
  (await boxes.nth(2).isDisabled()) && (await boxes.nth(3).isDisabled()),
  'неполную и уже подключённую отметить нельзя',
);
const applyButton = panel.getByRole('button', { name: /Перенести выбранные/ });
check((await applyButton.innerText()).includes('(1)'), 'кнопка называет число отмеченных');

await boxes.nth(1).check();
await page.waitForTimeout(300);
check(
  (await panel.getByText(/выбрано два сервера/).count()) > 0 && (await applyButton.isDisabled()),
  'два сервера на одну систему — сказано до запроса, перенос погашен',
);
await boxes.nth(1).uncheck();
await page.waitForTimeout(300);

checked = [];
await applyButton.click();
await page.waitForTimeout(1800);
check(
  JSON.stringify(applied) === JSON.stringify(['user:gl:gitlab']),
  `перенос назвал находку ключом: ${JSON.stringify(applied)}`,
);
check(checked.includes('gitlab'), `после переноса связь проверена: ${checked.join(', ')}`);
check(
  (await main.getByText('Найдено среди MCP-серверов').count()) === 0,
  'панель находок закрылась',
);
check(
  (await cardTitles()).includes('GitLab'),
  `перенесённая интеграция встала в список: ${(await cardTitles()).join(', ')}`,
);

// ── Карточка Jira: сохранение, проверка, забыть ─────────────────────────────
const jiraCard = cardOf('Jira');
const tokenField = jiraCard.getByLabel(/Токен/).first();
check((await tokenField.count()) > 0, 'у карточки есть поле токена');
check(
  (await jiraCard.getByLabel(/Ключ Confluence/).count()) === 0,
  'второго поля ключа у Jira нет — у Confluence своя карточка',
);
await tokenField.fill(SECRET);
await jiraCard
  .getByLabel(/Адрес сайта/)
  .first()
  .fill('https://qa.atlassian.net');
await jiraCard.getByRole('button', { name: /^Сохранить$/ }).click();
await page.waitForTimeout(1200);

check(saved?.id === 'jira', `сохранение адресовано интеграции: ${saved?.id}`);
check(saved?.token === SECRET, 'токен ушёл на сервер один раз, вместе с настройками');
check(
  saved?.settings?.baseUrl === 'https://qa.atlassian.net',
  `правка адреса уехала: ${saved?.settings?.baseUrl}`,
);
check(!('confluenceToken' in (saved ?? {})), 'отдельного ключа Confluence в запросе нет');
const afterSave = await page
  .locator('input')
  .evaluateAll((nodes) => nodes.map((node) => node.value ?? '').join(' | '));
check(!afterSave.includes(SECRET), 'после сохранения поле токена очищено');

checked = [];
await jiraCard.getByRole('button', { name: /^Проверить связь$/ }).click();
await page.waitForTimeout(1200);
check(checked.join(',') === 'jira', `«Проверить связь» ушла своим маршрутом: ${checked}`);
check((await jiraCard.getByText('связь есть').count()) > 0, 'итог проверки виден в карточке');
check((await jiraCard.getByText(/QA Робот/).count()) > 0, 'видно, кем панель представилась');
check(
  (await jiraCard.getByRole('button', { name: /MCP Atlassian/ }).count()) > 0,
  'у Jira есть кнопка MCP Atlassian',
);

// ── Telegram: события и пробное ─────────────────────────────────────────────
const telegramCard = cardOf('Telegram');
// События собраны в группы: отметка группы ставит все её события (`runDone` Telegram не пишет).
const eventBox = telegramCard.getByText(/Что-то сломалось/).first();
if ((await eventBox.count()) > 0) {
  await eventBox.click();
  await page.waitForTimeout(400);
  await telegramCard.getByRole('button', { name: /Сохранить/ }).click();
  await page.waitForTimeout(1000);
  const events = saved?.id === 'telegram' ? (saved?.settings?.events ?? []) : [];
  check(
    events.includes('runError') && events.includes('testFailed') && !events.includes('runDone'),
    `группа «Что-то сломалось» уехала своими событиями: ${JSON.stringify(events)}`,
  );
} else {
  check(false, 'у Telegram есть группы событий');
}

// Пробное сообщение — отдельным маршрутом: «дозвонились» и «дошло» не одно и то же.
const testButton = telegramCard.getByRole('button', { name: /Отправить пробное/ }).first();
if ((await testButton.count()) > 0) {
  await testButton.click();
  await page.waitForTimeout(900);
  check(telegramTested, 'пробное сообщение Telegram ушло своим маршрутом');
} else {
  check(false, 'есть кнопка пробного сообщения Telegram');
}

const forgetButton = jiraCard.getByRole('button', { name: /Забыть/ });
if ((await forgetButton.count()) > 0) {
  await forgetButton.click();
  await page.waitForTimeout(1000);
  check(forgotten === 'jira', `«Забыть» ушло на сервер: ${forgotten}`);
} else {
  check(false, 'есть кнопка «Забыть ключ» у интеграции с ключом');
}

// ── Включённая карточка без обязательного поля (находка M7 ревью Т9) ────────
// Test IT без адреса раньше сохранялся ВКЛЮЧЁННЫМ: правило «чего не хватает»
// гасило тумблер, но не кнопку сохранения — карточка горела зелёным, а первая
// же операция отвечала «не указан адрес Test IT».
setSettings({ ...settings, testit: { ...TMS, enabled: true, projectKey: 'PRJ-1' } });
statuses = statuses.map((card) =>
  card.id === 'testit' ? { ...card, enabled: true, state: 'ok' } : card,
);
saved = undefined;
await page.goto(`${BASE}/settings?tab=integrations`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(1200);

const testitCard = cardOf('Test IT');
check((await testitCard.count()) > 0, 'включённая Test IT в списке без «Добавить»');
if ((await testitCard.count()) > 0) {
  await testitCard
    .getByLabel(/Проект/)
    .first()
    .fill('PRJ-2');
  await page.waitForTimeout(300);
  const testitSave = testitCard.getByRole('button', { name: /Сохранить/ });
  check(
    await testitSave.isDisabled(),
    'правку включённой карточки нельзя сохранить, пока пуст обязательный адрес',
  );

  await testitCard.getByLabel(/Адрес/).first().fill('https://testit.acme.local');
  await page.waitForTimeout(300);
  check(await testitSave.isEnabled(), 'адрес заполнен — сохранение снова доступно');
  await testitSave.click();
  await page.waitForTimeout(1000);
  check(
    saved?.id === 'testit' && saved?.settings?.baseUrl === 'https://testit.acme.local',
    `настройка уехала с адресом: ${saved?.settings?.baseUrl}`,
  );
}

// ── Ничего не заведено — пустое состояние, а не десять пустых форм ───────────
setSettings({
  jira: SITE,
  confluence: SITE,
  gitlab: FORGE,
  github: FORGE,
  telegram: { enabled: false, chatId: '', events: [] },
  zephyr: TMS,
  xray: TMS,
  testit: TMS,
  ci: { enabled: false, kind: '', repo: '', workflow: '', artifact: '' },
  webhook: { enabled: false, url: '', events: [] },
});
const statusesBefore = statuses;
statuses = IDS.map(bare);
await page.goto(`${BASE}/settings?tab=integrations`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(1200);
check(
  (await cardTitles()).length === 0 &&
    (await main.getByText('Пока ни одной интеграции').count()) > 0,
  `пусто — сказано словами: ${(await cardTitles()).join(', ')}`,
);
statuses = statusesBefore;

// ── Привязка проекта в разделе тестов ───────────────────────────────────────
await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
await page.evaluate(
  (project) =>
    localStorage.setItem(
      'agentdeck:workspace',
      JSON.stringify({
        projectTabs: [{ id: project.path.toLowerCase(), path: project.path, name: project.name }],
        activeTabId: project.path.toLowerCase(),
        views: {},
      }),
    ),
  PROJECT,
);
// Второй сайт Jira для закрепления привязки (P207) — сценарий выше мог уже убрать свои строки.
settings.jira.extra = [
  {
    id: 'second-example-com',
    label: 'Второй',
    enabled: true,
    baseUrl: 'https://second.example.com',
    email: '',
    deployment: 'server',
  },
];
await page.goto(`${BASE}/tests`, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('nav');
await page.waitForTimeout(1800);

const attach = main.getByRole('button', { name: /Привязать/ }).first();
check((await attach.count()) > 0, 'в разделе тестов есть кнопка привязки');
if ((await attach.count()) > 0) {
  await attach.click();
  await page.waitForTimeout(800);
  const dialog = page.getByRole('dialog').first();
  check((await dialog.count()) > 0, 'окно привязки открылось');

  // «Подключение Jira» (P207): у Jira два подключения — выбор есть, у Confluence одно — нет.
  const jiraPin = dialog.locator('[data-link-pin="jiraConnection"] select');
  const pinOptions = await jiraPin
    .locator('option')
    .allInnerTexts()
    .catch(() => []);
  check(
    pinOptions.length === 3 &&
      /По ссылке/.test(pinOptions[0] ?? '') &&
      pinOptions.some((o) => /Второй/.test(o)),
    `в окне привязки — «Подключение Jira»: по ссылке + два сайта: ${pinOptions.join(' | ')} (подключения стенда: ${connectionsList()
      .map((c) => c.id)
      .join(',')})`,
  );
  check(
    (await dialog.locator('[data-link-pin="confluenceConnection"]').count()) === 0,
    'у Confluence одно подключение — выбора «Подключение» нет',
  );
  if ((await jiraPin.count()) > 0) await jiraPin.selectOption('second-example-com');
  if (process.env.SHOTS_DIR) {
    await dialog.screenshot({
      path: `${process.env.SHOTS_DIR}/link-pin-${process.env.SHOT_TAG ?? 'after'}.png`,
    });
  }

  const search = dialog.getByLabel(/Поиск задач/).first();
  if ((await search.count()) > 0) {
    await search.fill('оплата');
    await dialog.getByRole('button', { name: /Найти/ }).first().click();
    await page.waitForTimeout(1000);
    check((await dialog.getByText(/QA-42/).count()) > 0, 'поиск по Jira вернул задачу');
    check(
      /[?&]connection=second-example-com(&|$)/.test(jiraSearchUrls.at(-1) ?? ''),
      `поиск ушёл на закреплённое подключение: ${jiraSearchUrls.at(-1)}`,
    );
    await dialog.getByText(/QA-42/).first().click();
    await page.waitForTimeout(400);
    await dialog
      .getByRole('button', { name: /Сохранить/ })
      .first()
      .click();
    await page.waitForTimeout(1200);
    check(
      savedLink?.link?.jiraIssueKey === 'QA-42',
      `привязка ушла ключом: ${savedLink?.link?.jiraIssueKey}`,
    );
    check(
      savedLink?.link?.jiraIssueTitle?.includes('Оплата'),
      'вместе с ключом сохранён заголовок — строка читается без похода в Jira',
    );
    check(
      savedLink?.link?.jiraConnection === 'second-example-com',
      `закрепление подключения ушло с привязкой: ${savedLink?.link?.jiraConnection}`,
    );
    const issueHref = await main
      .getByRole('link', { name: /QA-42/ })
      .first()
      .getAttribute('href')
      .catch(() => '');
    check(
      (issueHref ?? '').startsWith('https://second.example.com/browse/QA-42'),
      `ссылка задачи собрана по сайту закреплённого подключения: ${issueHref}`,
    );
    check((await main.getByText(/QA-42/).count()) > 0, 'привязка видна в разделе после сохранения');
  } else {
    check(false, 'в окне привязки есть поиск по Jira');
  }
}

check(problems.length === 0, `ошибок в консоли нет: ${problems.slice(0, 3).join(' | ')}`);

await browser.close();
console.log(bad === 0 ? '\nИнтеграции в порядке.' : `\nПроблем: ${bad}`);
process.exit(bad === 0 ? 0 : 1);
