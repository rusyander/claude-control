/**
 * Перечитка доски ядра без тела: панель перечитывает `GET /api/core/board` каждые 5 с, а ответ
 * с тремя сотнями записей «Входящих» весит мегабайты (тела запуска). Прокладка панели отдаёт его
 * условно — `ETag` по хэшу тела и `Cache-Control: no-cache`; браузер переспрашивает с
 * `If-None-Match`, неизменная доска приходит 304 без тела.
 *
 * Стенд одноразовый: своя панель, свой фронт, своё ядро над временным домом; доска — 300
 * придуманных записей «Входящих» той же формы, что у настоящих (`BOARD_SEED=<файл>` кладёт вместо
 * них копию файла — только для ручного замера, связанный кейс его не передаёт).
 *
 * Код с провода — из CDP (`Network.responseReceivedExtraInfo`): Playwright показывает
 * ревалидацию закэшированным 200 (см. `check-etag.mjs`). Байты — `encodedDataLength` загрузки.
 *
 * Запуск: node tools/qa/check-core-board-etag.mjs   (браузеры: pnpm qa:setup)
 */
import { createHash } from 'node:crypto';
import { copyFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { runOnStand, wait } from './throwaway-stand.mjs';

const ENTRIES = 300;
const POLL_WINDOW_MS = 22_000;

/** Тело тикета ~1,8 КБ: в настоящих записях оно лежит дважды (запрос и снимок источника). */
const bodyOf = (i) =>
  `Найдено при ревью PROJ-${i}: кнопка сохранения формы не блокируется во время запроса. `.repeat(
    20,
  );

function entryOf(i) {
  const key = `PROJ-${1000 + i}`;
  const title = `Карточка ${i}: кнопка сохранения не блокируется во время отправки формы`;
  const body = bodyOf(i);
  const digest = createHash('sha256').update(body).digest('hex');
  return {
    entryId: `01a1c6b5-08ce-7000-988c-${i.toString(16).padStart(12, '0')}`,
    state: 'inbox',
    rank: i,
    stop: 'mr',
    preset: 'tracker-ticket',
    source: {
      kind: 'tracker',
      system: 'jira',
      key,
      url: `https://tracker.example.com/browse/${key}`,
      title,
    },
    launch: {
      kind: 'fields',
      fields: {
        title,
        request: body,
        source: {
          kind: 'tracker',
          key,
          title,
          body,
          fields: { status: 'Backlog', priority: 'Low', type: 'Ошибка', labels: ['frontend'] },
          links: [{ url: `https://tracker.example.com/browse/${key}` }],
          fetchedAt: 1_794_335_115_455,
          digest,
        },
      },
    },
    digest,
    createdAt: 1_794_335_115_468 + i,
    reason: 'no local repository for project PROJ',
    related: { links: [], paths: [] },
  };
}

function seedBoard({ coreHome }) {
  const file = join(coreHome, 'board.json');
  if (process.env.BOARD_SEED) copyFileSync(process.env.BOARD_SEED, file);
  else {
    const entries = Array.from({ length: ENTRIES }, (_, i) => entryOf(i));
    writeFileSync(file, `${JSON.stringify({ v: 1, entries, moves: [] })}\n`, 'utf8');
  }
}

await runOnStand({ label: 'board-etag', core: true, seed: seedBoard }, async (stand, check) => {
  // Прямой разговор с прокладкой: валидатор есть, тот же валидатор — 304 без тела.
  const first = await fetch(`${stand.apiUrl}/api/core/board`);
  const firstText = await first.text();
  const etag = first.headers.get('etag') ?? '';
  if (first.status !== 200)
    console.log(`  доска ответила ${first.status}: ${firstText.slice(0, 400)}`);
  const entries = JSON.parse(firstText).entries?.length ?? -1;
  console.log(`  ответ доски: ${Buffer.byteLength(firstText)} Б, записей ${entries}, ETag ${etag}`);
  check('доска отдаёт записи стенда', entries >= ENTRIES || !!process.env.BOARD_SEED, `${entries}`);
  check('ответ доски несёт ETag', /^W\/".+"$/.test(etag), etag);
  check(
    'Cache-Control: no-cache — браузер переспрашивает каждый раз',
    first.headers.get('cache-control') === 'no-cache',
    String(first.headers.get('cache-control')),
  );
  const again = await fetch(`${stand.apiUrl}/api/core/board`, {
    headers: { 'if-none-match': etag },
  });
  const againText = await again.text();
  check(
    'тот же ETag — 304 без тела',
    again.status === 304 && againText === '',
    `${again.status}, ${againText.length} Б`,
  );

  // Браузер на настоящей странице доски: перечитки каждые 5 с идут 304 почти без байтов.
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 950 } });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    const polls = new Map();
    cdp.on('Network.requestWillBeSent', (e) => {
      if (new URL(e.request.url).pathname === '/api/core/board' && e.request.method === 'GET')
        polls.set(e.requestId, { status: 0, bytes: 0 });
    });
    cdp.on('Network.responseReceivedExtraInfo', (e) => {
      const poll = polls.get(e.requestId);
      if (!poll) return;
      poll.status = e.statusCode;
      const etag = Object.entries(e.headers ?? {}).find(([k]) => k.toLowerCase() === 'etag');
      poll.etag = etag?.[1] ?? '';
    });
    cdp.on('Network.loadingFinished', (e) => {
      const poll = polls.get(e.requestId);
      if (poll) poll.bytes = e.encodedDataLength;
    });
    await page.goto(`${stand.webUrl}/core?view=board`, { waitUntil: 'domcontentloaded' });
    const inbox = page.locator('[data-board-columns="all"] [data-board-column="inbox"]').first();
    await inbox.locator('[data-board-card]').first().waitFor({ timeout: 90_000 });
    await wait(POLL_WINDOW_MS);
    const seen = [...polls.values()].filter((p) => p.status > 0);
    console.log(`  перечитки: ${seen.map((p) => `${p.status} ${p.bytes} Б`).join(' · ') || 'нет'}`);
    const [load, ...rest] = seen;
    check('первая загрузка — 200 с телом', load?.status === 200, JSON.stringify(load));
    check('за окно было не меньше двух перечиток', rest.length >= 2, `${rest.length}`);
    check(
      'каждая перечитка неизменной доски — 304 меньше 2 КБ',
      rest.length > 0 && rest.every((p) => p.status === 304 && p.bytes < 2048),
      JSON.stringify(rest),
    );
    check(
      'колонка «Входящие» по-прежнему показывает карточки',
      (await inbox.locator('[data-board-card]').count()) > 0,
    );

    // Доска изменилась (запись отклонена ходом из окна карточки): старый ETag больше не подходит —
    // перечитка приходит 200 с новым телом и новым валидатором, колонка теряет карточку. Валидатор,
    // не зависящий от тела, оставил бы браузер на старой доске навсегда.
    const countOf = async () => Number(await inbox.getAttribute('data-board-column-count'));
    const before = await countOf();
    const lastEtag = rest.at(-1)?.etag ?? load?.etag ?? '';
    const mark = polls.size;
    const target = inbox.locator('[data-board-card]').first();
    const id = await target.getAttribute('data-board-card');
    await target.click();
    const modal = page.locator(`[data-card-modal="${id}"]`);
    await modal.waitFor({ timeout: 15_000 });
    await modal.locator('[data-card-move="rejected"]').click();
    await page.keyboard.press('Escape');
    // Ход записывается ядром не мгновенно: ждём перечитку с телом (до 40 с), затем ещё две.
    const changedSeen = () =>
      [...polls.values()].slice(mark).some((p) => p.status === 200 && p.bytes > 2048);
    for (let waited = 0; waited < 40_000 && !changedSeen(); waited += 1000) await wait(1000);
    await wait(11_000);
    const after = [...polls.values()].slice(mark).filter((p) => p.status > 0);
    console.log(
      `  после хода: ${after.map((p) => `${p.status} ${p.bytes} Б ${p.etag}`).join(' · ') || 'нет'}`,
    );
    check(
      'изменённая доска — 200 с телом и новым ETag',
      after.some((p) => p.status === 200 && p.bytes > 2048 && p.etag && p.etag !== lastEtag),
      `было ${lastEtag}; ${JSON.stringify(after)}`,
    );
    const now = await countOf();
    check(
      'колонка «Входящие» потеряла отклонённую карточку',
      now === before - 1,
      `${before} → ${now}`,
    );
    const settled = after.slice(after.findIndex((p) => p.status === 200) + 1);
    check(
      'перечитки после изменения — снова 304 без тела',
      settled.length > 0 && settled.every((p) => p.status === 304 && p.bytes < 2048),
      JSON.stringify(settled),
    );
  } finally {
    await browser.close();
  }
});
