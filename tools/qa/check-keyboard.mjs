/**
 * Клавиатурный обход всех разделов панели: то, чего axe не видит.
 *
 * По каждому разделу на живом стенде (`pnpm dev`, :8888):
 *  1. Tab по кругу — порядок фокуса, видимость кольца фокуса, ловушки
 *     (фокус застрял на одном элементе), досягаемость навигации и содержимого.
 *  2. Модалка создания (где кнопка ведёт в модалку): открывается с клавиатуры,
 *     Escape закрывает, фокус возвращается на кнопку. Раздел, доведённый до
 *     ОТКРЫТОЙ модалки (мастер контура), судится по её правилам: фокус обязан
 *     остаться внутри окна, а Escape — закрыть его.
 *  3. Enter на ссылке навигации в другой раздел ведёт туда.
 *
 * Список остановок каждого раздела складывается в `.agent/tmp/a11y/<раздел>.focus.json`,
 * чтобы порядок можно было прочитать глазами, а не только по итогу.
 * Ненулевой код выхода — ловушка, недосягаемое содержимое, модалка без
 * возврата фокуса или невидимый фокус на интерактивном элементе.
 *
 * Запуск: node tools/qa/check-keyboard.mjs   (браузеры: pnpm qa:setup)
 *         node tools/qa/check-keyboard.mjs --only permissions   разделы по пути, имени или slug
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { bypassOnboarding } from './bypass-onboarding.mjs';
import { PANEL_PAGES, findCreateButton, openPanelPage, pageSlug } from './panel-pages.mjs';

const BASE = process.env.APP_URL ?? 'http://localhost:8888';
const REPORT_DIR = join('.agent', 'tmp', 'a11y');
mkdirSync(REPORT_DIR, { recursive: true });

/**
 * Сколько Tab максимум на раздел: длинные списки не должны длиться вечно, но и
 * обрываться раньше конца не должны — «Все правила» в правах это ~150 строк по
 * четыре действия, ~590 остановок до выхода в навигацию.
 */
const MAX_TABS = 1000;

/** Снимок текущего фокуса: что это, где оно и видно ли кольцо. */
const snapshot = () => {
  const el = document.activeElement;
  if (!el || el === document.body) return null;
  const cs = getComputedStyle(el);
  const rect = el.getBoundingClientRect();
  const label = (
    el.getAttribute('aria-label') ||
    el.getAttribute('title') ||
    el.getAttribute('placeholder') ||
    el.textContent ||
    ''
  )
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 50);
  const path = [];
  for (let node = el; node && node !== document.body; node = node.parentElement) {
    // Строка виртуального списка узнаётся по своему номеру (`data-index`), а не
    // по месту среди соседей: при прокрутке узлы переиспользуются, и 24-й узел
    // холста — сперва строка 23, потом строка 40. По месту обход счёл бы новую
    // строку пройденной и оборвал круг посреди списка.
    const row = node.getAttribute('data-index');
    const index = node.parentElement ? Array.from(node.parentElement.children).indexOf(node) : 0;
    path.push(`${node.tagName.toLowerCase()}${row === null ? `:${index}` : `#${row}`}`);
  }
  // Кольцо фокуса: outline либо box-shadow на самом элементе. Поле ввода
  // может рисовать обводку контейнером (`.box:focus-within`, как композер
  // чата) — тогда кольцом считается рамка или тень контейнера, который
  // держит :focus-within. Оба «none» на элементе с фокусом от клавиатуры —
  // фокус невидим.
  const hasRing = (style) =>
    (style.outlineStyle !== 'none' && style.outlineWidth !== '0px') || style.boxShadow !== 'none';
  const isField = ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName);
  const container = el.parentElement;
  const containerStyle = container ? getComputedStyle(container) : null;
  const containerRing =
    isField &&
    containerStyle !== null &&
    container.matches(':focus-within') &&
    (hasRing(containerStyle) ||
      (containerStyle.borderStyle !== 'none' && containerStyle.borderWidth !== '0px'));
  const ring = hasRing(cs) || containerRing;
  return {
    key: path.join('>'),
    tag: el.tagName.toLowerCase(),
    role: el.getAttribute('role'),
    label,
    visible: rect.width > 0 && rect.height > 0,
    ring,
    inNav: Boolean(el.closest('nav')),
    inMain: Boolean(el.closest('main')),
    inDialog: Boolean(el.closest('[role="dialog"]')),
  };
};

/**
 * Всплывающий слой Radix (выбор, список), открытый к началу обхода, закрывается первым же Tab, а
 * ловушка фокуса окна под ним возвращается только после его размонтирования и `setTimeout(0)` —
 * 13–75 мс (замер 11.11, выбор меток в источниках входящих). Обход жмёт Tab быстрее человека:
 * 21 нажатие за ~60 мс доходило до края окна раньше, и Tab с последней кнопки уходил за модалку
 * примерно в каждом третьем прогоне. Пока слой закрывается, обход ждёт, как ждал бы человек.
 */
const LAYER = '[data-radix-popper-content-wrapper]';
const LAYER_GONE_MS = 300;
const LAYER_SETTLE_MS = 150;

async function sweep(page) {
  const stops = [];
  const seen = new Set();
  let leftToBody = 0;
  let repeats = 0;
  let trap = null;
  let layers = await page.locator(LAYER).count();

  for (let i = 0; i < MAX_TABS; i += 1) {
    await page.keyboard.press('Tab');
    if (layers > 0) {
      const before = layers;
      await page
        .waitForFunction(
          ({ sel, n }) => document.querySelectorAll(sel).length < n,
          { sel: LAYER, n: before },
          { timeout: LAYER_GONE_MS },
        )
        .catch(() => undefined);
      layers = await page.locator(LAYER).count();
      if (layers < before) await page.waitForTimeout(LAYER_SETTLE_MS);
    }
    const stop = await page.evaluate(snapshot);
    if (!stop) {
      leftToBody += 1;
      if (leftToBody >= 2) break; // круг замкнулся через адресную строку
      continue;
    }
    const last = stops.at(-1);
    repeats = last && last.key === stop.key ? repeats + 1 : 0;
    if (repeats >= 3) {
      trap = stop;
      break;
    }
    // Tab внутри поля времени/даты ходит по его частям (часы → минуты) — тот же элемент подряд.
    // Это не возврат к началу: без пропуска обход обрывался на первом `type="time"`, и всё ниже
    // него (переключатель и поле ядра на карточке Telegram) оставалось непройденным.
    if (repeats > 0) continue;
    if (seen.has(stop.key) && i > 3) break; // вернулись к началу — обход завершён
    seen.add(stop.key);
    stops.push(stop);
  }
  return { stops, trap, exhausted: stops.length >= MAX_TABS };
}

/** Модалка создания с клавиатуры: Enter открывает, Escape закрывает, фокус возвращается. */
async function checkDialog(page) {
  const create = await findCreateButton(page);
  if (!create) return { note: 'нет кнопки создания', problem: null };
  // Локатор ищет кнопку заново при каждом действии; пропала насовсем — это
  // находка с названием, а не падение всего обхода на таймауте фокуса.
  const focused = await create.focus({ timeout: 5000 }).then(
    () => true,
    () => false,
  );
  if (!focused) {
    const note = 'кнопка создания исчезла между поиском и фокусом';
    return { note, problem: note };
  }
  await page.keyboard.press('Enter');
  const box = page.locator('[role="dialog"]').first();
  const opened = await box.waitFor({ state: 'visible', timeout: 2500 }).then(
    () => true,
    () => false,
  );
  // Кнопка без модалки (создаёт сразу, раскрывает строку) — не дефект, просто
  // нечего проверять; отмечаем, чтобы отчёт не выглядел как «всё проверено».
  if (!opened) return { note: 'кнопка создания без модалки', problem: null };
  await page.waitForTimeout(300);
  const inside = await page.evaluate(snapshot);
  const focusInside = Boolean(inside?.inDialog);
  await page.keyboard.press('Escape');
  const closed = await box.waitFor({ state: 'hidden', timeout: 2500 }).then(
    () => true,
    () => false,
  );
  // Фокус возвращается ПОСЛЕ анимации закрытия, а её длительность живая: под
  // нагрузкой один замер через фиксированную паузу давал ложную красноту (раздел
  // с тяжёлой формой — «фокус НЕ вернулся», при повторе всё чисто). Ждём
  // возврата опросом, а не одним взглядом.
  let returned = false;
  for (let waited = 0; closed && !returned && waited < 2500; waited += 100) {
    await page.waitForTimeout(100);
    returned = await create
      .evaluate((el) => el === document.activeElement, null, { timeout: 500 })
      .catch(() => false);
  }
  const note = `модалка: фокус внутри ${focusInside ? 'да' : 'НЕТ'}, Escape ${closed ? 'закрывает' : 'НЕ закрывает'}, фокус ${returned ? 'вернулся' : 'НЕ вернулся'}`;
  return { note, problem: focusInside && closed && returned ? null : note };
}

/**
 * Модалка, уже открытая обходом раздела: жать её нечем — она на экране. Здесь
 * проверяется единственное, что от неё требуется с клавиатуры: Escape закрывает.
 */
async function checkOpenDialog(page) {
  // Окна бывают вложенными (окно шага поверх окна группы): Escape закрывает
  // одно верхнее. Ждём, что видимых окон стало меньше: `.last()` после
  // закрытия верхнего молча указал бы на нижнее, и проверка врала бы «НЕ
  // закрывает».
  const shown = page.locator('[role="dialog"]').filter({ visible: true });
  const before = await shown.count();
  // Показанная подсказка по WCAG 1.4.13 первой уходит по Escape — окно
  // закрывает второе нажатие, так же как у человека.
  if ((await page.locator('[role="tooltip"]:visible').count()) > 0) {
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
  }
  await page.keyboard.press('Escape');
  let closed = false;
  for (let waited = 0; waited < 2500 && !closed; waited += 100) {
    await page.waitForTimeout(100);
    closed = (await shown.count()) < before;
  }
  const note = `открытая модалка: Escape ${closed ? 'закрывает' : 'НЕ закрывает'}`;
  return { note, problem: closed ? null : note };
}

/**
 * Немодальное окно (`aria-modal="false"`, окно агента у края): страница за ним
 * живая, Tab выходит из окна на неё — это его смысл, а не утечка. Требуется
 * другое: Escape изнутри закрывает окно, и фокус не падает на тело страницы.
 */
async function checkNonModalDialog(page) {
  const box = page.locator('[role="dialog"][aria-modal="false"]').first();
  await box.evaluate((el) => {
    const target = el.querySelector('textarea, input, button') ?? el;
    target.focus();
  });
  await page.keyboard.press('Escape');
  const closed = await box.waitFor({ state: 'hidden', timeout: 2500 }).then(
    () => true,
    () => false,
  );
  const landed = await page.evaluate(() => {
    const el = document.activeElement;
    return el && el !== document.body ? el.getAttribute('aria-label') || el.tagName : '';
  });
  const note = `окно рядом со страницей: Escape ${closed ? 'закрывает' : 'НЕ закрывает'}, фокус ${landed ? `на «${landed}»` : 'УПАЛ на тело страницы'}`;
  return { note, problem: closed && landed ? null : note };
}

/** Enter на ссылке навигации, ведущей в ДРУГОЙ раздел, меняет адрес. */
async function checkNavEnter(page, path) {
  const hrefs = await page
    .locator('nav a[href]')
    .evaluateAll((links) => links.map((a) => a.getAttribute('href')));
  const index = hrefs.findIndex((href) => href && href !== path);
  if (index < 0) return { note: 'нет ссылок навигации в другие разделы', problem: null };
  const before = page.url();
  await page.locator('nav a[href]').nth(index).focus();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(500);
  const moved = page.url() !== before;
  const note = moved
    ? 'Enter по ссылке навигации ведёт дальше'
    : 'Enter по ссылке навигации НЕ ведёт дальше';
  return { note, problem: moved ? null : note };
}

// `--only <строка>` — разделы, чей путь, имя или slug содержит строку (под Git
// Bash без ведущего `/`: он превращает `/hooks` в путь Windows).
const onlyAt = process.argv.indexOf('--only');
const only = onlyAt >= 0 ? process.argv[onlyAt + 1] : undefined;
const entries = PANEL_PAGES.filter(
  (entry) => !only || entry.path.includes(only) || entry.name.includes(only) || entry.slug === only,
);
// Фильтр, под который не подошёл ни один раздел, — не «обход чист».
if (entries.length === 0) {
  console.log(`Ни один раздел не подошёл под --only «${only}» — обходить нечего.`);
  process.exit(2);
}

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
await bypassOnboarding(page);

const problems = [];
const summary = [];
const unverified = [];

/**
 * Живой стенд перезагружает страницу сам, когда соседняя правка задевает модуль
 * без горячей замены: посреди проверки это «Execution context was destroyed», и
 * весь обход падал на одном разделе, не напечатав ни строки. Такой сбой — про
 * стенд, а не про раздел: раздел проверяется заново, один раз.
 */
const RELOADED = /Execution context was destroyed|because of a navigation|net::ERR_ABORTED/i;
/**
 * Содержимое не приехало за потолок ожидания `openPanelPage`: под нагрузкой полного гейта
 * (04.11) «Сравнение — переменные» не успело за 10 с при обычных 2 с и было названо
 * недосягаемым. Раздел открывается заново один раз; второй обход судит как обычно.
 */
const NOT_ARRIVED = 'содержимое раздела не приехало — второй заход';

for (const entry of entries) {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      await checkEntry(entry, attempt);
      break;
    } catch (error) {
      const message = String(error.message).split('\n')[0];
      if (attempt === 1 && (RELOADED.test(message) || message === NOT_ARRIVED)) continue;
      // Раздел, который не открылся или не дал себя проверить (стенд лёг,
      // подмена отстала от разметки), — непроверенный поимённо, а не повод
      // уронить обход остальных.
      unverified.push(`${entry.name} (${entry.path}): ${message}`);
      break;
    }
  }
}

/** Один раздел целиком; в итог пишет только в конце, чтобы повтор не удвоил строки. */
async function checkEntry(entry, attempt) {
  const { path, name } = entry;
  await openPanelPage(page, BASE, entry);

  const { stops, trap, exhausted } = await sweep(page);
  const ringless = stops.filter((s) => s.visible && !s.ring);
  const dialogOpen =
    (await page.locator('[role="dialog"]:not([aria-modal="false"]):visible').count()) > 0;
  if (attempt === 1 && !dialogOpen && !stops.some((s) => s.inMain)) throw new Error(NOT_ARRIVED);
  const nonModalOpen =
    !dialogOpen && (await page.locator('[role="dialog"][aria-modal="false"]:visible').count()) > 0;
  const lines = [];
  if (stops.length === 0) lines.push('фокус не попадает ни на один элемент');
  if (trap) lines.push(`ловушка фокуса: ${trap.tag} «${trap.label}»`);
  if (dialogOpen) {
    // За пределы открытого модального окна фокус не выходит — это не изъян
    // обхода, а его смысл. Требовать здесь досягаемости навигации значило бы
    // требовать дырявой модалки.
    const outside = stops.find((s) => !s.inDialog);
    if (outside) lines.push(`фокус уходит за модалку: ${outside.tag} «${outside.label}»`);
  } else {
    if (!stops.some((s) => s.inNav)) lines.push('навигация недосягаема с клавиатуры');
    if (!stops.some((s) => s.inMain)) lines.push('содержимое раздела недосягаемо с клавиатуры');
  }
  for (const s of ringless.slice(0, 4)) {
    lines.push(`фокус невидим: ${s.tag}${s.role ? `[${s.role}]` : ''} «${s.label}»`);
  }
  if (ringless.length > 4) lines.push(`… и ещё ${ringless.length - 4} без кольца фокуса`);

  const dialog = dialogOpen
    ? await checkOpenDialog(page)
    : nonModalOpen
      ? await checkNonModalDialog(page)
      : await checkDialog(page);
  if (dialog.problem) lines.push(dialog.problem);
  const nav = dialogOpen
    ? { note: 'модалка открыта: навигация за ней закрыта по замыслу', problem: null }
    : await checkNavEnter(page, path);
  if (nav.problem) lines.push(nav.problem);

  writeFileSync(
    join(REPORT_DIR, `${pageSlug(path, entry.slug)}.focus.json`),
    JSON.stringify(
      { path, name, stops, trap, exhausted, dialog: dialog.note, navigation: nav.note },
      null,
      2,
    ),
  );

  const status = lines.length === 0 ? 'ок' : 'ПРОБЛЕМЫ';
  const tail = exhausted ? ` (обход оборван на ${MAX_TABS})` : '';
  summary.push(
    `${name} (${path}): остановок ${stops.length}${tail}, в навигации ${stops.filter((s) => s.inNav).length}, в содержимом ${stops.filter((s) => s.inMain).length}, без кольца ${ringless.length}; ${dialog.note} — ${status}`,
  );
  for (const line of lines) problems.push(`[${name}] ${line}`);
}

await browser.close();

console.log(summary.join('\n'));
if (unverified.length > 0) {
  console.log(`\nНЕ ПРОВЕРЕНО (${unverified.length}):\n  · ${unverified.join('\n  · ')}`);
}
if (problems.length > 0) {
  console.log(`\nПроблемы (${problems.length}):\n  · ${problems.join('\n  · ')}`);
  process.exit(1);
}
// Непроверенный раздел — не «чисто»: обход с дырой не выдаётся за зелёный.
if (unverified.length > 0) {
  console.log('\nПроблем не найдено, но обход неполон.');
  process.exit(1);
}
console.log('\nКлавиатурный обход чист.');
