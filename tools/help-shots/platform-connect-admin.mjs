/**
 * Кадры путеводителя «Контур», сторона платформы компании: админка инстанса.
 *
 * Снимает живые экраны стенда — рисованных и «похожих» кадров в справке нет.
 * Ключи в кадре закрываются набором `kit.mjs` ДО снимка, и проверка
 * `tools/qa/check-help-shots.mjs` ищет их в описи того же кадра.
 *
 * Нужен поднятый стенд платформы компании и учётка админа инстанса. Вход — РОВНО ОДИН на весь
 * прогон, оба языка снимаются им: прежде каждый язык был своим запуском и своим входом, то есть
 * два входа на стенд за одну съёмку. Язык меняется в ТОЙ ЖЕ вкладке: админка держит его в
 * `localStorage.i18nextLng` (детектор i18next: хранилище, потом браузер). Второй контекст с
 * переданной сессией не годится — вход в общей куке с ротацией продления, и скопированная пара
 * отправила его на форму входа (10.11.2026). Экран входа снимается до входа, каждый язык своим
 * контекстом. Неудача входа останавливает съёмку, повторов нет (блокировка учётки дороже кадра).
 *
 * Ключ кадра 07 по умолчанию удаляется сразу после снимка. С `PLATFORM_ISSUED_KEY_FILE` ключ
 * последнего языка остаётся живым и ложится в этот файл (вне репозитория; значение не печатается)
 * — его вставляет в мастер съёмка панели, как человек на шаге 12. Сессия админки при этом держится
 * открытой, пока рядом с файлом не появится `<файл>.release`; тогда ключ удаляется ТЕМ ЖЕ входом,
 * а файлы убираются. Второго входа ради уборки нет.
 *
 * Запуск: node tools/help-shots/platform-connect-admin.mjs
 * Переменные: PLATFORM_ADMIN_URL (по умолчанию http://inst.localhost),
 *             PLATFORM_ADMIN_LOGIN, PLATFORM_ADMIN_PASSWORD_FILE — файл с одним паролем или
 *             файл dotenv: тогда PLATFORM_ADMIN_PASSWORD_VAR (и PLATFORM_ADMIN_LOGIN_VAR) —
 *             имена строк в нём. Ни пароль, ни логин из файла не печатаются.
 *             GUIDE_LANGS (по умолчанию `ru,en`), PLATFORM_ISSUED_KEY_FILE,
 *             PLATFORM_KEY_HOLD_MINUTES (сколько ждать `.release`, по умолчанию 180).
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { chromium } from 'playwright';
import { DEFAULT_MASKS, REPO_ROOT, SECRET_PATTERNS, SHOT_LANGS, openScenario } from './kit.mjs';

const BASE = process.env.PLATFORM_ADMIN_URL ?? 'http://inst.localhost';
/**
 * Адрес API в примерах окна «Ключ создан» — домен стенда. Марка в нём заменяется, а сам домен
 * оставался в кадре 07 и в его описи (10.11, `pnpm shots`: «чужой домен»). Закрывается весь
 * адрес до пути; локальный `api.localhost` никого не выдаёт и остаётся.
 */
const API_HOST = String.raw`https?://api\.(?!localhost\b)[A-Za-z0-9.-]+`;
// Пароль — только файлом из переменной: где лежит учётка стенда, репозиторий не знает.
const PASSWORD_FILE = process.env.PLATFORM_ADMIN_PASSWORD_FILE;
if (!PASSWORD_FILE)
  throw new Error('нужна PLATFORM_ADMIN_PASSWORD_FILE: файл с паролем админа стенда');

const LANGS = (process.env.GUIDE_LANGS ?? 'ru,en')
  .split(',')
  .map((lang) => lang.trim())
  .filter((lang) => SHOT_LANGS.includes(lang));
if (!LANGS.length) throw new Error('GUIDE_LANGS: ни одного языка из ru,en');

/** Файл, куда уходит живой ключ для съёмки панели; внутри репозитория — отказ. */
const KEY_FILE = process.env.PLATFORM_ISSUED_KEY_FILE
  ? resolve(process.env.PLATFORM_ISSUED_KEY_FILE)
  : '';
if (KEY_FILE && !relative(REPO_ROOT, KEY_FILE).startsWith('..')) {
  throw new Error('PLATFORM_ISSUED_KEY_FILE внутри репозитория — ключ туда не кладётся');
}
const HOLD_MS = Number(process.env.PLATFORM_KEY_HOLD_MINUTES ?? 180) * 60_000;

/** Строка `ИМЯ=значение` файла dotenv; имени нет — `undefined` (без значения в тексте ошибки). */
function dotenvValue(text, name) {
  const safe = name.replace(/[^A-Za-z0-9_]/g, '');
  return text.match(new RegExp(`^${safe}=(.*)$`, 'm'))?.[1]?.trim() || undefined;
}

function credentials() {
  const text = readFileSync(PASSWORD_FILE, 'utf8');
  const passwordVar = process.env.PLATFORM_ADMIN_PASSWORD_VAR;
  const loginVar = process.env.PLATFORM_ADMIN_LOGIN_VAR;
  const password = passwordVar ? dotenvValue(text, passwordVar) : text.trim();
  if (!password) throw new Error(`в файле пароля нет строки ${passwordVar ?? '(пароль)'}`);
  const login =
    (loginVar && dotenvValue(text, loginVar)) ||
    process.env.PLATFORM_ADMIN_LOGIN ||
    'admin@instance.local';
  return { login, password };
}

/** Имя ключа, который выпускается ради кадра и достаётся панели. */
const keyName = (lang) => (lang === 'en' ? 'AgentDeck · guide' : 'AgentDeck · путеводитель');

/**
 * Колонка ключа в списке: одна она известна по МЕСТУ, а не по виду — там стоит
 * обрезанный ключ («sk-» плюс десяток символов и многоточие), и под общее
 * выражение для целого ключа он не подходит.
 */
const KEY_CELL = 'td:nth-child(2) span, td:nth-child(2) code, td:nth-child(2) div';

/**
 * Колонка названий в списке ключей. Стенд общий: в названиях чужих ключей стоят имена людей и
 * команд (на стенде компании 10.11.2026 — имя владельца и чужое имя), а справка публичная. Кадр
 * про обрезанный ключ, названия ему не нужны — закрываются все.
 */
const NAME_CELL = 'td:nth-child(1) span, td:nth-child(1) div, td:nth-child(1) p';

/** Где админка хранит язык (детектор i18next, `caches: ['localStorage']`). */
const LANGUAGE_KEY = 'i18nextLng';

/** Пункт меню «Дашборд» на языке съёмки: по нему видно, что язык сменился. */
const DASHBOARD = { ru: 'Дашборд', en: 'Dashboard' };

/**
 * Имя вошедшего в боковой панели админки — личные данные человека, а справка публичная: имя
 * (строка над адресом входа) и буква аватара заменяются нейтральными ДО снимка. Имя читается из
 * разметки и нигде не печатается; адрес входа закрывает общий список выражений набора.
 */
async function anonymizeUser(page, login, lang) {
  await page.evaluate(
    ([email, neutral]) => {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let name = '';
      let row = null;
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if ((node.textContent ?? '').trim() !== email) continue;
        const block = node.parentElement?.parentElement?.parentElement;
        const first = block?.firstElementChild;
        if (block && first && !first.contains(node)) {
          name = (first.textContent ?? '').trim();
          row = block.parentElement;
        }
        break;
      }
      if (!name) return;
      const swap = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const initial = name[0];
      while (swap.nextNode()) {
        const node = swap.currentNode;
        const text = node.textContent ?? '';
        if (text.includes(name)) node.textContent = text.replaceAll(name, neutral);
        else if (row?.contains(node) && text.trim() === initial) node.textContent = neutral[0];
      }
    },
    [login, lang === 'en' ? 'Administrator' : 'Администратор'],
  );
}

/** Ключ из окна «Ключ создан» — ДО снимка: снимок закрывает его в разметке навсегда. */
async function readIssuedKey(page) {
  return page.evaluate((source) => {
    const pattern = new RegExp(source, 'g');
    const texts = [
      document.body.innerText,
      ...[...document.querySelectorAll('input, textarea')].map((field) => field.value),
    ];
    const found = texts.flatMap((text) => text.match(pattern) ?? []);
    return found.sort((a, b) => b.length - a.length)[0] ?? '';
  }, SECRET_PATTERNS.key);
}

/** Удалить ключи с этим именем; вернуть, сколько строк с ним осталось. */
async function deleteKeys(page, name) {
  await page.goto(`${BASE}/keys`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const row = page.locator('tr').filter({ hasText: name }).first();
    if ((await row.count()) === 0) break;
    await row.locator('button').last().click();
    await page.waitForTimeout(800);
    await page
      .getByText(/^(Удалить|Delete)$/)
      .first()
      .click();
    await page.waitForTimeout(1000);
    const confirm = page.getByRole('button', { name: /^(Удалить|Delete)/ }).last();
    if (await confirm.count()) await confirm.click();
    await page.waitForTimeout(1800);
  }
  await page.goto(`${BASE}/keys`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  return page.locator('tr').filter({ hasText: name }).count();
}

/** Кадры 02–08 одного языка; возвращает ключ кадра 07, если его велено сохранить. */
async function shootSignedIn(page, lang, login, keep) {
  const scenario = openScenario('platform', 'connect', lang, 'light');
  const name = keyName(lang);
  // После входа в боковой панели стоит имя человека: каждый кадр снимается после замены.
  // Вход один на весь прогон, поэтому упавший кадр не роняет остальные: он называется в конце,
  // его прежний файл остаётся, а повторный запуск ради него стоил бы второго входа.
  const shoot = async (id, options) => {
    try {
      await anonymizeUser(page, login, lang);
      await scenario.shot(page, id, options);
    } catch (error) {
      failed.push(`${id} [${lang}]: ${error.message}`);
      console.log(`  кадр ${id} [${lang}] не снят: ${error.message}`);
    }
  };

  // ── 2. Куда попадаешь ────────────────────────────────────────────────────
  await page.goto(`${BASE}/dashboard`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3000);
  await shoot('02-admin-dashboard', { side: 'platform' });

  // ── 3. Каталог моделей ───────────────────────────────────────────────────
  await page.goto(`${BASE}/models`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  await shoot('03-admin-models', { side: 'platform' });

  // ── 4. Форма модели: заполнена, но НЕ сохраняется ────────────────────────
  // Заполняется и провайдер, и адрес: справка объясняет на этом шаге, почему у
  // локальной модели адрес идёт БЕЗ `/v1`, и кадр с пустым полем и провайдером
  // по умолчанию спорил бы с собственным текстом.
  await page.goto(`${BASE}/models/create`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  await page.fill(
    'input[name="name"]',
    lang === 'en' ? 'Qwen 2.5 0.5B (local)' : 'Qwen 2.5 0.5B (локальная)',
  );
  // Провайдер — не `<select>`, а кнопка с меню (SelectDropdown), и пункты в нём — только
  // провайдеры, настроенные в инстансе. Прежний поиск `select[name=provider]` молча промахивался,
  // и кадр 10.11.2026 вышел с «OpenAI» под текстом про Ollama. Не выбрался — кадра нет.
  const providerPicked = await pickProvider(page, 'Ollama');
  await page.fill('input[name="model_ref"]', 'qwen2.5:0.5b');
  const apiBase = page.locator('input[name="api_base"]');
  if (await apiBase.count()) await apiBase.fill('http://host.docker.internal:11434');
  await page.fill('input[name="max_context_length"]', '32768');
  await page.waitForTimeout(400);
  if (providerPicked) await shoot('04-admin-model-create', { side: 'platform' });
  else failed.push(`04-admin-model-create [${lang}]: провайдера Ollama в инстансе нет`);

  // ── 5. Список ключей: колонки ключа и названия закрываются ───────────────
  await page.goto(`${BASE}/keys`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  await shoot('05-admin-keys', { side: 'platform', mask: [KEY_CELL, NAME_CELL] });

  // ── 6. Форма выпуска ключа ───────────────────────────────────────────────
  // Форма ключа — отдельная страница, как и форма модели: окна здесь нет.
  await page.goto(`${BASE}/keys/create`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  await page.fill('input[name="name"]', name);
  await page.fill('input[name="budget"]', '10');
  await page.fill('input[name="rpm_limit"]', '60');
  await page.fill('input[name="tpm_limit"]', '100000');
  await shoot('06-admin-key-create', { side: 'platform' });

  // ── 7. Ключ показан один раз ─────────────────────────────────────────────
  // В уборку ключ встаёт ДО выпуска: упавшая после него съёмка всё равно его удалит.
  const cleanup = { page, name };
  pending.push(cleanup);
  await page
    .getByRole('button', { name: /^(Создать|Сохранить|Выпустить|Create|Save|Issue)/ })
    .last()
    .click();
  await page.waitForTimeout(3500);
  const issued = keep ? await readIssuedKey(page) : '';
  if (keep && !issued) throw new Error('кадр 07: ключа в окне «Ключ создан» не нашлось');
  await shoot('07-admin-key-issued', {
    side: 'platform',
    maskText: [...DEFAULT_MASKS, API_HOST],
  });

  // ── Уборка: снятый ключ на стенде не нужен ───────────────────────────────
  // Он выпущен ради одного кадра и в кадре закрыт, то есть нигде не сохранён.
  // Оставить его — значит копить мёртвые ключи с каждой пересъёмкой. Сохранённый
  // для панели ключ удаляется позже, тем же входом.
  if (!keep) {
    const left = await deleteKeys(page, name);
    console.log(`  ключ кадра 07 удалён; строк с его именем осталось: ${left}`);
    if (left === 0) pending.splice(pending.indexOf(cleanup), 1);
  }

  // ── 8. Где смотреть расход ───────────────────────────────────────────────
  await page.goto(`${BASE}/usage`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3000);
  await shoot('08-admin-usage', { side: 'platform' });

  // Кадр 01 этого языка снят до входа и уже в описи: чистка «не снятых» его бы стёрла.
  scenario.finish({ keepUnshot: true });
  return issued;
}

/** Выбрать провайдера в меню формы модели; `true` — кнопка меню теперь его и называет. */
async function pickProvider(page, label) {
  const trigger = page.getByRole('button', { name: /^(Провайдер|Provider)/ }).first();
  if (!(await trigger.count())) return false;
  await trigger.click();
  await page.waitForTimeout(500);
  const item = page
    .locator('[role="menuitem"], [role="menuitemradio"], [role="option"]')
    .filter({ hasText: new RegExp(`^\\s*${label}\\s*$`) })
    .first();
  if (!(await item.count())) {
    await page.keyboard.press('Escape');
    return false;
  }
  await item.click();
  await page.waitForTimeout(400);
  return ((await trigger.textContent()) ?? '').includes(label);
}

/**
 * Сменить язык админки в той же вкладке: вход живёт в общей куке вкладки, язык — в хранилище
 * страницы. Сменился ли он, видно по пункту меню «Дашборд».
 */
async function switchLanguage(page, lang) {
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [LANGUAGE_KEY, lang]);
  await page.goto(`${BASE}/dashboard`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3000);
  const nav =
    (await page
      .locator('nav, aside')
      .first()
      .textContent()
      .catch(() => '')) ?? '';
  return nav.includes(DASHBOARD[lang]);
}

/** Держать сессию, пока съёмка панели не отпустит ключ; страницу освежать, чтобы вход не истёк. */
async function holdUntilReleased(page) {
  const release = `${KEY_FILE}.release`;
  const until = Date.now() + HOLD_MS;
  let ticks = 0;
  console.log(`  ключ ждёт съёмку панели; отпустить — файл ${release}`);
  while (!existsSync(release)) {
    if (Date.now() > until) {
      console.log('  срок ожидания вышел — ключ удаляется без съёмки панели');
      return;
    }
    await page.waitForTimeout(15_000);
    ticks += 1;
    // Раз в четыре минуты — переход по странице: SPA освежает вход, и уборка не упрётся в /login.
    if (ticks % 16 === 0) {
      await page.goto(`${BASE}/keys`, { waitUntil: 'domcontentloaded' }).catch(() => null);
    }
  }
}

const browser = await chromium.launch();
/** Выпущенные ключи, ещё стоящие на стенде: `{ page, name }`; уборка в `finally`. */
const pending = [];
/** Кадры, упавшие после входа: печатаются в конце, код выхода 1. */
const failed = [];
try {
  // Язык админки идёт от языка браузера: каждый язык — свой контекст со своей локалью.
  const contextFor = (lang) =>
    browser.newContext({
      viewport: { width: 1280, height: 820 },
      locale: lang === 'en' ? 'en-US' : 'ru-RU',
    });

  // ── 1. Вход: экран до входа — на каждом языке, сам вход — один ────────────
  for (const lang of LANGS) {
    const context = await contextFor(lang);
    const page = await context.newPage();
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2500);
    const scenario = openScenario('platform', 'connect', lang, 'light');
    // Остальные кадры этого языка снимает следующий проход: опись дописывается, а не чистится.
    await scenario.shot(page, '01-admin-login', { side: 'platform' });
    scenario.finish({ keepUnshot: true });
    await context.close();
  }

  const { login, password } = credentials();
  const first = await contextFor(LANGS[0]);
  const page = await first.newPage();
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  await page.fill('input[name="email"]', login);
  await page.fill('input[name="password"]', password);
  await page.getByRole('button', { name: /^(Войти|Sign in)$/ }).click();
  await page.waitForTimeout(4000);
  if (page.url().includes('/login')) {
    throw new Error('вход не удался — останавливаюсь, повтора не будет');
  }
  let held = false;
  for (const [index, lang] of LANGS.entries()) {
    // Первый язык — язык контекста входа; следующий меняется в той же вкладке.
    if (!(await switchLanguage(page, lang))) {
      throw new Error(`админка не перешла на язык ${lang} — кадры этого языка не сняты`);
    }
    const keep = Boolean(KEY_FILE) && index === LANGS.length - 1;
    const issued = await shootSignedIn(page, lang, login, keep);
    if (keep) {
      writeFileSync(KEY_FILE, `${issued}\n`, { encoding: 'utf8', mode: 0o600 });
      held = true;
    }
  }

  if (held) await holdUntilReleased(page);
} finally {
  for (const { page, name } of pending) {
    const left = await deleteKeys(page, name).catch((error) => {
      console.log(`  ключ «${name}» НЕ удалён: ${error.message}`);
      return -1;
    });
    console.log(`  ключ «${name}» удалён; строк с его именем осталось: ${left}`);
  }
  if (KEY_FILE) {
    rmSync(KEY_FILE, { force: true });
    rmSync(`${KEY_FILE}.release`, { force: true });
  }
  await browser.close();
}
if (failed.length) {
  console.log(`не сняты (${failed.length}):\n  ${failed.join('\n  ')}`);
  process.exitCode = 1;
}
