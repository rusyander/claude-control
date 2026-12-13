/**
 * Источник «Задача трекера» при двух сайтах Jira (P207) — настоящая дорога: одноразовая панель +
 * своё ядро (`runOnStand({ core })`), браузер ходит через прокладку панели, маршрут снимка и
 * подключения не перехватываются. Оба сайта — заглушки Jira на loopback этого процесса: один на
 * `127.0.0.1`, второй на `localhost` (подключение выбирается по хосту, порт хостом не считается).
 *
 * Что видно:
 *   - одно подключение Jira — выбора «Сайт Jira» на форме нет (отрицательный: выбор при одном сайте);
 *   - второе подключение — выбор есть; «авто» читает основной сайт, выбранный второй — второй
 *     (снимок прежнего сайта при смене снимается);
 *   - вставленная ссылка `http://localhost:<port>/browse/PROJ-12` без выбора читает второй сайт —
 *     сайт назвал хост ссылки, ключ взят из неё.
 *
 * Запуск: `node tools/qa/check-core-launch-jira-sites.mjs` (стенд свой, `pnpm dev` не нужен).
 * `SHOTS=<dir>` — кадры (`jira-site-one`, `jira-site-two`). Код выхода: 0 — сходится, 1 — провал,
 * 2 — стенд не поднялся.
 */
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { runOnStand } from './throwaway-stand.mjs';

const SHOTS = process.env.SHOTS || '';
const FAKE_CLAUDE = `process.stderr.write('stand: no model here\\n'); process.exit(1);\n`;
const KEY = 'PROJ-12';
const SECOND_ID = 'second-site';

/** Заглушка Jira одного сайта: `KEY` — задача с названием сайта, прочее — 404. */
function startJiraStub(host, summary) {
  const calls = [];
  const server = createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    if ((req.url ?? '').includes(`/issue/${KEY}`)) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          key: KEY,
          fields: {
            summary,
            description: `Требования: ${summary}.`,
            status: { name: 'Открыта', statusCategory: { key: 'new' } },
            issuetype: { name: 'Story' },
            labels: [],
            updated: '2026-11-10T10:00:00.000+0000',
          },
        }),
      );
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ errorMessages: ['Issue does not exist'] }));
  });
  return new Promise((resolve) => {
    server.listen(0, host, () => {
      const { port } = server.address();
      resolve({
        url: `http://${host}:${port}`,
        calls,
        stop: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

async function shoot(page, name) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.locator('[data-source-picker]').scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: false });
}

const first = await startJiraStub('127.0.0.1', 'Задача основного сайта');
const second = await startJiraStub('localhost', 'Задача второго сайта');
try {
  await runOnStand(
    { label: 'core-launch-jira-sites', core: true, fakeCli: { claude: FAKE_CLAUDE } },
    async (stand, check) => {
      const put = await stand.api('/integrations/jira', {
        method: 'PUT',
        body: {
          settings: { enabled: true, baseUrl: first.url, email: '', deployment: 'server' },
          token: 'stub-token-a',
        },
      });
      check(`основной сайт Jira — заглушка ${first.url} (${put.status})`, put.status === 200);
      const browser = await chromium.launch();
      try {
        const page = await stand.newPage(browser, { width: 1440, height: 1800 });
        const form = page.locator('[data-core-launch-form]');
        const open = async () => {
          await page.goto(`${stand.webUrl}/core/launch`);
          await form.waitFor({ timeout: 120_000 });
          // Выбор сайта решается по списку подключений — ждём его ответа, иначе «выбора нет»
          // при одном сайте прошло бы и до того, как список вообще пришёл.
          const listed = page.waitForResponse(
            (r) => r.url().includes('/api/integrations/connections'),
            { timeout: 20_000 },
          );
          await form.getByLabel('Источник').selectOption('tracker');
          await listed.catch(() => undefined);
          await form.getByLabel('Ключ задачи трекера').waitFor({ timeout: 10_000 });
          await page.waitForTimeout(800);
        };
        const picker = form.locator('[data-source-tracker-connection]');
        const title = () => form.getByLabel('Название', { exact: true }).inputValue();
        const read = async (typed) => {
          await form.getByLabel('Ключ задачи трекера').fill(typed);
          const got = page.waitForResponse(
            (r) => r.url().includes('/core-intake/tracker-snapshot'),
            { timeout: 20_000 },
          );
          await form.locator('[data-source-tracker-read]').click();
          const response = await got.catch(() => null);
          await page.waitForTimeout(300);
          return response?.status() ?? 0;
        };

        // ── одно подключение: выбирать нечего ───────────────────────────────────────────
        await open();
        check(
          `одно подключение Jira — выбора сайта нет (${await picker.count()})`,
          (await picker.count()) === 0,
        );
        await shoot(page, 'jira-site-one');

        // ── второе подключение: выбор есть, «авто» — основной сайт ──────────────────────
        const add = await stand.api(`/integrations/connections/jira/${SECOND_ID}`, {
          method: 'PUT',
          body: {
            settings: {
              label: 'Второй сайт',
              enabled: true,
              baseUrl: second.url,
              email: '',
              deployment: 'server',
            },
            token: 'stub-token-b',
          },
        });
        check(
          `второй сайт Jira — заглушка ${second.url} (${add.status})`,
          add.status === 200,
          add.text,
        );
        await open();
        // Список подключений приходит отдельным запросом — выбор появляется после него.
        await picker.waitFor({ timeout: 15_000 }).catch(() => undefined);
        check(
          `два подключения Jira — выбор сайта на форме (${await picker.count()})`,
          (await picker.count()) === 1,
        );
        const auto = await read(KEY);
        check(
          `«авто» по ключу — основной сайт (${auto}, «${await title()}»)`,
          auto === 200 && (await title()) === 'Задача основного сайта',
        );

        // ── выбран второй сайт: прежний снимок снят, чтение — со второго ───────────────
        const before = second.calls.length;
        await picker.locator('select').selectOption(SECOND_ID);
        check(
          `смена сайта сняла снимок прежнего (${await form.locator('[data-source-snapshot]').count()})`,
          (await form.locator('[data-source-snapshot]').count()) === 0 && (await title()) === '',
        );
        const picked = await read(KEY);
        check(
          `выбран второй сайт — его задача (${picked}, «${await title()}»)`,
          picked === 200 &&
            (await title()) === 'Задача второго сайта' &&
            second.calls.length > before,
        );
        await shoot(page, 'jira-site-two');

        // ── вставленная ссылка без выбора: сайт назвал хост ссылки ────────────────────
        await picker.locator('select').selectOption('');
        const viaLink = await read(`${second.url}/browse/${KEY}`);
        check(
          `ссылка второго сайта без выбора — его задача (${viaLink}, «${await title()}»)`,
          viaLink === 200 && (await title()) === 'Задача второго сайта',
        );
        check(
          `основной сайт читан только «авто» (${first.calls.length}: ${first.calls.join(' | ')})`,
          first.calls.filter((c) => c.includes(`/issue/${KEY}`)).length === 1,
        );
      } finally {
        await browser.close();
      }
    },
  );
} finally {
  await first.stop();
  await second.stop();
}
