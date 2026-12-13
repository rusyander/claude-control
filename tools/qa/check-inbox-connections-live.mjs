/**
 * Несколько подключений одной системы во входящих ядра (P207–P212) — настоящая дорога: одноразовая
 * панель, своё ядро на временном доме, ДВА `packages/stub-tracker` (основной сайт Jira и «Ops») и
 * `packages/stub-forge` (GitLab). Подменена только сеть; ответы панели и ядра не перехватываются.
 *
 * Что видно, по порядку:
 *   1. окно «Источники»: полоса — три подключения с кнопкой (две Jira, GitLab); источник в одно нажатие;
 *   2. проекты и доски «Ops» — с ЕГО сайта (проектов основного там нет), проекты GitLab — с форжа;
 *   3. «Сохранить» → настройка ядра: у «Ops» — `connection`, проекты и доска; основное не пишется;
 *   4. опрос: тикет основного сайта и тикет «Ops» во «Входящих», каждый со ссылкой на свой сайт;
 *      тикет проекта «Ops» вне выбора не приходит;
 *   5. ключ каждого сайта — только на свой адрес (след заглушек: чужой ключ = `unknown`);
 *   6. ни один ответ API в браузер, хранилище браузера и настройка ядра не несут ни одного ключа.
 *
 * Запуск: `node tools/qa/check-inbox-connections-live.mjs` (стенд свой, `pnpm dev` не нужен).
 * `SHOTS=<dir>` — кадры. Код выхода: 0 — сходится, 1 — провал, 2 — стенд.
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { runOnStand } from './throwaway-stand.mjs';
import { has, until } from './core-w2-walk-legs.mjs';

const { writeToken } = await import('../../apps/server/src/domains/integrations/store/store.ts');
const { writeConnectionToken } =
  await import('../../apps/server/src/domains/integrations/connections/connections.ts');
const { startStubTracker } = await import('../../packages/stub-tracker/src/index.mjs');
const { startStubForge } = await import('../../packages/stub-forge/src/index.mjs');

const SHOTS = process.env.SHOTS ?? '';
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

// Ключи выдуманы на прогон: по ним ищется утечка, литералом в коде их нет.
const secret = (tag) => `qa-${tag}-${randomBytes(12).toString('hex')}`;
const KEY_MAIN = secret('main');
const KEY_OPS = secret('ops');

const main = await startStubTracker({
  deployment: 'cloud',
  users: [{ name: 'alpha', email: 'alpha@tracker.example.com', token: KEY_MAIN }],
  projects: [{ id: '10000', key: 'PROJ', name: 'Product' }],
  issues: [
    {
      key: 'PROJ-1',
      summary: 'Login button does nothing',
      type: 'Bug',
      assignee: 'alpha',
      labels: ['agentdeck'],
    },
  ],
});
const ops = await startStubTracker({
  deployment: 'cloud',
  users: [{ name: 'bravo', email: 'bravo@ops.example.com', token: KEY_OPS }],
  projects: [
    { id: '20000', key: 'OPS', name: 'Operations' },
    { id: '20001', key: 'SUP', name: 'Support' },
  ],
  issues: [
    { key: 'OPS-1', summary: 'Disk alert on the build agent', type: 'Task', assignee: 'bravo' },
    { key: 'SUP-1', summary: 'Customer cannot sign in', type: 'Task', assignee: 'bravo' },
  ],
  boards: [{ id: 7, name: 'Ops board', filterId: 70, projectKey: 'OPS' }],
  filters: [{ id: 70, jql: 'project = OPS' }],
});
const forge = await startStubForge({});
const SECRETS = [KEY_MAIN, KEY_OPS, ...Object.values(forge.tokens)];

const shoot = async (page, name) => {
  if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`) }).catch(() => undefined);
};
/** Запросы заглушки с доступом (служебные `/__control` — без него). */
const authed = (stub) => stub.requests.filter((r) => !r.control && r.auth);
const hostOf = (url) => new URL(url).host;

try {
  await runOnStand(
    {
      label: 'inbox-connections',
      core: true,
      web: true,
      fakeCli: {
        claude:
          "if (process.argv.includes('--version')) console.log('2.1.0 (Claude Code)');\nprocess.exit(0);\n",
      },
      env: { AGENTDECK_CORE_SUPERVISE: '0' },
      settings: {
        integrations: {
          jira: {
            enabled: true,
            baseUrl: main.url,
            email: 'alpha@tracker.example.com',
            deployment: 'cloud',
            extra: [
              {
                id: 'ops',
                label: 'Ops',
                enabled: true,
                baseUrl: ops.url,
                email: 'bravo@ops.example.com',
                deployment: 'cloud',
              },
            ],
          },
          gitlab: { enabled: true, baseUrl: forge.url, repo: '101' },
        },
      },
      seed: ({ cfg }) => {
        const state = join(cfg, 'agentdeck');
        writeToken(state, 'jira', KEY_MAIN);
        writeConnectionToken(state, 'jira', 'ops', KEY_OPS);
        writeToken(state, 'gitlab', forge.tokens.publisher);
      },
    },
    async (stand, check) => {
      const browser = await chromium.launch();
      try {
        const page = await stand.newPage(browser, { width: 1600, height: 1000 });
        page.setDefaultTimeout(20_000);
        const bodies = [];
        page.on('response', async (res) => {
          if (!res.url().includes('/api/')) return;
          const text = await res.text().catch(() => '');
          bodies.push({ url: res.url(), text });
        });
        await page.goto(`${stand.webUrl}/core`, { waitUntil: 'domcontentloaded' });
        check(
          'над доской строка «Входящие из трекера»',
          await has(page.locator('[data-board-inbox]'), 60_000),
        );
        await page
          .locator('[data-board-inbox-open="sources"]:not([disabled])')
          .waitFor({ timeout: 60_000 });
        await page.locator('[data-board-inbox-open="sources"]').click();
        const dialog = page.locator('[data-inbox-sources]');
        const adds = dialog.locator('[data-inbox-add]');
        await has(adds, 30_000);
        const addKeys = await adds.evaluateAll((els) =>
          els.map((el) => el.getAttribute('data-inbox-add')).join(','),
        );
        check(
          'полоса: три подключения с кнопкой — основная Jira, «Ops», GitLab',
          addKeys === 'jira:jira,jira:ops,gitlab:gitlab',
          addKeys,
        );

        await dialog.locator('[data-inbox-add="jira:jira"]').click();
        await dialog.locator('[data-inbox-add="jira:ops"]').click();
        const opsCard = dialog.locator('[data-inbox-source-index="1"]');
        const list = page.locator('[role="listbox"]');
        const option = (value) => list.locator(`[data-multi-pick-option="${value}"]`);
        const search = page.locator('[data-multi-pick-search]');
        await opsCard.locator('[data-multi-pick="projects"] [data-multi-pick-open]').click();
        check(
          'проекты «Ops» — с его сайта: OPS и SUP; PROJ основного сайта среди них нет',
          (await has(option('OPS'), 30_000)) &&
            (await option('SUP').count()) === 1 &&
            (await option('PROJ').count()) === 0,
          (await list.textContent().catch(() => ''))?.slice(0, 200),
        );
        await option('OPS').click();
        await search.press('Escape');
        await opsCard.locator('[data-multi-pick="boards"] [data-multi-pick-open]').click();
        check('доски «Ops» — его доска 7', await has(option('7'), 30_000));
        await option('7').click();
        await search.press('Escape');

        await dialog.locator('[data-inbox-add="gitlab:gitlab"]').click();
        const glCard = dialog.locator('[data-inbox-source-index="2"]');
        await glCard.locator('[data-multi-pick="projects"] [data-multi-pick-open]').click();
        check('проекты GitLab — с форжа: acme/app', await has(option('acme/app'), 30_000));
        await option('acme/app').click();
        await search.press('Escape');
        await dialog.getByLabel('Опрос').selectOption('1');
        await shoot(page, 'inbox-connections-live');
        await page.locator('[data-inbox-save]').click();

        const saved = await until(async () => {
          const doc = (await stand.api('/core/config')).body?.doc;
          return doc?.inbox?.sources?.length === 3 ? doc.inbox : null;
        });
        const [s0, s1, s2] = saved?.sources ?? [];
        check(
          'настройка ядра: основная Jira без connection, «Ops» — connection, проект OPS и доска 7',
          s0?.id === 'jira' &&
            !('connection' in s0) &&
            s1?.id === 'ops' &&
            s1.connection === 'ops' &&
            JSON.stringify(s1.jira?.projects) === '["OPS"]' &&
            JSON.stringify(s1.jira?.boards) === '["7"]',
          JSON.stringify(saved)?.slice(0, 500),
        );
        check(
          'GitLab — проект acme/app; все три — «назначенные на меня», autoQueue false',
          JSON.stringify(s2?.gitlab?.projects) === '["acme/app"]' &&
            s0?.jira?.assignedToMe === true &&
            s1?.jira?.assignedToMe === true &&
            [s0, s1, s2].every((s) => s?.autoQueue === false),
          JSON.stringify(s2),
        );

        // Опрос: смена раздела `inbox` — опрос на ближайшем такте.
        const entriesNow = async () =>
          ((await stand.api('/core/board')).body?.entries ?? []).filter((e) => e.state === 'inbox');
        const polled = await until(async () => {
          const got = await entriesNow();
          const keys = got.map((e) => e.source?.key);
          return keys.includes('PROJ-1') && keys.includes('OPS-1') ? got : null;
        }, 150_000);
        const entryOf = (key) => polled?.find((e) => e.source?.key === key);
        check(
          'опрос: PROJ-1 основного сайта и OPS-1 «Ops» во «Входящих»',
          Boolean(polled),
          JSON.stringify((await entriesNow()).map((e) => e.source?.key)),
        );
        check(
          'у каждой записи ссылка на свой сайт',
          JSON.stringify(entryOf('PROJ-1') ?? '').includes(hostOf(main.url)) &&
            JSON.stringify(entryOf('OPS-1') ?? '').includes(hostOf(ops.url)) &&
            !JSON.stringify(entryOf('OPS-1') ?? '').includes(hostOf(main.url)),
          JSON.stringify(entryOf('OPS-1'))?.slice(0, 300),
        );
        check(
          'SUP-1 — проект «Ops» вне выбора — не пришёл',
          !(await entriesNow()).some((e) => e.source?.key === 'SUP-1'),
        );

        const onMain = authed(main);
        const onOps = authed(ops);
        check(
          'ключ каждого сайта — только на свой адрес: у основного только alpha, у «Ops» только bravo',
          onMain.length > 0 &&
            onOps.length > 0 &&
            onMain.every((r) => r.tokenId === 'alpha') &&
            onOps.every((r) => r.tokenId === 'bravo'),
          JSON.stringify({
            main: [...new Set(onMain.map((r) => r.tokenId))],
            ops: [...new Set(onOps.map((r) => r.tokenId))],
          }),
        );
        check(
          'каталог проектов и досок «Ops» спрошен у «Ops» его ключом',
          onOps.some((r) => r.path.includes('/project')) &&
            onOps.some((r) => r.path.includes('/agile/1.0/board')),
          [...new Set(onOps.map((r) => r.path))].join(' '),
        );

        const leaked = bodies.filter((b) => SECRETS.some((s) => b.text.includes(s)));
        check(
          `ни один ответ API в браузер (${bodies.length}) не несёт ключа`,
          bodies.length > 0 && leaked.length === 0,
          leaked.map((b) => b.url).join(', '),
        );
        const storage = await page.evaluate(
          () => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }),
        );
        check('хранилище браузера без ключей', !SECRETS.some((s) => storage.includes(s)));
        const coreConfig = stand.read(join(stand.coreHome, 'config.json')) ?? '';
        check(
          'настройка ядра на диске без ключей',
          coreConfig.includes('"ops"') && !SECRETS.some((s) => coreConfig.includes(s)),
        );
        check('страница без ошибок', page.errors.length === 0, page.errors.join('; '));
      } finally {
        await browser.close();
      }
    },
  );
} finally {
  await Promise.all([main.stop(), ops.stop(), forge.stop()]);
}
