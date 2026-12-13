/**
 * Кадры справки «Задачи ядра» — фильтр «Входящих» и факты тикета, сценарий `core/inbox-filter`.
 * Свой сценарий, а не `core/inbox`: съёмка чистит кадры своего сценария, не снятые ею, и кадры
 * 01–04 `core-inbox.mjs` пропали бы.
 *   - `01-filter` — доска с 300 записями во «Входящих», строка фильтра с выбранной меткой
 *     `frontend`, колонка «Показано N из 300» со сбросом, на плитках исполнитель, область и метки;
 *   - `02-card` — окно записи: строки тикета, приглушённая служебная метка, причина «нет
 *     локального репозитория» словами и кнопка «Открыть источники»;
 *   - `03-selection` — «Выбрать все» во «Входящих» под фильтром Jira: панель выбора с кнопками;
 *   - `04-prepared` — тот же выбор, подготовленный ассистентом панели (`sel=filtered&prep=queue`):
 *     кнопка «В очередь» взведена, подпись «Подготовлено ассистентом панели».
 *
 * СТЕНД ОДНОРАЗОВЫЙ (`tools/qa/throwaway-stand.mjs`, `core`): своя панель и своё ядро во временном
 * доме. Доска и настройка ядра подменены на границе сети набором `core-inbox-facts-stub.mjs`
 * (те же триста записей, что гоняет `check-core-inbox-filter.mjs`), остальные колонки —
 * локализованная доска справки (`core-board-stubs.mjs`). Ни трекера, ни настоящего проекта.
 *
 * Запуск: node tools/help-shots/core-inbox-filter.mjs
 */
import { chromium } from 'playwright';
import { startStand, wait } from '../qa/throwaway-stand.mjs';
import { afterDoc, installInboxFacts } from '../qa/core-inbox-facts-stub.mjs';
import { DEFAULT_MASKS, SHOT_VARIANTS, applyShotLanguage, openScenario } from './kit.mjs';
import { IDS, LIMITS, boardCards, installBoardStub } from './core-board-stubs.mjs';

/** Пути машины съёмки (Windows и POSIX, временные и рабочие) — в кадр не попадает ни один. */
const MASKS = [
  ...DEFAULT_MASKS,
  String.raw`[A-Za-z]:\\[^\s"',;)]+`,
  String.raw`(?:/private)?/(?:tmp|var/folders|home|Users)/[^\s"',;)]+`,
];
// Ядру нужен найденный CLI, чтобы стенд поднялся; сам CLI кадрам не нужен.
const FAKE_CLAUDE = `process.stderr.write('stand: no model here\\n'); process.exit(1);\n`;
const LABEL = 'frontend';

/** Карточки доски на языке варианта: триста записей набора + остальные колонки справки. */
function cardsOf(lang) {
  const inbox = afterDoc(lang).board.cards.filter((card) => card.column === 'inbox');
  const rest = boardCards(lang).filter((card) => card.id !== IDS.inbox);
  return [...inbox, ...rest];
}

const stand = await startStand({
  label: 'core-inbox-filter-help-shots',
  core: true,
  fakeCli: { claude: FAKE_CLAUDE },
});

async function toVariant(page, variant, url) {
  await applyShotLanguage(stand.apiUrl, variant.lang, variant.theme);
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    ([lang, theme]) =>
      document.documentElement.lang.startsWith(lang) &&
      document.documentElement.dataset.theme === theme,
    [variant.lang, variant.theme],
    { timeout: 90_000 },
  );
}

/** Кадр области: увести указатель и снять с полями; плашка ошибки сборки Vite — не кадр. */
async function shotArea(scenario, page, frameId, selector, padding = 16) {
  const overlay = page.locator('vite-error-overlay');
  if (await overlay.count()) {
    const text = await overlay.evaluate((node) => node.shadowRoot?.textContent ?? '');
    throw new Error(`фронт стенда не собрался: ${text.slice(0, 600)}`);
  }
  await page.locator(selector).first().waitFor({ timeout: 60_000 });
  await page.mouse.move(2, 2);
  await wait(600);
  await scenario.shot(page, frameId, { clip: selector, padding, maskText: MASKS });
}

/**
 * Страница доски: подмена входящих (настройка и триста записей), поверх — доска справки ради
 * остальных путей ядра, а последним — сама доска на языке варианта. Playwright отдаёт запрос
 * ПОСЛЕДНЕМУ подходящему обработчику; чужие пути идут дальше по цепочке.
 */
async function boardPage(browser, state) {
  const page = await stand.newPage(browser, { width: 1920, height: 1300 });
  await installInboxFacts(page, afterDoc());
  await installBoardStub(page, state);
  await page.route(/\/api\/core\/board(\?|$)/, (route) =>
    route.fulfill({ json: { cards: cardsOf(state.lang), entries: [], limits: LIMITS } }),
  );
  return page;
}

async function shoot(page, variant) {
  const scenario = openScenario('core', 'inbox-filter', variant.lang, variant.theme);
  const label = encodeURIComponent(JSON.stringify([LABEL]));
  await toVariant(page, variant, `${stand.webUrl}/core?view=board&inlabel=${label}`);
  await page.locator('[data-inbox-filter][data-inbox-filter-active]').first().waitFor({
    timeout: 60_000,
  });
  await page.locator('[data-board-column="inbox"] [data-ticket-facts]').first().waitFor({
    timeout: 30_000,
  });
  await page.evaluate(() => window.scrollTo(0, 0));
  await shotArea(scenario, page, '01-filter', '[data-core-board]');

  // Окно записи без фильтра: первая карточка набора — с причиной «нет репозитория».
  await toVariant(page, variant, `${stand.webUrl}/core?view=board`);
  await page.locator('[data-board-column="inbox"] [data-board-card]').first().click();
  await page.locator('[data-card-open-sources]').waitFor({ timeout: 20_000 });
  await shotArea(scenario, page, '02-card', '[role="dialog"]');
  await page.keyboard.press('Escape');

  // Выбор руками: «Выбрать все» в шапке «Входящих» под фильтром Jira — панель выбора с кнопками.
  const jira = encodeURIComponent(JSON.stringify(['jira']));
  await toVariant(page, variant, `${stand.webUrl}/core?view=board&insource=${jira}`);
  await page.locator('[data-board-column-select-all="inbox"]').click();
  await page.locator('[data-board-bulk]').waitFor({ timeout: 30_000 });
  await shotArea(scenario, page, '03-selection', '[data-board-bulk]', 24);

  // Выбор от ассистента панели: адрес `sel`/`prep` читается один раз, кнопка взведена, подпись названа.
  // Подготовка читается один раз: перезагрузка страницы на пути к кадру (сборка Vite) стирает выбор,
  // поэтому кадр снимается заново с открытия адреса.
  for (let attempt = 1; ; attempt += 1) {
    try {
      await toVariant(
        page,
        variant,
        `${stand.webUrl}/core?view=board&insource=${jira}&sel=filtered&prep=queue`,
      );
      await page.locator('[data-board-bulk-armed="true"]').waitFor({ timeout: 30_000 });
      await shotArea(scenario, page, '04-prepared', '[data-board-bulk]', 24);
      break;
    } catch (error) {
      if (attempt >= 3) throw error;
      console.log(`  кадр 04-prepared: попытка ${attempt} не удалась, открываю адрес заново`);
    }
  }
  scenario.finish();
}

let exitCode = 0;
const browser = await chromium.launch();
try {
  const state = { lang: 'ru', configIssues: false };
  const page = await boardPage(browser, state);
  for (const variant of SHOT_VARIANTS) {
    console.log(`\nвариант ${variant.key}`);
    state.lang = variant.lang;
    await shoot(page, variant);
  }
  if (page.errors.length) console.log(`ошибки страницы: ${page.errors.join(' | ')}`);
} catch (error) {
  console.error(error instanceof Error ? (error.stack ?? error.message) : error);
  exitCode = 1;
} finally {
  await browser.close();
  await stand.stop();
}
process.exit(exitCode);
