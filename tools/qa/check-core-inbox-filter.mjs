/**
 * Фильтр и карточки «Входящих» доски ядра (A4–A8) на подменённом ядре: триста записей из
 * `core-inbox-facts-stub.mjs`, ни одного настоящего имени. Проверяет то, что видит человек:
 *  1. значок колонки 300 и строка фильтра;
 *  2. поиск сужает колонку, «Показано N из 300», ключ `inq` в адресе; пауза после пробела его не
 *     съедает (адрес хранит текст обрезанным, поле — как набрано);
 *  3. метка `frontend` оставляет только карточки с ней, счёт исполнителей меняется;
 *  4. «Не назначена» — ровно две записи;
 *  5. «Сбросить» возвращает 300;
 *  6. на карточке исполнитель, служебной метки нет ни на одной, в списке меток она «служебная»;
 *     в окне причина её скрытия написана текстом рядом;
 *  7. причина — по-русски, английская проза только в подсказке, в окне — «Открыть источники»;
 *  8. ссылка «Источник» в окне — цвет акцента и контраст ≥ 4,5 в обеих темах;
 *  9. перезагрузка с ключами адреса возвращает тот же фильтр;
 * 10. колонка «Очередь» не растёт от трёхсот «Входящих»; список «Входящих» прокручивается сам;
 * 11. Tab идёт по строке фильтра по порядку, Escape закрывает список меток с возвратом фокуса;
 * 12. смешанные 870 записей (Jira PROJ/OPS, GitLab group/app, MR на ревью): источник, проект с
 *     каскадом, тип `@defect`, несколько исполнителей, прежний адрес `?inassignee=none`,
 *     перезагрузка, счёт сверен с набором и срок отклика < 150 мс; значок источника
 *     «Jira · PROJ» на плитке и свойства тикета на плитке начатой задачи.
 *
 * Нужен поднятый фронт (`APP_URL`, по умолчанию :8888); ядро подменено целиком. Код выхода ≠ 0 при
 * любом провале. `SHOTS=<папка>` — кадры доски и окна в обеих темах.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { bypassOnboarding } from './bypass-onboarding.mjs';
import {
  INBOX_TOTAL,
  MIXED_TOTAL,
  SERVICE_LABEL,
  UNASSIGNED,
  afterDoc,
  installInboxFacts,
  mixedDoc,
  mixedTally,
} from './core-inbox-facts-stub.mjs';

const BASE = process.env.APP_URL ?? 'http://localhost:8888';
const SHOTS = process.env.SHOTS || '';
const TAG = process.env.SHOT_TAG || 'AFTER';

let bad = 0;
const check = (text, ok, detail = '') => {
  if (!ok) bad += 1;
  console.log(`  ${ok ? '✓' : '✗'} ${text}${!ok && detail ? `\n      ${detail}` : ''}`);
  return ok;
};

const INBOX = '[data-board-columns="all"] [data-board-column="inbox"]';
const inboxCards = (page) => page.locator(`${INBOX} [data-board-card]`);
const inboxCount = (page) =>
  page.locator(INBOX).first().getAttribute('data-board-column-count').then(Number);

/** Контраст WCAG двух цветов `rgb(…)`/`rgba(…)`. */
function contrast(fg, bg) {
  const parse = (c) => (c.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
  const lum = ([r, g, b]) => {
    const ch = (v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
  };
  const [a, b] = [lum(parse(fg)), lum(parse(bg))].sort((x, y) => y - x);
  return (a + 0.05) / (b + 0.05);
}

/** Цвет ссылки, непрозрачный фон под ней и цвет акцента темы — из живой страницы. */
const linkColors = (link) =>
  link.evaluate((a) => {
    let el = a;
    let bg = 'rgba(0, 0, 0, 0)';
    while (el) {
      const c = getComputedStyle(el).backgroundColor;
      if (c && !/rgba\(.*,\s*0\)$/.test(c) && c !== 'transparent') {
        bg = c;
        break;
      }
      el = el.parentElement;
    }
    const probe = document.createElement('span');
    probe.style.color = 'var(--color-accent)';
    document.body.append(probe);
    const accent = getComputedStyle(probe).color;
    probe.remove();
    return { color: getComputedStyle(a).color, bg, accent };
  });

async function setTheme(page, theme) {
  await page.evaluate((t) => {
    document.documentElement.dataset.theme = t;
  }, theme);
  await page.waitForTimeout(150);
}

async function shoot(page, name) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  for (const theme of ['light', 'dark']) {
    await setTheme(page, theme);
    await page.screenshot({ path: join(SHOTS, `${name}-${theme}_${TAG}.png`) });
  }
  await setTheme(page, 'light');
}

async function openBoard(page, query = '') {
  await page.goto(`${BASE}/core?view=board${query}`, { waitUntil: 'domcontentloaded' });
  // С фильтром из адреса колонка может быть пустой — ждётся сама колонка и строка фильтра.
  const ready = query ? `${INBOX}[data-board-column-count]` : `${INBOX} [data-board-card]`;
  await page.locator(ready).first().waitFor({ timeout: 30_000 });
  await page.locator('[data-inbox-filter]').waitFor({ timeout: 10_000 });
}

/** Ждёт, пока счёт колонки «Входящие» станет другим (поиск идёт с паузой в наборе). */
/** Два слова заголовков подмены: «Кнопка сохранения …» есть у части записей `afterDoc()`. */
const SLOW_QUERY = 'Кнопка сохранения';

async function countSettles(page, test) {
  const until = Date.now() + 5_000;
  let n = await inboxCount(page);
  while (!test(n) && Date.now() < until) {
    await page.waitForTimeout(100);
    n = await inboxCount(page);
  }
  return n;
}

/** Открывает список выбора фильтра `name` (`inbox-sources`, …); закрывает его Escape. */
const pickOpen = (page, name) =>
  page.locator(`[data-multi-pick="${name}"] [data-multi-pick-open]`).click();
const pickOption = (page, value) => page.locator(`[data-multi-pick-option="${value}"]`);

/** Выбирает значения в списке `name` и закрывает его. */
async function pick(page, name, values) {
  await pickOpen(page, name);
  for (const value of values) await pickOption(page, value).click();
  await page.keyboard.press('Escape');
}

async function main() {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await bypassOnboarding(page, { theme: 'light' });
    await installInboxFacts(page, afterDoc());

    // 1. Счёт колонки и строка фильтра.
    await openBoard(page);
    check(
      `колонка «Входящие» = ${INBOX_TOTAL}, строка фильтра видна`,
      (await inboxCount(page)) === INBOX_TOTAL &&
        (await page.locator('[data-inbox-filter]').isVisible()),
      `count ${await inboxCount(page)}`,
    );
    await shoot(page, 'board');

    // 2. Поиск по ключу.
    const search = page.locator('[data-inbox-filter-search] input');
    await search.fill('PROJ-1212');
    const narrowed = await countSettles(page, (n) => n < INBOX_TOTAL);
    const status = await page.locator('[data-inbox-filter-count]').textContent();
    check(
      'поиск PROJ-1212 сужает колонку, «Показано N из 300», ключ inq в адресе',
      narrowed === 1 &&
        status === `Показано 1 из ${INBOX_TOTAL}` &&
        new URL(page.url()).searchParams.get('inq') === 'PROJ-1212',
      `count ${narrowed}, status «${status}», url ${page.url()}`,
    );
    check(
      'соседние колонки фильтр не трогает',
      (await page
        .locator('[data-board-columns="all"] [data-board-column="queue"]')
        .getAttribute('data-board-column-count')) === '1',
    );
    await page.locator('[data-inbox-filter-reset]').click();
    await countSettles(page, (n) => n === INBOX_TOTAL);

    // 2б. Пауза после пробела: адрес хранит «Кнопка» без пробела, поле пробел не теряет.
    await search.fill(SLOW_QUERY);
    const fast = await countSettles(page, (n) => n < INBOX_TOTAL);
    await page.locator('[data-inbox-filter-reset]').click();
    await countSettles(page, (n) => n === INBOX_TOTAL);
    const [head, tail] = SLOW_QUERY.split(' ');
    await search.click();
    await search.pressSequentially(`${head} `, { delay: 40 });
    await page.waitForTimeout(800);
    const mid = await search.inputValue();
    await search.pressSequentially(tail, { delay: 40 });
    await page.waitForTimeout(800);
    const slow = await countSettles(page, (n) => n === fast);
    check(
      'пауза после пробела в поиске пробел не съедает: поле, адрес и колонка — как без паузы',
      mid === `${head} ` &&
        (await search.inputValue()) === SLOW_QUERY &&
        new URL(page.url()).searchParams.get('inq') === SLOW_QUERY &&
        fast > 0 &&
        slow === fast,
      `mid «${mid}», field «${await search.inputValue()}», url ${page.url()}, fast ${fast}, slow ${slow}`,
    );
    await page.locator('[data-inbox-filter-reset]').click();
    await countSettles(page, (n) => n === INBOX_TOTAL);

    // 3. Метка frontend.
    await pickOpen(page, 'inbox-assignees');
    const assigneeBefore = await pickOption(page, 'none').textContent();
    await page.keyboard.press('Escape');
    await page.locator('[data-multi-pick="inbox-labels"] [data-multi-pick-open]').click();
    const serviceOption = await page
      .locator(`[data-multi-pick-option="${SERVICE_LABEL}"]`)
      .textContent();
    await page.locator('[data-multi-pick-option="frontend"]').click();
    await page.keyboard.press('Escape');
    const withFrontend = await countSettles(page, (n) => n < INBOX_TOTAL);
    const allFrontend = await inboxCards(page).evaluateAll((cards) =>
      cards.every(
        (c) =>
          c.querySelector('[data-ticket-areas]')?.textContent?.includes('Фронтенд') ||
          c.querySelector('[data-ticket-label="frontend"]'),
      ),
    );
    await pickOpen(page, 'inbox-assignees');
    const assigneeAfter = await pickOption(page, 'none').textContent();
    await page.keyboard.press('Escape');
    check(
      'метка frontend: только карточки с ней (область «Фронтенд»), счёт исполнителей другой',
      withFrontend > 0 &&
        withFrontend < INBOX_TOTAL &&
        allFrontend &&
        // Роутер пишет массив в адрес JSON-строкой: `inlabel=["frontend"]`.
        (new URL(page.url()).searchParams.get('inlabel') ?? '').includes('frontend'),
      `count ${withFrontend}, all frontend ${allFrontend}, url ${page.url()}`,
    );
    check(
      'служебная метка в списке меток помечена «служебная»',
      /служебная/.test(serviceOption ?? ''),
      serviceOption ?? '',
    );
    check('варианты исполнителя пересчитаны', !!assigneeAfter && assigneeAfter !== assigneeBefore);
    await page.locator('[data-inbox-filter-reset]').click();
    await countSettles(page, (n) => n === INBOX_TOTAL);

    // 4. Не назначена.
    await pick(page, 'inbox-assignees', ['none']);
    const unassigned = await countSettles(page, (n) => n < INBOX_TOTAL);
    check(
      `«Не назначена» — ровно ${UNASSIGNED.length} записи`,
      unassigned === UNASSIGNED.length,
      `count ${unassigned}`,
    );

    // 5. Сброс.
    await page.locator('[data-inbox-filter-reset]').click();
    check(
      '«Сбросить» возвращает 300 и снимает ключи адреса',
      (await countSettles(page, (n) => n === INBOX_TOTAL)) === INBOX_TOTAL &&
        !new URL(page.url()).searchParams.has('inassignee'),
      page.url(),
    );

    // 6. Карточка: исполнитель, служебной метки нет.
    const first = inboxCards(page).first();
    const assignee = await first
      .locator('[data-ticket-assignee]')
      .getAttribute('data-ticket-assignee');
    const serviceOnCards = await page
      .locator(`${INBOX} [data-ticket-label="${SERVICE_LABEL}"]`)
      .count();
    check(
      'карточка называет исполнителя, служебной метки нет ни на одной карточке',
      !!assignee &&
        serviceOnCards === 0 &&
        !(await page.locator(INBOX).textContent()).includes(SERVICE_LABEL),
      `assignee «${assignee}», service on cards ${serviceOnCards}`,
    );

    // 7. Причина по-русски, проза — подсказкой.
    const reason = first.locator('[data-board-card-reason]');
    const reasonText = (await reason.textContent()) ?? '';
    const reasonTitle = (await reason.getAttribute('title')) ?? '';
    check(
      'причина на карточке — по-русски, английская проза только в подсказке',
      /Нет локального репозитория для проекта PROJ/.test(reasonText) &&
        !/no local repository/.test(reasonText) &&
        reasonTitle.startsWith('no local repository for PROJ'),
      `text «${reasonText}», title «${reasonTitle}»`,
    );
    check(
      'английской прозы «no local repository» нет в видимом тексте доски',
      !(await page.locator('[data-core-board]').innerText()).includes('no local repository'),
    );

    // 8. Окно карточки: ссылка источника и кнопка к источникам.
    await first.click();
    const modal = page.locator('[data-card-modal]');
    await modal.waitFor({ timeout: 10_000 });
    await shoot(page, 'window');
    const link = modal.locator('[data-card-source-link]');
    for (const theme of ['light', 'dark']) {
      await setTheme(page, theme);
      const c = await linkColors(link);
      const ratio = contrast(c.color, c.bg);
      check(
        `ссылка «Источник» — цвет акцента, контраст ≥ 4,5 (${theme})`,
        c.color === c.accent && ratio >= 4.5,
        `color ${c.color}, accent ${c.accent}, bg ${c.bg}, ratio ${ratio.toFixed(2)}`,
      );
    }
    await setTheme(page, 'light');
    check(
      'окно: строки исполнителя и меток, служебная метка приглушена с причиной',
      (await modal.locator('[data-card-fact="assignee"]').count()) === 1 &&
        ((await modal
          .locator(`[data-card-label="${SERVICE_LABEL}"]`)
          .getAttribute('data-card-label-class')
          .catch(() => 'common')) ?? 'common') !== 'shown',
    );
    const why = modal.locator('[data-card-label-reason]').filter({
      has: page.locator(`[data-card-label="${SERVICE_LABEL}"]`),
    });
    const whyText = (await why.count()) === 1 ? await why.innerText() : '';
    check(
      'окно: почему служебной метки нет на карточке — видимым текстом рядом, не подсказкой',
      (await why.count()) === 1 && (await why.isVisible()) && /не на карточке: /.test(whyText),
      `«${whyText}»`,
    );
    const openSources = modal.locator('[data-card-open-sources]');
    check(
      'окно: у причины «нет репозитория» есть «Открыть источники»',
      (await openSources.count()) === 1,
    );
    if ((await openSources.count()) === 1) {
      await openSources.click();
      await page.waitForTimeout(400);
      check(
        '«Открыть источники» закрывает окно карточки и открывает окно источников',
        (await page.locator('[data-card-modal]').count()) === 0 &&
          (await page.locator('[role="dialog"]').count()) === 1,
      );
      await page.keyboard.press('Escape');
    }

    // 9. Перезагрузка с ключами адреса.
    await openBoard(page, '&inassignee=none&inq=%D0%BA%D0%BD%D0%BE%D0%BF%D0%BA%D0%B0');
    const restored = await inboxCount(page);
    const restoredSearch = await page.locator('[data-inbox-filter-search] input').inputValue();
    const restoredPick = (await page
      .locator('[data-multi-pick="inbox-assignees"] [data-multi-pick-chip="none"]')
      .count())
      ? 'none'
      : '';
    check(
      'перезагрузка с ключами адреса возвращает тот же фильтр',
      restoredSearch === 'кнопка' && restoredPick === 'none' && restored <= UNASSIGNED.length,
      `search «${restoredSearch}», assignee «${restoredPick}», count ${restored}`,
    );
    await openBoard(page, `&inlabel=${encodeURIComponent('["frontend"]')}`);
    const relabeled = await inboxCount(page);
    check(
      'перезагрузка с меткой в адресе: тот же счёт, что при выборе метки, чип метки на месте',
      relabeled === withFrontend &&
        (await page
          .locator('[data-multi-pick="inbox-labels"] [data-multi-pick-chip="frontend"]')
          .count()) === 1,
      `count ${relabeled} vs ${withFrontend}`,
    );

    // 10. Высоты колонок.
    await openBoard(page);
    const heights = await page.evaluate(() => {
      const col = (c) =>
        document.querySelector(`[data-board-columns="all"] [data-board-column="${c}"]`);
      const list = col('inbox')?.querySelector('[data-board-column-list]');
      return {
        queue: col('queue')?.getBoundingClientRect().height ?? 0,
        inbox: col('inbox')?.getBoundingClientRect().height ?? 0,
        listScrolls: list ? list.scrollHeight > list.clientHeight : false,
        vh: window.innerHeight,
      };
    });
    check(
      'колонка «Очередь» не тянется за «Входящими» (< 72vh + шапка), список «Входящих» прокручивается',
      heights.queue < heights.vh * 0.72 + 80 &&
        heights.inbox < heights.vh * 0.72 + 120 &&
        heights.listScrolls,
      JSON.stringify(heights),
    );

    // 11. Клавиатура: Tab идёт по строке фильтра по порядку, Escape закрывает список меток и
    // возвращает фокус на его кнопку. Поиск с текстом — чтобы «Сбросить» был включён.
    await openBoard(page, '&inq=PROJ');
    await page.locator('[data-inbox-filter-search] input').focus();
    const stops = [];
    for (let i = 0; i < 14; i += 1) {
      stops.push(
        await page.evaluate(() => {
          const el = document.activeElement;
          const part = [
            'search',
            'sources',
            'projects',
            'types',
            'assignee',
            'author',
            'labels',
            'areas',
            'reset',
          ].find((p) => el?.closest(`[data-inbox-filter-${p}]`));
          return part ?? el?.tagName.toLowerCase() ?? 'none';
        }),
      );
      if (stops.at(-1) === 'reset') break;
      await page.keyboard.press('Tab');
    }
    // Кнопка очистки поля поиска — тоже остановка поиска; повтор одной части схлопывается.
    const order = stops.filter((s, i) => s !== stops[i - 1]);
    check(
      'Tab: поиск → Источник → Проект → Тип → Исполнитель → Автор → Метки → Область → Сбросить',
      order.join(',') === 'search,sources,projects,types,assignee,author,labels,areas,reset',
      stops.join(','),
    );
    const labelsOpen = page.locator('[data-multi-pick="inbox-labels"] [data-multi-pick-open]');
    await labelsOpen.focus();
    await page.keyboard.press('Enter');
    await page.locator('[data-multi-pick-option]').first().waitFor({ timeout: 5000 });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    const afterEscape = await page.evaluate(() => ({
      open: document.querySelectorAll('[data-multi-pick-option]').length,
      focus: !!document.activeElement?.closest('[data-multi-pick="inbox-labels"]'),
      button: document.activeElement?.hasAttribute('data-multi-pick-open') ?? false,
    }));
    check(
      'Escape закрывает список меток, фокус на кнопке «Выбрать»',
      afterEscape.open === 0 && afterEscape.focus && afterEscape.button,
      JSON.stringify(afterEscape),
    );
    check('страница без ошибок', errors.length === 0, errors.join(' | '));
    await page.close();
    await mixedChecks(browser);
  } finally {
    await browser.close();
  }
  console.log(bad === 0 ? '\nВсё сходится.' : `\nПровалов: ${bad}`);
  process.exit(bad === 0 ? 0 : 1);
}

/**
 * Выбор значения в списке `name` и время, за которое колонка «Входящие» сменила счёт: от щелчка по
 * пункту до первой правки её атрибута счёта.
 */
async function timedPick(page, name, value) {
  await pickOpen(page, name);
  await page.evaluate(() => {
    window.__pick = { t0: 0, t1: 0 };
    document.addEventListener(
      'click',
      (e) => {
        if (e.target instanceof Element && e.target.closest('[data-multi-pick-option]'))
          window.__pick.t0 = performance.now();
      },
      { capture: true, once: true },
    );
    const column = document.querySelector('[data-board-columns="all"] [data-board-column="inbox"]');
    new MutationObserver(() => {
      if (!window.__pick.t1) window.__pick.t1 = performance.now();
    }).observe(column, { attributes: true, attributeFilter: ['data-board-column-count'] });
  });
  await pickOption(page, value).click();
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => window.__pick.t1 > 0, null, { timeout: 5000 }).catch(() => {});
  return page.evaluate(() => (window.__pick.t1 ? window.__pick.t1 - window.__pick.t0 : null));
}

const optionsOf = (page, prefix) => page.locator(`[data-multi-pick-option^="${prefix}"]`).count();

/** 12. Смешанные «Входящие» в масштабе настоящих: счёт сверен с набором, а не с самим фильтром. */
async function mixedChecks(browser) {
  const doc = mixedDoc();
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await bypassOnboarding(page, { theme: 'light' });
  await installInboxFacts(page, doc);
  await openBoard(page);
  check(
    `смешанный набор: колонка «Входящие» = ${MIXED_TOTAL}`,
    (await inboxCount(page)) === MIXED_TOTAL,
    `count ${await inboxCount(page)}`,
  );
  const started = page.locator('[data-board-column="work"] [data-board-card]').first();
  const startedText = (await started.textContent()) ?? '';
  check(
    'плитка начатой задачи: ключ и тип, исполнитель, автор; меток и областей нет',
    startedText.includes('PROJ-3 · Bug') &&
      startedText.includes('Мария Ёлкина') &&
      startedText.includes('от Анна Петрова') &&
      (await started.locator('[data-ticket-labels], [data-ticket-areas]').count()) === 0,
    startedText.slice(0, 120),
  );
  const chips = await page.evaluate(
    () =>
      [...document.querySelectorAll('[data-board-column="inbox"] [data-board-card-source]')]
        .map((el) => [el.getAttribute('data-board-card-source'), el.textContent])
        .filter(([, text]) => /^(Jira|GitLab) · /.test(text ?? '')).length,
  );
  check(
    'значок источника на плитках «Входящих»: «Jira · PROJ», «GitLab · group/app»',
    chips === MIXED_TOTAL,
    `${chips} из ${MIXED_TOTAL}`,
  );
  const reset = async () => {
    await page.locator('[data-inbox-filter-reset]').click();
    await countSettles(page, (n) => n === MIXED_TOTAL);
  };

  // Каскад: без источника проекты обеих систем, с Jira — только Jira.
  await pickOpen(page, 'inbox-projects');
  const withoutSource = {
    jira: await optionsOf(page, 'jira:'),
    gitlab: await optionsOf(page, 'gitlab:'),
    prefixed: /^(Jira|GitLab) · /.test((await pickOption(page, 'jira:PROJ').textContent()) ?? ''),
  };
  await page.keyboard.press('Escape');
  const ms = await timedPick(page, 'inbox-sources', 'jira');
  const jira = await countSettles(page, (n) => n < MIXED_TOTAL);
  await pickOpen(page, 'inbox-projects');
  const withJira = {
    jira: await optionsOf(page, 'jira:'),
    gitlab: await optionsOf(page, 'gitlab:'),
  };
  await page.keyboard.press('Escape');
  check(
    'проекты: без источника — Jira и GitLab с названием системы, с Jira — только Jira (каскад)',
    withoutSource.jira === 2 &&
      withoutSource.gitlab === 1 &&
      withoutSource.prefixed &&
      withJira.jira === 2 &&
      withJira.gitlab === 0,
    JSON.stringify({ withoutSource, withJira }),
  );
  const wantJira = mixedTally(doc, { source: 'jira' });
  check(
    `Источник = Jira: ${wantJira} записей — счёт набора`,
    jira === wantJira,
    `экран ${jira}, набор ${wantJira}`,
  );
  check(
    `отклик на выбор значения на ${MIXED_TOTAL} записях < 150 мс`,
    ms !== null && ms < 150,
    `${ms?.toFixed(0)} мс`,
  );

  await pick(page, 'inbox-types', ['@defect']);
  const defect = await countSettles(page, (n) => n < jira);
  const wantDefect = mixedTally(doc, { source: 'jira', defect: true });
  check(
    `+ Тип «Дефект (тип или метка)»: ${wantDefect} — счёт набора`,
    defect === wantDefect,
    `экран ${defect}, набор ${wantDefect}`,
  );
  await openBoard(page, new URL(page.url()).search.replace(/^\?view=board/, ''));
  check(
    'перезагрузка с адресом: тот же счёт, чипы источника и типа на месте',
    (await inboxCount(page)) === wantDefect &&
      (await page
        .locator('[data-multi-pick="inbox-sources"] [data-multi-pick-chip="jira"]')
        .count()) === 1 &&
      (await page
        .locator('[data-multi-pick="inbox-types"] [data-multi-pick-chip="@defect"]')
        .count()) === 1,
    `count ${await inboxCount(page)} vs ${wantDefect}, ${page.url()}`,
  );
  await reset();

  await pick(page, 'inbox-types', ['@mr']);
  const mr = await countSettles(page, (n) => n < MIXED_TOTAL);
  check(
    `Тип «MR на ревью»: ${mixedTally(doc, { mr: true })} — счёт набора`,
    mr === mixedTally(doc, { mr: true }),
    `экран ${mr}`,
  );
  await reset();
  await pick(page, 'inbox-projects', ['jira:OPS']);
  const ops = await countSettles(page, (n) => n < MIXED_TOTAL);
  check(
    `Проект OPS: ${mixedTally(doc, { project: 'OPS' })} — счёт набора`,
    ops === mixedTally(doc, { project: 'OPS' }),
    `экран ${ops}`,
  );
  await reset();

  // Несколько исполнителей: ИЛИ, вместе с «не назначена».
  const people = [...new Set(doc.board.cards.flatMap((c) => c.ticket?.assignees ?? []))].slice(
    0,
    2,
  );
  await pick(page, 'inbox-assignees', [...people.map((p) => `p:${p}`), 'none']);
  const many = await countSettles(page, (n) => n < MIXED_TOTAL);
  const wantMany = doc.board.cards.filter(
    (c) =>
      c.column === 'inbox' &&
      c.ticket &&
      (c.ticket.assignees.length === 0 || c.ticket.assignees.some((a) => people.includes(a))),
  ).length;
  check(
    `двое исполнителей и «не назначена» — ИЛИ: ${wantMany}`,
    many === wantMany,
    `экран ${many}, набор ${wantMany}`,
  );

  // Прежний адрес: одна строка, не список.
  await openBoard(page, '&inassignee=none');
  const legacy = await inboxCount(page);
  const wantLegacy = doc.board.cards.filter(
    (c) => c.column === 'inbox' && c.ticket && c.ticket.assignees.length === 0,
  ).length;
  check(
    `прежний адрес ?inassignee=none фильтрует: ${wantLegacy}`,
    legacy === wantLegacy && wantLegacy > 0,
    `экран ${legacy}`,
  );
  check('смешанный набор: страница без ошибок', errors.length === 0, errors.join(' | '));
  await page.close();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
