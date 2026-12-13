/**
 * Карточка «Рабочий том» (Настройки → Общие) на настоящей дороге: одноразовая панель + своё ядро
 * (`runOnStand({ core: true })`), браузер ходит через прокладку панели, ответы не перехватываются.
 *
 * Что видно:
 *   - свежее ядро: «Выключен», «Почему так быстрее» раскрыт и называет все десять CLI, «Как завести
 *     том» есть, переключатель доступен и снят;
 *   - переключатель только открывает окно согласия: фокус в поле корня, в нём V:\wt;
 *     относительный корень — ошибка с примером и недоступная «Включить» (отрицательный);
 *     Escape закрывает окно, фокус возвращается на переключатель, `config.json` ядра не тронут
 *     (отрицательный: раздел появился без согласия — провал);
 *   - корень на неподключённом томе → «Включить» → `config.json` несёт
 *     `workVolume = { enabled: true, root }`; вердикт ядра — «Откат» с причиной про этот том,
 *     корень в фактах, команды заведения тома раскрыты;
 *   - выключение: `enabled = false`, корень остался (отрицательный: корень стёрт — провал),
 *     карточка снова «Выключен»;
 *   - ядро снято между окном согласия и «Включить»: ровно один тост отказа с причиной
 *     (отрицательный: два тоста — общий тост мутации не заглушён);
 *   - ядро упало: `GET /api/work-volume` отвечает `core-down`, карточка говорит почему,
 *     переключатель недоступен.
 *
 * Корень берётся на томе, которого у машины нет: вердикт тогда одинаков на любой машине, а
 * настоящий том человека проверка не трогает. Настройка есть только в Windows: на другой ОС
 * проверка видит `not-needed` — одна строка почему, ни переключателя, ни заведения.
 *
 * Запуск: `node tools/qa/check-work-volume.mjs` (стенд свой, `pnpm dev` не нужен).
 * `SHOTS=<dir>` — кадры карточки. Код выхода: 0 — сходится, 1 — провал, 2 — стенд не поднялся.
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { runOnStand, wait } from './throwaway-stand.mjs';

const SHOTS = process.env.SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const CARD = '[data-work-volume]';
const SWITCH = `${CARD} [role="switch"]`;
const DIALOG = '[role="dialog"]';
const ALL_CLIS = [
  'Claude Code',
  'Codex',
  'Gemini',
  'Qwen',
  'Continue',
  'Goose',
  'Kimi',
  'Cursor',
  'OpenCode',
  'Aider',
];

/** Корень на томе, которого у этой машины нет: буква без корня диска. */
function absentRoot() {
  for (const letter of 'QRSTUWXYZ') {
    if (!existsSync(`${letter}:\\`)) return { root: `${letter}:\\agentdeck-qa`, letter };
  }
  throw new Error('у машины заняты все буквы Q…Z — неподключённый том не подобрать');
}

/** Не Windows: сервер отвечает `not-needed`, не спрашивая ядро; карточка — одна строка почему. */
async function checkNotNeeded(stand, page, check) {
  const api = await stand.api('/work-volume');
  check(
    `GET /api/work-volume не в Windows: not-needed (${api.status} ${api.body?.state})`,
    api.status === 200 && api.body?.state === 'not-needed',
  );
  await page.goto(`${stand.webUrl}/settings?tab=general`, { waitUntil: 'domcontentloaded' });
  await waitState(page, 'not-needed');
  const text = await page.locator(CARD).innerText();
  check('строка «настройка не нужна»', text.includes('настройка не нужна'), text.slice(0, 300));
  check(
    'ни переключателя, ни заведения тома',
    (await page.locator(SWITCH).count()) === 0 &&
      (await page.locator(`${CARD} [data-work-volume-setup]`).count()) === 0,
  );
  check('страница без ошибок', page.errors.length === 0, page.errors.join('\n'));
}

function volumeSection(coreHome) {
  const path = join(coreHome, 'config.json');
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, 'utf8')).workVolume;
}

async function waitState(page, state) {
  await page.waitForSelector(`[data-work-volume="${state}"]`, { timeout: 30_000 });
}

await runOnStand(
  { label: 'work-volume', core: true, settings: { theme: 'light' } },
  async (stand, check) => {
    const browser = await chromium.launch();
    try {
      const page = await stand.newPage(browser, { width: 1280, height: 1400 });
      if (process.platform !== 'win32') {
        await checkNotNeeded(stand, page, check);
        return;
      }
      const { root, letter } = absentRoot();
      const marker = `${letter}:`;
      // `page: true` — кадр всего окна: тосты встают в углу страницы, вне карточки.
      const shot = async (name, { page: whole = false } = {}) => {
        if (!SHOTS) return;
        const path = join(SHOTS, `${name}.png`);
        await (whole ? page.screenshot({ path }) : page.locator(CARD).screenshot({ path }));
      };

      // ── свежее ядро: выключен ───────────────────────────────────────────────
      const api = await stand.api('/work-volume');
      check(
        `GET /api/work-volume свежего ядра: off, предложенный корень V:\\wt (${api.status} ${JSON.stringify(api.body)?.slice(0, 160)})`,
        api.status === 200 && api.body?.state === 'off' && api.body?.defaultRoot === 'V:\\wt',
      );
      await page.goto(`${stand.webUrl}/settings?tab=general`, { waitUntil: 'domcontentloaded' });
      await waitState(page, 'off');
      await page.waitForFunction(
        (sel) => {
          const el = document.querySelector(sel);
          return el && !el.hasAttribute('disabled') && el.getAttribute('aria-disabled') !== 'true';
        },
        SWITCH,
        { timeout: 30_000 },
      );
      const card = page.locator(CARD);
      const offText = await card.innerText();
      check('бейдж «Выключен»', offText.includes('Выключен'), offText.slice(0, 200));
      const whyOpen = await page
        .locator(`${CARD} [data-work-volume-why]`)
        .evaluate((el) => el.open);
      const missing = ALL_CLIS.filter((name) => !offText.includes(name));
      check(
        '«Почему так быстрее» раскрыт и называет все десять CLI',
        whyOpen && missing.length === 0,
        `нет: ${missing.join(', ')}`,
      );
      check('«Как завести том» есть', offText.includes('Как завести том'));
      check(
        'переключатель снят',
        (await page.locator(SWITCH).getAttribute('aria-checked')) === 'false',
      );
      await shot('01-off');

      // ── окно согласия: отрицательный корень, Escape, фокус ─────────────────
      await page.locator(SWITCH).click();
      await page.waitForSelector(`${DIALOG} [data-work-volume-confirm]`);
      await wait(400);
      const input = page.locator(`${DIALOG} input`);
      const focusedInInput = await input.evaluate((el) => el === document.activeElement);
      const proposed = await input.inputValue();
      check(
        `фокус в поле корня, в нём предложенный корень (${proposed})`,
        focusedInInput && proposed === api.body.defaultRoot,
      );
      await input.fill('agentdeck-wt');
      await wait(200);
      const dialogText = await page.locator(DIALOG).innerText();
      const confirmDisabled = await page
        .locator(`${DIALOG} [data-work-volume-confirm]`)
        .isDisabled();
      check(
        'относительный корень: ошибка с примером, «Включить» недоступна',
        confirmDisabled &&
          dialogText.includes(api.body.defaultRoot) &&
          dialogText.includes('Нужен полный путь'),
        dialogText.slice(0, 400),
      );
      await page.keyboard.press('Escape');
      await page.waitForSelector(DIALOG, { state: 'detached', timeout: 10_000 });
      await wait(300);
      const focusBack = await page.locator(SWITCH).evaluate((el) => el === document.activeElement);
      check('Escape закрыл окно, фокус вернулся на переключатель', focusBack);
      check(
        'без согласия config.json ядра не тронут',
        volumeSection(stand.coreHome)?.enabled !== true,
        JSON.stringify(volumeSection(stand.coreHome)),
      );
      check(
        'переключатель после Escape снят',
        (await page.locator(SWITCH).getAttribute('aria-checked')) === 'false',
      );

      // ── включение на неподключённом томе → откат ────────────────────────────
      await page.locator(SWITCH).click();
      await page.waitForSelector(`${DIALOG} [data-work-volume-confirm]`);
      await page.locator(`${DIALOG} input`).fill(root);
      const saved = page.waitForResponse(
        (res) => res.request().method() === 'POST' && res.url().endsWith('/api/core/config'),
        { timeout: 20_000 },
      );
      await page.locator(`${DIALOG} [data-work-volume-confirm]`).click();
      const reply = await saved;
      check(
        `POST /api/core/config принят ядром (${reply.status()})`,
        reply.ok(),
        (await reply.text()).slice(0, 600),
      );
      await page.waitForSelector(DIALOG, { state: 'detached', timeout: 20_000 });
      const on = volumeSection(stand.coreHome);
      check(
        `«Включить» → config.json: workVolume = { enabled: true, root: ${root} }`,
        on?.enabled === true && on?.root === root,
        JSON.stringify(on),
      );
      await waitState(page, 'fallback');
      const fallbackText = await card.innerText();
      check(
        `вердикт ядра — откат с причиной про ${marker}`,
        fallbackText.includes('Том не используется') && fallbackText.includes(marker),
        fallbackText.slice(0, 400),
      );
      check(
        'корень в фактах',
        (await page.locator(`${CARD} [data-work-volume-facts]`).innerText()).includes(root),
      );
      check(
        'команды заведения тома раскрыты',
        await page
          .locator(`${CARD} details:not([data-work-volume-why])`)
          .last()
          .evaluate((el) => el.open),
      );
      check(
        'переключатель включён',
        (await page.locator(SWITCH).getAttribute('aria-checked')) === 'true',
      );
      await shot('02-fallback');

      // ── выключение: корень остаётся ─────────────────────────────────────────
      await page.locator(SWITCH).click();
      await waitState(page, 'off');
      const off = volumeSection(stand.coreHome);
      check(
        'выключение: enabled = false, корень остался',
        off?.enabled === false && off?.root === root,
        JSON.stringify(off),
      );
      check('в окне согласия не было нужды — окна нет', (await page.locator(DIALOG).count()) === 0);

      // ── отказ записи: ядро снято между окном согласия и «Включить» ────────────
      // Один отказ — один тост с причиной: карточка показывает его сама, общий тост мутации молчит
      // (отрицательный: два тоста — у хука записи нет `silentError`).
      await page.locator(SWITCH).click();
      await page.waitForSelector(`${DIALOG} [data-work-volume-confirm]`);
      await page.locator(`${DIALOG} input`).fill(root);
      await stand.killCore();
      await page.locator(`${DIALOG} [data-work-volume-confirm]`).click();
      const alerts = page.locator('[data-toast-host] [role="alert"]');
      await alerts.first().waitFor({ timeout: 20_000 });
      await wait(1500);
      const alertTexts = await alerts.allInnerTexts();
      check(
        `отказ записи — ровно один тост, с причиной (${alertTexts.length})`,
        alertTexts.length === 1 && alertTexts[0].includes('Не удалось сохранить'),
        alertTexts.join(' | ').slice(0, 400),
      );
      await shot('03-save-refused', { page: true });

      // ── ядро упало ──────────────────────────────────────────────────────────
      const down = await stand.api('/work-volume');
      check(
        `ядро снято: GET /api/work-volume → core-down (${down.status} ${down.body?.state})`,
        down.status === 200 && down.body?.state === 'core-down',
      );
      await page.reload({ waitUntil: 'domcontentloaded' });
      await waitState(page, 'core-down');
      const downText = await card.innerText();
      check(
        'карточка говорит, что ядро не отвечает',
        /[Яя]дро/.test(downText),
        downText.slice(0, 300),
      );
      check('переключатель недоступен', await page.locator(SWITCH).isDisabled());
      await shot('04-core-down');

      check('страница без ошибок', page.errors.length === 0, page.errors.join('\n'));
    } finally {
      await browser.close();
    }
  },
);
