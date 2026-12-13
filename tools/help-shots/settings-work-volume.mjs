/**
 * Кадры документа «Рабочий том»: `workVolume/card`, русские и английские за один прогон; тёмная
 * тема — тем же скриптом с `GUIDE_THEME=dark`.
 *
 * СТЕНД ОДНОРАЗОВЫЙ (`tools/qa/throwaway-stand.mjs`). Подменены два ответа: сводка тома
 * `GET /api/work-volume` (настоящего Dev Drive у машины съёмки может не быть, а кадры нужны для
 * всех состояний) и настройка ядра `GET /api/core/config` (ядра у одноразового стенда нет, а без
 * настройки переключатель недоступен). Карточка, окно и тексты — настоящие. Стенд поднимается на
 * каждый язык заново.
 *
 * Запуск: node tools/help-shots/settings-work-volume.mjs
 *         GUIDE_THEME=dark node tools/help-shots/settings-work-volume.mjs
 */
import { chromium } from 'playwright';
import { startStand, wait } from '../qa/throwaway-stand.mjs';
import { SHOT_LANGS, applyShotLanguage, openScenario, shotTheme } from './kit.mjs';
import { shotCard } from './access-providers-fixture.mjs';

const GiB = 2 ** 30;
const CARD = 'xpath=//*[@data-work-volume]/ancestor::div[contains(@class,"padding-md")][1]';
const CONFIG = { doc: { v: 1 }, digest: 'help-shot', drift: null, issues: [] };

const BASE = {
  root: null,
  copies: true,
  temp: true,
  reason: null,
  volume: null,
  floorBytes: null,
  defaultRoot: 'V:\\wt',
};
const STATUS = {
  off: { ...BASE, state: 'off' },
  ready: {
    ...BASE,
    state: 'ready',
    root: 'V:\\wt',
    volume: {
      fs: 'ReFS',
      label: 'agentdeck-dev',
      freeBytes: 61.4 * GiB,
      sizeBytes: 85 * GiB,
      health: 'Healthy',
    },
    floorBytes: 4.25 * GiB,
  },
  fallback: {
    ...BASE,
    state: 'fallback',
    root: 'V:\\wt',
    // Дословная причина ядра (`volumeVerdict`), когда тома под корнем нет.
    reason: 'no volume under V:\\wt',
  },
};

async function shoot(browser, stand, scenario) {
  // Высокое окно: карточка отката с раскрытыми командами около 1800 px, а кадр снимает только видимое.
  const context = await browser.newContext({ viewport: { width: 1180, height: 2400 } });
  const page = await context.newPage();
  let status = STATUS.off;
  await page.route('**/api/work-volume', (route) => route.fulfill({ json: status }));
  await page.route('**/api/core/config', (route) => route.fulfill({ json: CONFIG }));
  const open = async () => {
    await page.goto(`${stand.webUrl}/settings?tab=general`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(`[data-work-volume="${status.state}"]`, { timeout: 20_000 });
    await wait(800);
  };
  try {
    // ── 01. Выключен: почему быстрее, замеры и команды Dev Drive ─────────────
    await open();
    await shotCard(scenario, page, '01-off', CARD);

    // ── 02. Окно включения ───────────────────────────────────────────────────
    await page.locator('[data-work-volume] [role="switch"]').click();
    await page.waitForSelector('[role="dialog"] [data-work-volume-confirm]');
    await wait(600);
    await scenario.shot(page, '02-consent', { clip: '[role="dialog"]', padding: 12 });
    await page.keyboard.press('Escape');
    await wait(600);

    // ── 03. Работает ─────────────────────────────────────────────────────────
    status = STATUS.ready;
    await open();
    await shotCard(scenario, page, '03-ready', CARD);

    // ── 04. Откат: причина и раскрытые команды заведения тома ────────────────
    status = STATUS.fallback;
    await open();
    await shotCard(scenario, page, '04-fallback', CARD);
  } finally {
    await context.close();
  }
}

// Стенд на каждый язык: правку настроек из процесса съёмки панель отклоняет (ворота «решает только
// человек»), поэтому язык и тема кладутся в настройки дома до подъёма панели.
let exitCode = 0;
const browser = await chromium.launch();
try {
  for (const lang of SHOT_LANGS) {
    const stand = await startStand({
      label: `work-volume-shots-${lang}`,
      settings: { onboardingDone: true, theme: shotTheme(), language: lang },
    });
    try {
      await applyShotLanguage(stand.apiUrl, lang);
      const scenario = openScenario('workVolume', 'card', lang);
      console.log(`\nсценарий workVolume/card [${lang}]`);
      await shoot(browser, stand, scenario);
      scenario.finish();
    } finally {
      await stand.stop();
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  exitCode = 1;
} finally {
  await browser.close();
}
process.exit(exitCode);
