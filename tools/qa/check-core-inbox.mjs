/**
 * Входящие доски из трекера (этап 12, I7, D16, P167, P183) — живой фронт `pnpm dev`, ответы ядра
 * подменены `page.route` на границе сети прокладки: настройка (`GET|POST /api/core/config`), поиск
 * (`GET /api/core/inbox/search`), заведение (`POST /api/core/inbox`), записи доски
 * (`POST /api/core/board/entries`) и сама доска (`installCoreBoardStub`). Тела, ушедшие в ядро,
 * судятся схемами контрактов — подмена, разошедшаяся с ядром, падает здесь. Живой путь «ядро ↔
 * stub-tracker» идёт в закрывающем проходе волны: там эти же ручки отвечает настоящее ядро.
 *
 * Что видно:
 *   - над доской строка «Входящие из трекера»: источников нет → так и сказано; после записи — их счёт;
 *   - «Источники» (P207): полоса «Подключённые системы» (`GET /api/integrations/connections`, тоже
 *     подмена) — источник в одно нажатие с подключения, две Jira — два источника со своими
 *     подключениями, GitHub и выключенное — серым без кнопки, «Добавить все»; проекты, доски и метки
 *     — из каталога ВЫБРАННОГО подключения и только при открытом выборе; отказ каталога — причиной;
 *     удалённое подключение — красной строкой, сосед не подставлен;
 *     новый источник — «Сам в очередь» ВЫКЛЮЧЕН; запись уходит `POST /config` целым документом с
 *     отпечатком и разделом `inbox`; плохое имя и занятое имя — причина, кнопка «Сохранить» заперта;
 *     ядро ответило 409 (настройку правили) — его причина и «Перечитать», молча ничего не пишется;
 *   - «Найти в трекере»: запрос уходит только в `GET /inbox/search` (ни в одно другое тело — P167),
 *     пока ответа нет — «Ищу…», не «Ничего не нашлось»; выбор двух из трёх — ОДИН `POST /inbox` с
 *     двумя тикетами, ответ ядра «новых 2»; «неизвестно» источника — причиной, обрезка — подписью;
 *   - «Тесты» → прогон → красный кейс «На доску»: запись `tests` во «Входящие» с полями оценки
 *     (разбор провала, репозиторий проекта), у зелёного и заблокированного кнопки нет; отказ ядра —
 *     причиной.
 *
 * Запуск: `node tools/qa/check-core-inbox.mjs` при поднятом `pnpm dev` (`APP_URL` — другой фронт).
 * Фронт над деревом, в котором кто-то правит файлы, следит за ними и перезагружает страницу посреди
 * сценария — нажатия падают по таймауту в 8 с, красными встают источники, поиск, сценарий записи и
 * тесты: такой фронт поднимают с `VITE_NO_RELOAD=1` (без слежения и HMR).
 * `SHOTS=<dir>` — кадры в обеих темах (`SHOT_TAG`, по умолчанию AFTER). Код выхода: 0 — сходится,
 * 1 — провал.
 */
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { bypassOnboarding } from './bypass-onboarding.mjs';
import { BOARD_IDS, installCoreBoardStub } from './check-core-board.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const contract = (file) => import(pathToFileURL(join(ROOT, 'packages/contracts/src', file)).href);
const { setConfigBodySchema } = await contract('core/config.ts');
const { inboxCreateBodySchema, inboxItemSchema } = await contract('core/inbox.ts');
const { boardEntriesBodySchema, boardMoveBodySchema } = await contract('core/panel-api.ts');

const BASE = process.env.APP_URL ?? 'http://localhost:8888';
const SHOTS = process.env.SHOTS || '';
const TAG = process.env.SHOT_TAG || 'AFTER';

/** Свой запрос человека: его текст не должен появиться ни в одном теле, кроме поиска. */
export const INBOX_JQL = 'project = PROJ AND labels = qa-inbox ORDER BY created DESC';
const sha = (text) => createHash('sha256').update(text).digest('hex');

function item(n, patch = {}) {
  return inboxItemSchema.parse({
    sourceId: 'jira',
    system: 'jira',
    key: `PROJ-${n}`,
    kind: 'issue',
    title: `Тикет ${n}: проверить вход`,
    url: `https://tracker.example.com/browse/PROJ-${n}`,
    labels: ['qa-inbox'],
    type: n === 2 ? 'Bug' : 'Story',
    digest: sha(`PROJ-${n}`),
    related: { links: [], paths: [] },
    ...patch,
  });
}

/** Набор поиска: три тикета одного источника. */
export const INBOX_ITEMS = [item(1), item(2), item(3)];

/**
 * Раздел доски, который «записали мимо окна» перед 409: полный по схеме ядра — иначе вторая запись
 * окна (весь документ) не прошла бы `setConfigBodySchema` из-за чужого раздела, а не своего.
 */
const STALE_BOARD = {
  inWork: 4,
  perDay: null,
  paused: false,
  stopOnQuestion: true,
  defaultStop: 'mr',
};

const view = (doc) => ({ doc, digest: sha(JSON.stringify(doc)), drift: null, issues: [] });

/** Подключение системы глазами экрана (`GET /api/integrations/connections`): токена нет никогда. */
const connection = (kind, id, patch = {}) => ({
  kind,
  id,
  label: '',
  host: `${id}.acme.test`,
  primary: id === kind,
  enabled: true,
  hasToken: true,
  maskedToken: '',
  state: 'ok',
  ...patch,
});

/**
 * Подключения панели (P207): две Jira (основная и «Эксплуатация»), выключенная третья, GitLab,
 * GitHub (входящих нет) и Confluence (в полосу окна не попадает вовсе). Хосты — в зарезервированной
 * зоне `.test`: полоса попадает в кадры справки, а проверка кадров считает `*.com` чужим доменом.
 */
export const INBOX_CONNECTIONS = [
  connection('jira', 'jira', { host: 'tracker.acme.test' }),
  connection('jira', 'ops', { label: 'Эксплуатация', host: 'ops.acme.test' }),
  connection('jira', 'old', { enabled: false, host: 'old.acme.test' }),
  connection('gitlab', 'gitlab', { host: 'gitlab.acme.test' }),
  connection('github', 'github', { host: 'github.acme.test' }),
  connection('confluence', 'confluence', { host: 'wiki.acme.test' }),
];

/** Каталоги подключений: вид:каталог → пункты (одинаковы у всех подключений вида). */
const CATALOGS = {
  'jira:projects': [
    { id: 'PROJ', name: 'Продукт' },
    { id: 'OPS', name: 'Эксплуатация' },
  ],
  'jira:boards': [{ id: '12', name: 'Доска команды' }],
  'jira:labels': [
    { id: 'qa-inbox', name: 'qa-inbox' },
    { id: 'backend', name: 'backend' },
  ],
  'gitlab:projects': [{ id: 'group/app', name: 'App' }],
  'gitlab:labels': [{ id: 'bug', name: 'bug' }],
};

/**
 * Подключения и их каталоги на границе сети панели. Каждый запрос каталога записывается
 * (`state.catalogs`: вид, подключение, каталог, поиск) — по ним судится, что список тянется только
 * при открытом выборе и с того подключения, которое выбрано у источника.
 */
async function installConnectionsStub(page, state) {
  state.catalogs = [];
  state.connections = INBOX_CONNECTIONS;
  await page.route(
    /\/api\/integrations\/(connections|(jira|gitlab)\/[^/]+\/catalog\/\w+)(\?|$)/,
    (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith('/connections')) return route.fulfill({ json: state.connections });
      const parts = url.pathname.split('/');
      const [kind, conn, catalog] = [parts[3], decodeURIComponent(parts[4] ?? ''), parts[6]];
      state.catalogs.push({ kind, conn, catalog, q: url.searchParams.get('q') ?? '' });
      if (kind === 'jira' && catalog === 'boards' && conn === 'ops') {
        return route.fulfill({
          json: { items: [], truncated: false, problem: { code: 'forbidden' } },
        });
      }
      return route.fulfill({
        json: { items: CATALOGS[`${kind}:${catalog}`] ?? [], truncated: false },
      });
    },
  );
}

/**
 * Подменить ядру входящие поверх подмены доски. `state.doc` — действующая настройка (запись её
 * меняет), `state.mode` — вариации: `staleOnce` (первая запись 409), `searchDelayMs`,
 * `searchProblem`, `searchTruncated`, `entriesRefuse`. Возвращает состояние с телами, ушедшими в ядро.
 */
export async function installCoreInboxStub(page, initialDoc = { v: 1 }) {
  const board = await installCoreBoardStub(page);
  const state = {
    board,
    doc: initialDoc,
    mode: {},
    configs: [],
    searches: [],
    creates: [],
    entries: [],
  };
  await page.route(/\/api\/core\/(config|inbox|board\/entries|nonce)(\/|\?|$)/, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace(/^\/api\/core/, '');
    const method = request.method();
    if (path === '/nonce') {
      return route.fulfill({ json: { nonce: 'qa-inbox-nonce', expiresAt: Date.now() + 60_000 } });
    }
    if (path === '/config' && method === 'GET') {
      // Ядро под нагрузкой не ответило N раз подряд — дальше отвечает как обычно.
      if (state.mode.configFailGets > 0) {
        state.mode.configFailGets -= 1;
        return route.fulfill({ status: 503, json: { error: 'Ядро задач не отвечает' } });
      }
      return route.fulfill({ json: view(state.doc) });
    }
    if (path === '/config' && method === 'POST') {
      const body = request.postDataJSON();
      state.configs.push(body);
      if (state.mode.staleOnce) {
        state.mode.staleOnce = false;
        state.doc = { ...state.doc, board: STALE_BOARD };
        return route.fulfill({
          status: 409,
          json: {
            error: 'Настройку уже изменили: перечитайте и повторите',
            code: 'stale-digest',
            digest: view(state.doc).digest,
          },
        });
      }
      if (
        !setConfigBodySchema.safeParse(body).success ||
        body.baseDigest !== view(state.doc).digest
      ) {
        return route.fulfill({ status: 422, json: { error: 'Настройка не принята', code: 'bad' } });
      }
      state.doc = body.doc;
      return route.fulfill({ json: { view: view(state.doc), replayed: false, warnings: [] } });
    }
    if (path === '/inbox/search' && method === 'GET') {
      state.searches.push(Object.fromEntries(url.searchParams));
      if (state.mode.searchDelayMs)
        await new Promise((r) => setTimeout(r, state.mode.searchDelayMs));
      if (state.mode.searchRefuse) {
        return route.fulfill({
          status: 404,
          json: {
            error: 'Источник входящих не найден',
            code: 'unknown-source',
            reason: state.mode.searchRefuse,
          },
        });
      }
      if (state.mode.searchProblem) {
        return route.fulfill({
          json: { items: [], truncated: false, problem: state.mode.searchProblem },
        });
      }
      return route.fulfill({
        json: { items: INBOX_ITEMS, truncated: Boolean(state.mode.searchTruncated) },
      });
    }
    if (path === '/inbox' && method === 'POST') {
      const body = request.postDataJSON();
      state.creates.push(body);
      if (!inboxCreateBodySchema.safeParse(body).success) {
        return route.fulfill({ status: 400, json: { error: 'bad body', code: 'bad-body' } });
      }
      const n = body.create.source === 'search' ? body.create.items.length : 1;
      const created = Array.from(
        { length: n },
        (_, i) => `01900000-0000-7000-8000-0000000e${String(i).padStart(4, '0')}`,
      );
      return route.fulfill({ json: { created, existing: [], replayed: false } });
    }
    if (path === '/board/entries' && method === 'POST') {
      const body = request.postDataJSON();
      state.entries.push(body);
      if (state.mode.entriesRefuse) {
        return route.fulfill({
          status: 501,
          json: { error: state.mode.entriesRefuse, code: 'board-unwired' },
        });
      }
      if (!boardEntriesBodySchema.safeParse(body).success) {
        return route.fulfill({ status: 400, json: { error: 'bad body', code: 'bad-body' } });
      }
      return route.fulfill({
        json: { created: ['01900000-0000-7000-8000-0000000f0001'], replayed: false },
      });
    }
    return route.fallback();
  });
  await installConnectionsStub(page, state);
  return state;
}

// --- «Тесты»: прогон с красным, зелёным и заблокированным кейсом (подмена ответов сервера).
export const TESTS_PROJECT = { name: 'QA проект', path: 'C:/qa-project' };
const RUN = {
  id: 'run-inbox-1',
  mode: 'run',
  actor: 'agent',
  status: 'done',
  environmentId: 'local',
  startedAt: '2026-11-08T10:00:00.000Z',
  finishedAt: '2026-11-08T10:20:00.000Z',
  results: [
    {
      pointId: 'gui|gui-001|local',
      groupId: 'gui',
      caseId: 'gui-001',
      status: 'failed',
      note: 'кнопка осталась активной',
      failure: { step: 2, expected: 'кнопка выключена', actual: 'кнопка активна' },
    },
    { pointId: 'gui|gui-002|local', groupId: 'gui', caseId: 'gui-002', status: 'passed' },
    { pointId: 'gui|gui-003|local', groupId: 'gui', caseId: 'gui-003', status: 'blocked' },
  ],
  summary: { total: 3, passed: 1, failed: 1, skipped: 0, blocked: 1 },
};
const TESTS_VIEW = {
  projectPath: TESTS_PROJECT.path,
  dir: '.agent/tests',
  hasConvention: true,
  sharedSteps: [],
  environments: [],
  schema: { attributes: [], statuses: [] },
  views: [],
  plans: [],
  branch: 'main',
  groups: [
    {
      id: 'gui',
      title: 'GUI',
      file: '.agent/tests/gui.tests.json',
      cases: ['Вход существующим пользователем', 'Выход', 'Настройки'].map((title, i) => ({
        id: `gui-00${i + 1}`,
        type: 'case',
        title,
        steps: [],
        status: ['failed', 'passed', 'blocked'][i],
        source: 'agent',
      })),
    },
  ],
};

/** Ответы сервера разделу «Тесты»: проект, прогон и пустые соседние карточки. */
export async function installTestsRunStub(page) {
  const empty = {
    'project-git': { isRepo: false, detached: false, unborn: false, branches: [], changes: [] },
    'project-tests/coverage': { items: [], orphans: [], source: 'links', jql: '' },
    'project-tests/lint': { checked: 3, findings: [], byRule: [], duplicates: [] },
    'project-tests/release': { releases: [] },
    'project-tests/risk': { items: [], checkedAt: '2026-11-08T10:00:00.000Z' },
    'project-tests/plans': { plans: [] },
    'project-tests/manual': {},
    'project-tests/impact': { files: [], cases: [] },
    'project-tests/flaky': { window: 10, minFlips: 2, cases: [] },
    'project-tests/pyramid': {
      frameworks: [],
      split: false,
      truncated: false,
      checkedAt: '2026-11-08T10:00:00.000Z',
    },
    'project-tests/quarantine': {
      lift: [],
      quarantine: [],
      stale: [],
      thresholds: { greenStreak: 5, stability: 70, minRuns: 4 },
      checkedAt: '2026-11-08T10:00:00.000Z',
    },
    'project-tests/case-history': {
      groupId: '',
      caseId: '',
      entries: [],
      flaky: { isFlaky: false, flips: 0, runs: 0 },
    },
  };
  for (const [path, json] of Object.entries(empty)) {
    await page.route(`**/api/${path}*`, (route) => route.fulfill({ json }));
  }
  await page.route('**/api/chats/projects*', (route) =>
    route.fulfill({
      json: [
        {
          path: TESTS_PROJECT.path,
          name: TESTS_PROJECT.name,
          exists: true,
          lastActivity: '2026-11-08T10:00:00.000Z',
          chats: [],
        },
      ],
    }),
  );
  // Порядок важен: Playwright отдаёт запрос ПОСЛЕДНЕМУ подходящему обработчику, а `**/run*`
  // подходит и к `/runs`, и к `/run/diff`.
  await page.route('**/api/project-tests/run*', (route) => route.fulfill({ json: { run: RUN } }));
  await page.route('**/api/project-tests/runs*', (route) =>
    route.fulfill({ json: { runs: [RUN] } }),
  );
  await page.route('**/api/project-tests/run/diff*', (route) =>
    route.fulfill({ status: 404, json: { message: 'Сравнивать не с чем: это первый прогон.' } }),
  );
  await page.route('**/api/project-tests/report*', (route) =>
    route.fulfill({
      json: {
        runs: [RUN],
        areas: [],
        automation: { manual: 3, toAutomate: 0, automated: 0 },
        flaky: [],
        failures: [],
        releases: [],
        totals: { runs: 1, tokens: 0, costUsd: 0, durationMs: 0, muted: 0 },
      },
    }),
  );
  await page.route('**/api/project-tests?*', (route) => route.fulfill({ json: TESTS_VIEW }));
}

let bad = 0;
const rows = [];
const check = (text, ok, detail = '') => {
  if (!ok) bad += 1;
  rows.push({ check: text, verdict: ok ? 'ok' : 'FAIL', detail: ok ? '' : String(detail) });
  console.log(`  ${ok ? '✓' : '✗'} ${text}${!ok && detail ? `\n      ${detail}` : ''}`);
  return ok;
};

async function shoot(page, name) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  for (const theme of ['light', 'dark']) {
    await page.evaluate((t) => {
      document.documentElement.dataset.theme = t;
      document.documentElement.style.colorScheme = t;
    }, theme);
    await page.waitForTimeout(200);
    await page.screenshot({ path: join(SHOTS, `${name}-${theme}_${TAG}.png`) });
  }
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'light';
  });
}

async function newPage(browser) {
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  // Нет элемента — провал за 8 с, а не 30 с ожидания на каждом шаге упавшего сценария.
  page.setDefaultTimeout(8_000);
  page.errors = [];
  page.sent = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  page.on('request', (r) => {
    if (r.url().includes('/api/')) page.sent.push({ url: r.url(), body: r.postData() ?? '' });
  });
  await bypassOnboarding(page);
  return page;
}

const has = async (locator, timeout = 5_000) =>
  locator
    .first()
    .waitFor({ timeout })
    .then(() => true)
    .catch(() => false);

async function sourcesScenario(page, state) {
  const bar = page.locator('[data-board-inbox]');
  check('над доской строка «Входящие из трекера»', await has(bar, 20_000));
  check(
    'источников нет — так и сказано, счёт 0',
    (await bar.getAttribute('data-board-inbox-sources').catch(() => null)) === '0' &&
      (await has(bar.getByText('Источников нет', { exact: false }))),
  );
  await shoot(page, 'inbox-bar-empty');

  await page.locator('[data-board-inbox-open="sources"]').click();
  const dialog = page.locator('[data-inbox-sources]');
  check('«Источники» открывает окно источников', await has(dialog));
  const strip = dialog.locator('[data-inbox-connections]');
  const chip = (key) => strip.locator(`[data-inbox-connection-chip="${key}"]`);
  check(
    'полоса «Подключённые системы»: две Jira, выключенная, GitLab и GitHub; Confluence в ней нет',
    (await has(chip('jira:ops'), 10_000)) &&
      (await strip.locator('[data-inbox-connection-chip]').count()) === 5 &&
      (await chip('confluence:confluence').count()) === 0,
    (await strip.textContent().catch(() => ''))?.slice(0, 300),
  );
  check(
    'GitHub — серым «входящие не поддерживаются», без кнопки добавления',
    (await chip('github:github').getAttribute('data-grey')) === 'true' &&
      (await has(chip('github:github').getByText('входящие не поддерживаются'))) &&
      (await chip('github:github').locator('[data-inbox-add]').count()) === 0,
  );
  check(
    'выключенное подключение — серым «выключено или без ключа», ссылка в Настройки, добавить нельзя',
    (await chip('jira:old').getAttribute('data-grey')) === 'true' &&
      (await has(chip('jira:old').getByText('выключено или без ключа'))) &&
      (await chip('jira:old').locator('[data-inbox-open-settings]').count()) === 1 &&
      (await chip('jira:old').locator('[data-inbox-add]').count()) === 0,
  );
  check(
    'источников нет, а пригодные подключения есть — «Добавить все»',
    await has(dialog.locator('[data-inbox-add-all]')),
  );
  // Кнопка и ссылка не налезают на имя и хост подключения: в колонке 260px справа от длинного
  // имени сайта они ложились поверх текста (кадр 10.11).
  const overlaps = await strip.evaluate((root) => {
    const hit = (a, b) =>
      a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
    const out = [];
    for (const item of root.querySelectorAll('[data-inbox-connection-chip]')) {
      const action = item.querySelector('[data-inbox-add], [data-inbox-open-settings]');
      if (!action) continue;
      const box = action.getBoundingClientRect();
      // Меряется сам текст (Range), а не коробка span: длинное имя сайта вылезает из узкой колонки,
      // и коробка до кнопки не доходит, а буквы лежат под ней.
      for (const span of item.querySelectorAll('span')) {
        if (action.contains(span) || span.contains(action)) continue;
        const range = document.createRange();
        range.selectNodeContents(span);
        for (const rect of range.getClientRects()) {
          if (hit(box, rect)) out.push(item.getAttribute('data-inbox-connection-chip'));
        }
      }
    }
    return [...new Set(out)];
  });
  check(
    'действие подключения не лежит поверх его имени и хоста',
    overlaps.length === 0,
    overlaps.join(', '),
  );

  await dialog.locator('[data-inbox-add="jira:jira"]').click();
  // Карточка ищется по месту: `data-inbox-source` — текущее имя, и оно меняется вместе с полем.
  const jira = dialog.locator('[data-inbox-source-index="0"]');
  check(
    'одно нажатие на основной Jira — карточка «jira», подключение «основное»',
    (await has(dialog.locator('[data-inbox-source="jira"][data-inbox-source-index="0"]'))) &&
      (await jira.locator('[data-inbox-connection="jira"]').count()) === 1,
  );
  const autoQueue = jira.getByRole('switch', { name: /Сам в очередь/ });
  check(
    'у нового источника «Сам в очередь» выключено (D28), «назначенные на меня» включено',
    (await autoQueue.getAttribute('aria-checked').catch(() => null)) === 'false' &&
      (await jira
        .getByRole('switch', { name: /Только назначенные на меня/ })
        .getAttribute('aria-checked')) === 'true',
  );
  check(
    'на чипе основной Jira — «источников: 1»; «Добавить все» ушла',
    (await has(chip('jira:jira').getByText('источников: 1'))) &&
      (await dialog.locator('[data-inbox-add-all]').count()) === 0,
  );
  check(
    'каталог не тянется, пока выбор закрыт',
    state.catalogs.length === 0,
    JSON.stringify(state.catalogs),
  );
  // Метки — из каталога подключения: список приходит только при открытом выборе.
  await jira.locator('[data-multi-pick="labels"] [data-multi-pick-open]').click();
  const list = page.locator('[role="listbox"]');
  await list.locator('[data-multi-pick-option="qa-inbox"]').click();
  await list.locator('[data-multi-pick-option="backend"]').click();
  check(
    'метки выбраны из каталога основной Jira: запрос `jira/jira/catalog/labels`',
    state.catalogs.some((c) => c.kind === 'jira' && c.conn === 'jira' && c.catalog === 'labels') &&
      (await jira.locator('[data-multi-pick-chip="qa-inbox"]').count()) === 1 &&
      (await jira.locator('[data-multi-pick-chip="backend"]').count()) === 1,
    JSON.stringify(state.catalogs),
  );
  // Граница: своя метка в 200 знаков предлагается, в 201 — нет (предел схемы ядра).
  const search = page.locator('[data-multi-pick-search]');
  await search.fill('x'.repeat(201));
  const over = await page.locator('[data-multi-pick-option="free"]').count();
  await search.fill('x'.repeat(200));
  const atLimit = await page.locator('[data-multi-pick-option="free"]').count();
  check(
    'своя метка: 200 знаков — «Добавить», 201 — не предлагается',
    over === 0 && atLimit === 1,
    `201=${over} 200=${atLimit}`,
  );
  await search.press('Escape');
  check(
    'Escape закрывает выбор, окно источников остаётся',
    (await list.count()) === 0 && (await has(dialog, 1_000)),
  );
  await jira.getByLabel('Репозитории').fill('group/app = C:/work/app');

  // Отрицательный: плохое имя и занятое имя — причина видна, «Сохранить» заперта.
  const idField = jira.getByLabel('Имя источника');
  await idField.fill('Jira Main');
  // «Сохранить» — в подвале окна, вне тела с `data-inbox-sources`.
  const save = page.locator('[data-inbox-save]');
  check(
    'имя «Jira Main» — причина «только латиница…», «Сохранить» заперта',
    (await has(dialog.locator('[data-inbox-problems]').getByText('Jira Main', { exact: false }))) &&
      (await save.isDisabled()),
  );
  await jira.getByLabel('Имя источника').fill('jira');
  // Значение сверх предела схемы ядра — словами окна (поле и предел), без английской прозы zod.
  const bugField = jira.getByLabel('Метки дефекта', { exact: true });
  await bugField.fill(`bug, ${'x'.repeat(201)}`);
  const problems = dialog.locator('[data-inbox-problems]');
  check(
    'метка дефекта длиннее 200 — «метки дефекта — есть значение длиннее 200 знаков», без «Too big», «Сохранить» заперта',
    (await has(
      problems.getByText('метки дефекта — есть значение длиннее 200 знаков', { exact: false }),
    )) &&
      (await problems.getByText('Too big', { exact: false }).count()) === 0 &&
      (await save.isDisabled()),
    (await problems.textContent().catch(() => ''))?.slice(0, 200),
  );
  await bugField.fill('');

  // Вторая Jira — своё подключение; её каталог спрашивается у неё, не у основной.
  await dialog.locator('[data-inbox-add="jira:ops"]').click();
  const ops = dialog.locator('[data-inbox-source-index="1"]');
  check(
    'вторая Jira «Эксплуатация» — карточка «ops» со своим подключением',
    (await has(dialog.locator('[data-inbox-source="ops"][data-inbox-source-index="1"]'))) &&
      (await ops.locator('[data-inbox-connection="ops"]').count()) === 1,
  );
  await ops.locator('[data-multi-pick="projects"] [data-multi-pick-open]').click();
  await list.locator('[data-multi-pick-option="OPS"]').click();
  await search.press('Escape');
  check(
    'проект OPS выбран из каталога «ops»: запрос `jira/ops/catalog/projects`',
    state.catalogs.some((c) => c.conn === 'ops' && c.catalog === 'projects') &&
      (await ops.locator('[data-multi-pick-chip="OPS"]').count()) === 1,
    JSON.stringify(state.catalogs),
  );
  await ops.locator('[data-multi-pick="boards"] [data-multi-pick-open]').click();
  check(
    'каталог досок отказал (нет прав) — причина словами и «Повторить», не пустой список',
    (await has(page.locator('[data-multi-pick-problem]').getByText('не хватает прав'))) &&
      (await page.locator('[data-multi-pick-empty]').count()) === 0 &&
      (await has(
        page.locator('[data-multi-pick-problem]').getByRole('button', { name: 'Повторить' }),
      )),
  );
  await search.press('Escape');
  await ops.getByLabel('Имя источника').fill('jira');
  check(
    'занятое имя «jira» — причина «уже занято», «Сохранить» заперта',
    (await has(
      dialog.locator('[data-inbox-problems]').getByText('уже занято', { exact: false }),
    )) && (await save.isDisabled()),
  );
  await ops.getByLabel('Имя источника').fill('ops');

  await dialog.locator('[data-inbox-add="gitlab:gitlab"]').click();
  const gitlab = dialog.locator('[data-inbox-source-index="2"]');
  check(
    'GitLab добавлен третьим источником, «MR, где я ревьюер» уже включено',
    (await has(dialog.locator('[data-inbox-source="gitlab"][data-inbox-source-index="2"]'))) &&
      (await gitlab
        .getByRole('switch', { name: /MR, где я ревьюер/ })
        .getAttribute('aria-checked')) === 'true',
  );
  await gitlab.locator('[data-multi-pick="projects"] [data-multi-pick-open]').click();
  await list.locator('[data-multi-pick-option="group/app"]').click();
  await search.press('Escape');
  const folder = gitlab.locator('[data-inbox-folder="group/app"]');
  check('выбранный проект GitLab — строка «Локальная папка: group/app»', await has(folder));
  await folder.getByLabel('Локальная папка: group/app').selectOption({ label: 'Другая папка…' });
  await folder.getByLabel('Путь папки: group/app').fill('C:/work/app');
  // Кадр — с полосы подключений и первой карточки: так он встаёт парой к кадру «до».
  await strip.scrollIntoViewIfNeeded();
  await strip.evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await shoot(page, 'inbox-sources');

  // Вариация: ядро ответило 409 — причина ядра и «Перечитать», без тихой записи.
  state.mode.staleOnce = true;
  await save.click();
  check(
    '409 ядра — его причина в окне, окно не закрылось',
    await has(
      dialog.locator('[data-inbox-error]').getByText('Настройку уже изменили', { exact: false }),
    ),
  );
  check(
    'после 409 предложено «Перечитать настройку»',
    await has(dialog.locator('[data-inbox-reload]')),
  );
  const firstWrite = state.configs.at(-1);
  check(
    'первая запись ушла телом set-config (схема контрактов, отпечаток, раздел inbox)',
    firstWrite &&
      setConfigBodySchema.safeParse(firstWrite).success &&
      Boolean(firstWrite.doc.inbox),
    JSON.stringify(firstWrite)?.slice(0, 300),
  );
  const [s0, s1, s2] = firstWrite?.doc?.inbox?.sources ?? [];
  check(
    'основная Jira: без поля connection, метки из каталога, назначенные на меня, репозиторий',
    s0?.id === 'jira' &&
      !('connection' in s0) &&
      s0.autoQueue === false &&
      JSON.stringify(s0.jira) ===
        JSON.stringify({ labels: ['qa-inbox', 'backend'], assignedToMe: true }) &&
      s0.repos['group/app'] === 'C:/work/app',
    JSON.stringify(s0),
  );
  check(
    'вторая Jira: connection «ops», проекты [OPS], autoQueue false',
    s1?.id === 'ops' &&
      s1.connection === 'ops' &&
      s1.autoQueue === false &&
      JSON.stringify(s1.jira?.projects) === JSON.stringify(['OPS']),
    JSON.stringify(s1),
  );
  check(
    'GitLab: проект group/app, его папка в repos, MR на ревью',
    s2?.id === 'gitlab' &&
      !('connection' in s2) &&
      JSON.stringify(s2.gitlab?.projects) === JSON.stringify(['group/app']) &&
      s2.gitlab?.reviewerMrs === true &&
      JSON.stringify(s2.repos) === JSON.stringify({ 'group/app': 'C:/work/app' }),
    JSON.stringify(s2),
  );
  await dialog.locator('[data-inbox-reload]').click();
  // Перечитано: черновик собран заново из новой настройки — источников в ней нет; «Добавить все».
  await dialog.locator('[data-inbox-add-all]').click();
  check(
    '«Добавить все» — по источнику на пригодное подключение: jira, ops, gitlab (без GitHub и выключенного)',
    (await dialog
      .locator('[data-inbox-source]')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-inbox-source')).join(','))) ===
      'jira,ops,gitlab',
  );
  const before = state.configs.length;
  await save.click();
  await has(page.locator('[data-inbox-sources]'), 500);
  await page.waitForTimeout(800);
  const written = state.configs[before];
  const sources = written?.doc?.inbox?.sources ?? [];
  check(
    'запись после «Перечитать» — от нового отпечатка, прочие разделы сохранены (доска, записанная мимо окна)',
    written?.baseDigest === sha(JSON.stringify({ v: 1, board: STALE_BOARD })) &&
      JSON.stringify(written?.doc?.board) === JSON.stringify(STALE_BOARD),
    JSON.stringify(written)?.slice(0, 300),
  );
  check(
    'раздел inbox: три источника, все «назначенные на меня», autoQueue false, у ops — connection',
    sources.map((s) => `${s.id}:${s.connection ?? '-'}:${s.autoQueue}`).join(',') ===
      'jira:-:false,ops:ops:false,gitlab:-:false' &&
      sources[0]?.jira?.assignedToMe === true &&
      sources[2]?.gitlab?.issues?.assignedToMe === true,
    JSON.stringify(sources).slice(0, 400),
  );
  check(
    'принятая запись закрывает окно, строка над доской — «3 источника»',
    (await page.locator('[data-inbox-sources]').count()) === 0 &&
      (await page.locator('[data-board-inbox]').getAttribute('data-board-inbox-sources')) === '3',
    (await page
      .locator('[data-inbox-error], [data-inbox-problems]')
      .allTextContents()
      .then((texts) => texts.join(' | '))) +
      ` · sources=${await page.locator('[data-board-inbox]').getAttribute('data-board-inbox-sources')}`,
  );

  // Отрицательный: подключение «ops» удалили в Настройках — источник назван красным, сосед не
  // подставлен; окно закрывается «Отменой» без записи.
  state.connections = INBOX_CONNECTIONS.filter((c) => c.id !== 'ops');
  await page.locator('[data-board-inbox-open="sources"]').click();
  const gone = dialog.locator('[data-inbox-source="ops"]');
  check(
    'удалённое подключение — красная строка «больше нет» и «ops — удалено» в выборе',
    (await has(gone.locator('[data-inbox-connection-missing]'), 10_000)) &&
      (await gone.locator('[data-inbox-connection="ops"] option:checked').textContent()) ===
        'ops — удалено',
    await gone.textContent().catch(() => ''),
  );
  const writes = state.configs.length;
  await page.getByRole('button', { name: 'Отмена' }).click();
  check(
    '«Отмена» закрывает окно без записи',
    (await page.locator('[data-inbox-sources]').count()) === 0 && state.configs.length === writes,
  );
  state.connections = INBOX_CONNECTIONS;
}

async function searchScenario(page, state) {
  await page.locator('[data-board-inbox-open="search"]').click();
  const dialog = page.locator('[data-inbox-search]');
  check('«Найти в трекере» открывает поиск', await has(dialog));
  await dialog.getByLabel('Запрос').fill(INBOX_JQL);

  // Вариация времени: ответ задержан — «Ищу…», не «Ничего не нашлось».
  state.mode.searchDelayMs = 1500;
  await dialog.locator('[data-inbox-search-run]').click();
  await page.waitForTimeout(400);
  check(
    'пока ответа нет — «Ищу…», ни пустого списка, ни «Ничего не нашлось»',
    (await dialog.locator('[data-inbox-search-pending]').count()) === 1 &&
      (await dialog.getByText('Ничего не нашлось').count()) === 0,
  );
  state.mode.searchDelayMs = 0;
  check('ответ — три тикета списком', await has(dialog.locator('[data-inbox-item="PROJ-3"]')));
  const search = state.searches.at(-1);
  check(
    'поиск ушёл `GET /inbox/search` с источником и запросом человека',
    search?.sourceId === 'jira' && search?.q === INBOX_JQL,
    JSON.stringify(search),
  );
  await dialog.locator('[data-inbox-item="PROJ-1"] input[type="checkbox"]').check();
  await dialog.locator('[data-inbox-item="PROJ-2"] input[type="checkbox"]').check();
  const create = dialog.locator('[data-inbox-create]');
  check(
    'кнопка называет выбранные — «Во входящие (2)»',
    /\(2\)/.test((await create.textContent()) ?? ''),
  );
  await shoot(page, 'inbox-search');
  await create.click();
  check(
    'ответ ядра — «новых 2»',
    await has(dialog.locator('[data-inbox-outcome]').getByText('новых 2', { exact: false })),
  );
  const body = state.creates.at(-1);
  check(
    'один `POST /inbox`: два тикета источника jira, тело по схеме, доказательство страницы',
    state.creates.length === 1 &&
      inboxCreateBodySchema.safeParse(body).success &&
      body.create.source === 'search' &&
      body.create.sourceId === 'jira' &&
      body.create.items.map((i) => i.key).join(',') === 'PROJ-1,PROJ-2',
    JSON.stringify(body)?.slice(0, 300),
  );
  const leaks = page.sent.filter(
    (r) =>
      !r.url.includes('/inbox/search') &&
      (r.body.includes('qa-inbox ORDER') || decodeURIComponent(r.url).includes('qa-inbox ORDER')),
  );
  check(
    'запрос человека — только в поиске: ни одно другое тело и адрес его не несут (P167)',
    leaks.length === 0,
    leaks.map((l) => l.url).join(', '),
  );
  await shoot(page, 'inbox-search-done');

  // «Неизвестно» источника и обрезка — словами, не пустым списком.
  // Проза ядра английская (контракт) — панель называет причину по-русски, прозу кладёт в подсказку.
  const problem = dialog.locator('[data-inbox-problem]');
  const problemRows = [
    ['source jira: jira search: server-error (http 503)', 'трекер не отвечает'],
    ['source jira: jira search: unauthorized (http 401)', 'нет доступа'],
    ['source jira: something the panel never saw', 'Источник не ответил'],
  ];
  for (const [raw, line] of problemRows) {
    state.mode.searchProblem = raw;
    await dialog.locator('[data-inbox-search-run]').click();
    check(
      `источник не ответил («${line}») — причина по-русски, проза ядра только в подсказке, без «Ничего не нашлось»`,
      (await has(problem.getByText(line, { exact: false }))) &&
        (await problem.getByText('jira search', { exact: false }).count()) === 0 &&
        (await problem.getByText('panel never saw', { exact: false }).count()) === 0 &&
        (await problem.getAttribute('title')) === raw &&
        (await dialog.getByText('Ничего не нашлось').count()) === 0,
      (await problem.textContent().catch(() => ''))?.slice(0, 200),
    );
  }
  state.mode.searchProblem = '';
  // Отказ ядра (404, источника нет в настройке) — по-русски, проза ядра в подсказке, без списка.
  state.mode.searchRefuse = 'no inbox source jira in the config';
  await dialog.locator('[data-inbox-search-run]').click();
  const refused = dialog.locator('[data-inbox-search-error]');
  check(
    'отказ ядра поиску — «источника нет в настройке ядра», без английской прозы и без списка',
    (await has(refused.getByText('нет в настройке ядра', { exact: false }))) &&
      (await refused.getByText('in the config', { exact: false }).count()) === 0 &&
      (await refused.getAttribute('title')) === 'no inbox source jira in the config' &&
      (await dialog.locator('[data-inbox-item]').count()) === 0,
    (await refused.textContent().catch(() => ''))?.slice(0, 200),
  );
  state.mode.searchRefuse = '';
  state.mode.searchTruncated = true;
  await dialog.locator('[data-inbox-search-run]').click();
  check(
    'обрезанный ответ — подпись «показаны не все»',
    await has(dialog.locator('[data-inbox-truncated]')),
  );
  state.mode.searchTruncated = false;
  await page.keyboard.press('Escape');
}

async function testsScenario(browser) {
  const page = await newPage(browser);
  const state = await installCoreInboxStub(page);
  await installTestsRunStub(page);
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
  await page.evaluate((project) => {
    localStorage.setItem(
      'agentdeck:workspace',
      JSON.stringify({
        projectTabs: [{ id: project.path.toLowerCase(), path: project.path, name: project.name }],
        activeTabId: project.path.toLowerCase(),
        views: {},
      }),
    );
    localStorage.setItem('agentdeck:tests-project', project.path.toLowerCase());
  }, TESTS_PROJECT);
  await page.goto(`${BASE}/tests?tab=runs`, { waitUntil: 'domcontentloaded' });
  const head = page.locator('[id^="run-card-"] button[aria-expanded]').first();
  if (!(await has(head, 20_000))) {
    check('запись прогона раскрывается', false, 'нет записи прогона');
    await page.close();
    return;
  }
  await head.click();
  const red = page.locator('[data-tests-to-board="gui:gui-001"]');
  check('у красного кейса — «На доску»', await has(red));
  check(
    'у зелёного и заблокированного кнопки нет',
    (await page
      .locator('[data-tests-to-board="gui:gui-002"], [data-tests-to-board="gui:gui-003"]')
      .count()) === 0,
  );
  await shoot(page, 'tests-to-board');

  // Отказ ядра — причиной, кнопка не выдаёт «На доске».
  state.mode.entriesRefuse = 'board is not wired';
  await red.click();
  check(
    'отказ ядра — причина у кнопки',
    await has(
      page.locator('[data-tests-to-board-error]').getByText('board is not wired', { exact: false }),
    ),
  );
  await page.waitForTimeout(400);
  check(
    'один отказ — одно сообщение: у кнопки, без общего тоста поверх',
    (await page.getByText('board is not wired', { exact: false }).count()) === 1,
    `${await page.getByText('board is not wired', { exact: false }).count()} copies`,
  );
  state.mode.entriesRefuse = '';
  await red.click();
  check(
    'принято ядром — кнопка «На доске», нажать второй раз нельзя',
    (await has(
      page.locator('[data-tests-to-board="gui:gui-001"][data-tests-to-board-state="done"]'),
    )) && (await page.locator('[data-tests-to-board="gui:gui-001"]').isDisabled()),
  );
  const body = state.entries.at(-1);
  const entry = body?.entries?.[0];
  const fields = entry?.launch?.fields ?? {};
  check(
    'запись во «Входящие»: источник tests, ключ кейса, пресет bug-fix, тело по схеме',
    boardEntriesBodySchema.safeParse(body).success &&
      body.to === 'inbox' &&
      entry.source.kind === 'tests' &&
      entry.source.key === 'gui/gui-001' &&
      entry.preset === 'bug-fix',
    JSON.stringify(body)?.slice(0, 400),
  );
  check(
    'поля оценки: разбор провала (ожидалось/вышло/прогон) и репозиторий проекта',
    typeof fields.request === 'string' &&
      fields.request.includes('кнопка выключена') &&
      fields.request.includes('кнопка активна') &&
      fields.request.includes('run-inbox-1') &&
      JSON.stringify(fields.repos) ===
        JSON.stringify([{ path: TESTS_PROJECT.path, baseRef: null }]),
    JSON.stringify(fields).slice(0, 400),
  );
  check(
    'второе нажатие после отказа — второй запрос, причина отказа снята',
    state.entries.length === 2 && (await page.locator('[data-tests-to-board-error]').count()) === 0,
    `entries posted: ${state.entries.length}`,
  );
  await shoot(page, 'tests-to-board-done');

  // Ядро записей по ключу кейса не склеивает: «На доске» после перезагрузки держит сама доска —
  // открытая карточка с источником tests и тем же ключом. Запись легла на доску, как у ядра.
  const onBoard = {
    ...state.board.cards[0],
    id: '019a0000-0000-7000-8000-00000000a0b1',
    entryId: '019a0000-0000-7000-8000-00000000a0b1',
    column: 'inbox',
    state: 'inbox',
    title: entry?.source?.title ?? 'Тест падает',
    source: { kind: 'tests', key: 'gui/gui-001', title: entry?.source?.title ?? 'Тест падает' },
    moves: ['queue', 'rejected'],
  };
  state.board.cards.push(onBoard);
  const reopen = async () => {
    await page.reload({ waitUntil: 'domcontentloaded' });
    const head2 = page.locator('[id^="run-card-"] button[aria-expanded]').first();
    if (await has(head2, 20_000)) await head2.click();
    await has(page.locator('[data-tests-to-board="gui:gui-001"]'));
    await page.waitForTimeout(600);
  };
  await reopen();
  const posted = state.entries.length;
  const again = page.locator('[data-tests-to-board="gui:gui-001"]');
  check(
    'после перезагрузки кейс, чья запись уже на доске, — «На доске», второй записи не будет',
    (await has(
      page.locator('[data-tests-to-board="gui:gui-001"][data-tests-to-board-state="done"]'),
    )) && (await again.isDisabled()),
  );
  await again.click({ force: true, timeout: 2000 }).catch(() => undefined);
  await page.waitForTimeout(400);
  check('нажатие по «На доске» ничего не шлёт', state.entries.length === posted);
  onBoard.column = 'merged';
  await reopen();
  check(
    'карточка кейса влита — красный снова кладётся на доску',
    !(await page.locator('[data-tests-to-board="gui:gui-001"]').isDisabled()) &&
      (await page
        .locator('[data-tests-to-board="gui:gui-001"][data-tests-to-board-state="done"]')
        .count()) === 0,
  );
  check('страница «Тестов» без ошибок', page.errors.length === 0, page.errors.join('; '));
  await page.close();
}

/** Отказ ядра на «Задачу из трекера» без снимка тикета — та же проза, что пишет `moves.ts`. */
const TICKET_REFUSAL =
  'preset tracker-ticket: the tracker-ticket preset needs a tracker snapshot in the launch source (kind tracker)';
/** Отказ, которого панель ещё не знает: общая строка, проза ядра — только подсказкой. */
const NEW_REFUSAL = 'preset lead: a brand-new prerequisite the panel does not map yet';

/**
 * «Сценарий» записи до старта (W2-D, P164): выбор виден у записи, которой ядро разрешило ход
 * `set-preset`, и только у неё; смена уходит ОДНИМ ходом `set-preset` с пресетом (тело по схеме),
 * отказ ядра — его причиной под выбором, пресет прежний.
 */
async function presetScenario(page, state) {
  const card = state.board.cards.find((c) => c.id === BOARD_IDS.inbox);
  card.moves = [...card.moves, 'set-preset'];
  const sent = [];
  await page.route(/\/api\/core\/board\/move$/, async (route) => {
    const body = route.request().postDataJSON();
    if (body?.to !== 'set-preset') return route.fallback();
    sent.push(body);
    if (!boardMoveBodySchema.safeParse(body).success)
      return route.fulfill({ status: 400, json: { error: 'bad body', code: 'bad-board-move' } });
    if (body.preset === 'tracker-ticket' || body.preset === 'lead') {
      return route.fulfill({
        status: 409,
        json: {
          error: 'Ход доски не разрешён',
          code: 'move-not-allowed',
          allowed: card.moves,
          reason: body.preset === 'lead' ? NEW_REFUSAL : TICKET_REFUSAL,
        },
      });
    }
    card.preset = body.preset;
    return route.fulfill({ json: { cards: state.board.cards, entries: [], replayed: false } });
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator(`[data-board-card="${BOARD_IDS.inbox}"]`).click();
  const modal = page.locator(`[data-card-modal="${BOARD_IDS.inbox}"]`);
  const picker = modal.locator('[data-entry-preset]');
  check('у записи во «Входящих» — выбор «Сценарий»', await has(picker));
  const select = picker.locator('select');
  check('выбран нынешний пресет записи', (await select.inputValue()) === 'feature');
  await shoot(page, 'entry-preset');
  await select.selectOption('tracker-ticket');
  const refusal = modal.locator('[data-entry-preset-error]');
  check(
    'отказ ядра — причина под выбором по-русски, называет недостающее; проза ядра только в подсказке',
    (await has(refusal.getByText('нужен снимок тикета', { exact: false }))) &&
      (await refusal.getByText('tracker snapshot', { exact: false }).count()) === 0 &&
      (await refusal.getAttribute('title')) === TICKET_REFUSAL,
    (await refusal.textContent().catch(() => ''))?.slice(0, 200),
  );
  check('после отказа пресет прежний', card.preset === 'feature');
  await shoot(page, 'entry-preset-refused');
  await select.selectOption('lead');
  check(
    'незнакомый отказ ядра — общее «Ядро отказало», проза ядра только в подсказке',
    (await has(refusal.getByText('Ядро отказало', { exact: false }))) &&
      (await refusal.getByText('brand-new', { exact: false }).count()) === 0 &&
      (await refusal.getAttribute('title')) === NEW_REFUSAL,
    (await refusal.textContent().catch(() => ''))?.slice(0, 200),
  );
  await select.selectOption('bug-fix');
  await page.waitForTimeout(400);
  const last = sent.at(-1);
  check(
    'смена — один ход set-preset с пресетом, тело по схеме',
    sent.length === 3 &&
      last.to === 'set-preset' &&
      last.preset === 'bug-fix' &&
      last.entryId === BOARD_IDS.inbox &&
      boardMoveBodySchema.safeParse(last).success,
    JSON.stringify(last)?.slice(0, 300),
  );
  check(
    'после ответа ядра — новый пресет, причина снята',
    (await has(modal.locator('[data-entry-preset="bug-fix"]'))) &&
      (await modal.locator('[data-entry-preset-error]').count()) === 0,
  );
  await page.keyboard.press('Escape');
  await page.locator(`[data-board-card="${BOARD_IDS.queued}"]`).click();
  const queued = page.locator(`[data-card-modal="${BOARD_IDS.queued}"]`);
  await has(queued);
  check(
    'запись без хода set-preset (ядро не разрешило) — выбора нет',
    (await queued.locator('[data-entry-preset]').count()) === 0,
  );
  await page.keyboard.press('Escape');
}

/**
 * Ядро дважды подряд не ответило на чтение настройки (первый запрос и его повтор): красная строка
 * «Настройка ядра не читается» видна, но через 10 с настройка перечитывается сама и строка уходит —
 * без F5 и без возврата на вкладку (в приложении перечитывание по фокусу выключено).
 */
async function configRecoveryScenario(browser) {
  const page = await newPage(browser);
  try {
    const state = await installCoreInboxStub(page);
    state.mode.configFailGets = 2;
    await page.goto(`${BASE}/core`, { waitUntil: 'domcontentloaded' });
    const summary = page.locator('[data-board-inbox-summary]');
    const unreadable = summary.getByText('Настройка ядра не читается', { exact: false });
    check(
      'два отказа подряд — красная строка «Настройка ядра не читается»',
      await has(unreadable, 20_000),
    );
    await shoot(page, 'inbox-config-error');
    const cleared = await unreadable
      .waitFor({ state: 'detached', timeout: 15_000 })
      .then(() => true)
      .catch(() => false);
    await shoot(page, 'inbox-config-15s');
    check(
      'через 10 с настройка перечитана сама — строка ушла, источники видны',
      cleared &&
        (await page.locator('[data-board-inbox]').getAttribute('data-board-inbox-sources')) === '0',
      (await summary.textContent().catch(() => ''))?.slice(0, 200),
    );
  } finally {
    await page.close();
  }
}

/** Сценарий упал исключением (нет элемента, таймаут) — строка провала, следующий идёт дальше. */
async function step(name, run) {
  try {
    await run();
  } catch (error) {
    const message = String(error?.message ?? error).split('\n')[0];
    check(`сценарий «${name}» дошёл до конца`, false, message);
  }
}

async function main() {
  const browser = await chromium.launch();
  try {
    const page = await newPage(browser);
    const state = await installCoreInboxStub(page);
    await page.goto(`${BASE}/core`, { waitUntil: 'domcontentloaded' });
    await page
      .locator('[data-core-board]')
      .waitFor({ timeout: 20_000 })
      .catch(() => undefined);
    await step('источники', () => sourcesScenario(page, state));
    await step('поиск', () => searchScenario(page, state));
    await step('сценарий записи', () => presetScenario(page, state));
    check('доска без ошибок страницы', page.errors.length === 0, page.errors.join('; '));
    await page.close();
    await step('тесты', () => testsScenario(browser));
    await step('настройка после отказов', () => configRecoveryScenario(browser));
  } finally {
    await browser.close();
  }
  console.table(rows);
  console.log(bad === 0 ? '\nВсё сходится.' : `\nПровалов: ${bad}`);
  process.exit(bad === 0 ? 0 : 1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
