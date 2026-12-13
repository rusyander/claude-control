/**
 * Выбор карточек доски и массовые ходы — настоящий интерфейс на подмене ядра (`core-inbox-facts-stub`),
 * 870 смешанных записей «Входящих» и задачи остальных колонок.
 *
 *  1. Ctrl-щелчок по плитке выбирает её и НЕ открывает окно; обычный щелчок открывает окно;
 *  2. Shift-щелчок выбирает диапазон от последней выбранной по порядку колонки;
 *  3. у задачи чекбокса нет, Ctrl-щелчок по ней открывает окно, как всякий щелчок;
 *  4. «Выбрать все» колонки; снятие одной плитки из 870 — быстрее 100 мс;
 *  5. фильтр сужает «Входящие» — скрытое выпадает из выбора; Escape снимает выбор;
 *  6. с клавиатуры: Space на чекбоксе переключает, Shift+Space — диапазон;
 *  7. массовый ход: по ходу на карточку, у каждого свежее число страницы и свой ключ повтора,
 *     «В работу» в обратном порядке, счёт «N из M», отказ двум из 14 и «Повторить», подтверждение
 *     выше 20, «Остановить», «Объединить в одну задачу» с пределом;
 *  8. перетаскивание на «Очередь» и «Отклонить»; «Работа» ход не принимает и говорит почему.
 *
 * Нужен поднятый фронт (`APP_URL`, по умолчанию :8888). Код выхода ≠ 0 при любом провале.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { bypassOnboarding } from './bypass-onboarding.mjs';
import { MIXED_TOTAL, installInboxFacts, mixedDoc, mixedTally } from './core-inbox-facts-stub.mjs';

const mixedTallyJira = (doc) => mixedTally(doc, { source: 'jira' });

const BASE = process.env.APP_URL ?? 'http://localhost:8888';
/** `SHOTS=<папка>` — кадр доски с выбранными карточками. */
const SHOTS = process.env.SHOTS || '';

let bad = 0;
const check = (text, ok, detail = '') => {
  if (!ok) bad += 1;
  console.log(`  ${ok ? '✓' : '✗'} ${text}${!ok && detail ? `\n      ${detail}` : ''}`);
  return ok;
};

const INBOX = '[data-board-columns="all"] [data-board-column="inbox"]';
const tile = (page, n) => page.locator(`${INBOX} [data-board-card]`).nth(n);
const wrap = (page, n) => page.locator(`${INBOX} [data-board-card-wrap]`).nth(n);
const selectedCount = (page) =>
  page
    .locator('[data-board-bulk-count]')
    .first()
    .getAttribute('data-board-bulk-count')
    .then(Number);
const barCount = async (page) =>
  (await page.locator('[data-board-bulk-count]').count()) === 0 ? 0 : selectedCount(page);
const marked = (page) => page.locator('[data-board-card-selected]').count();
const windowOpen = (page) =>
  page
    .locator('[role="dialog"]')
    .count()
    .then((n) => n > 0);

async function openBoard(page, query = '') {
  // `?view=board` уже в адресе; `query` дописывает ключи (фильтр, подготовленный выбор).
  await page.goto(`${BASE}/core?view=board${query}`, { waitUntil: 'domcontentloaded' });
  await page.locator(`${INBOX} [data-board-card]`).first().waitFor({ timeout: 30_000 });
}

/** Щелчок с клавишей-модификатором, без перехода по умолчанию. */
async function clickWith(page, locator, modifiers) {
  await locator.scrollIntoViewIfNeeded();
  await locator.click({ modifiers });
}

async function selectionChecks(browser) {
  const doc = mixedDoc();
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await bypassOnboarding(page, { theme: 'light' });
  await installInboxFacts(page, doc);
  await openBoard(page);

  // 1. Ctrl-щелчок выбирает, не открывая окно.
  await clickWith(page, tile(page, 1), ['Control']);
  check(
    'Ctrl-щелчок: плитка выбрана, окно не открылось, в полосе «Выбрано: 1»',
    (await barCount(page)) === 1 &&
      (await wrap(page, 1).getAttribute('data-board-card-selected')) === 'true' &&
      !(await windowOpen(page)),
    `bar ${await barCount(page)}, окно ${await windowOpen(page)}`,
  );
  check(
    'у выбранной плитки чекбокс отмечен и назван её названием',
    (await wrap(page, 1).locator('input[type="checkbox"]').isChecked()) &&
      /^Выбрать «.+»$/.test(
        (await wrap(page, 1).locator('input[type="checkbox"]').getAttribute('aria-label')) ?? '',
      ),
  );
  check(
    'область объявления говорит «Выбрано: 1» вежливо',
    (await page
      .locator('[role="status"][aria-live="polite"]')
      .filter({ hasText: 'Выбрано: 1' })
      .count()) >= 1,
  );

  // 2. Обычный щелчок открывает окно; выбор после Escape остаётся.
  await tile(page, 0).click();
  await page.locator('[role="dialog"]').first().waitFor({ timeout: 5_000 });
  await page.keyboard.press('Escape');
  await page.locator('[role="dialog"]').first().waitFor({ state: 'detached', timeout: 5_000 });
  check(
    'обычный щелчок открыл окно; после его закрытия выбор остался',
    (await barCount(page)) === 1,
  );

  // 3. Shift — диапазон от последней выбранной (плитка 1) по порядку колонки.
  await clickWith(page, tile(page, 4), ['Shift']);
  check(
    'Shift-щелчок по четвёртой плитке: выбраны плитки 1–4',
    (await barCount(page)) === 4 && (await marked(page)) === 4,
    `bar ${await barCount(page)}, помечено ${await marked(page)}`,
  );
  if (SHOTS) {
    mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({
      path: join(SHOTS, `05-selection_${process.env.SHOT_TAG || 'AFTER'}.png`),
    });
  }
  await clickWith(page, tile(page, 2), ['Control']);
  check('Ctrl-щелчок по выбранной снимает её', (await barCount(page)) === 3);

  // 4. Задача: чекбокса нет, Ctrl-щелчок открывает окно.
  const task = page.locator('[data-board-column="work"] [data-board-card-wrap]').first();
  check(
    'у задачи в «Работе» чекбокса нет',
    (await task.locator('input[type="checkbox"]').count()) === 0,
  );
  await task.locator('[data-board-card]').click({ modifiers: ['Control'] });
  await page.locator('[role="dialog"]').first().waitFor({ timeout: 5_000 });
  check('Ctrl-щелчок по задаче открывает окно и не меняет выбор', (await barCount(page)) === 3);
  await page.keyboard.press('Escape');
  await page.locator('[role="dialog"]').first().waitFor({ state: 'detached', timeout: 5_000 });

  // 5. «Выбрать все» и быстрое снятие одной из 870.
  await page.locator('[data-board-column-select-all="inbox"]').click();
  await page.waitForFunction(
    (n) =>
      document.querySelector('[data-board-bulk-count]')?.getAttribute('data-board-bulk-count') ===
      String(n),
    MIXED_TOTAL,
  );
  check(
    `«Выбрать все (${MIXED_TOTAL})»: в полосе ${MIXED_TOTAL}`,
    (await barCount(page)) === MIXED_TOTAL,
  );
  await page.evaluate(() => {
    window.__sel = { t0: 0, t1: 0 };
    document.addEventListener('click', () => (window.__sel.t0 = performance.now()), {
      capture: true,
      once: true,
    });
    new MutationObserver(() => {
      if (!window.__sel.t1) window.__sel.t1 = performance.now();
    }).observe(document.body, {
      attributes: true,
      subtree: true,
      attributeFilter: ['data-board-bulk-count'],
    });
  });
  const removed = await tile(page, 7).getAttribute('data-board-card');
  await clickWith(page, tile(page, 7), ['Control']);
  await page.waitForFunction(() => window.__sel.t1 > 0);
  const ms = await page.evaluate(() => window.__sel.t1 - window.__sel.t0);
  check(
    `снять одну плитку из ${MIXED_TOTAL}: ${MIXED_TOTAL - 1} в полосе, отклик < 100 мс`,
    (await barCount(page)) === MIXED_TOTAL - 1 && ms < 100,
    `${ms.toFixed(0)} мс`,
  );

  // 6. Фильтр сужает «Входящие»: скрытое выпадает из выбора.
  await page.locator('[data-multi-pick="inbox-sources"] [data-multi-pick-open]').click();
  await page.locator('[data-multi-pick-option="jira"]').click();
  await page.keyboard.press('Escape');
  const jira = doc.board.cards.filter(
    (c) => c.column === 'inbox' && c.source?.kind === 'tracker' && c.id !== removed,
  ).length;
  await page
    .waitForFunction(
      (n) =>
        document.querySelector('[data-board-bulk-count]')?.getAttribute('data-board-bulk-count') ===
        String(n),
      jira,
      { timeout: 5_000 },
    )
    .catch(() => {});
  check(
    `фильтр «Источник = Jira»: выбор сузился до видимых (${jira})`,
    (await barCount(page)) === jira,
    `в полосе ${await barCount(page)}`,
  );

  // 7. Escape снимает выбор (фокус не в списке и не в окне).
  await page.locator('body').click({ position: { x: 2, y: 2 } });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(150);
  check(
    'Escape снимает выбор: полосы нет, плиток помечено 0',
    (await barCount(page)) === 0 && (await marked(page)) === 0,
  );
  await page.locator('[data-inbox-filter-reset]').click();
  await page
    .locator(`${INBOX}[data-board-column-count="${MIXED_TOTAL}"]`)
    .waitFor({ timeout: 10_000 });

  // 8. Клавиатура: Space на чекбоксе, Shift+Space — диапазон.
  await wrap(page, 2).locator('input[type="checkbox"]').focus();
  await page.keyboard.press('Space');
  check('Space на чекбоксе выбирает плитку', (await barCount(page)) === 1);
  await wrap(page, 5).locator('input[type="checkbox"]').focus();
  await page.keyboard.press('Shift+Space');
  check(
    'Shift+Space на другом чекбоксе: выбраны плитки 2–5',
    (await barCount(page)) === 4,
    `в полосе ${await barCount(page)}`,
  );
  await page.locator('[data-board-bulk-clear]').click();
  check('«Снять выбор» очищает выбор', (await barCount(page)) === 0);

  check('ошибок страницы нет', errors.length === 0, errors.join(' | '));
  await page.close();
}

// ---- S5: массовые ходы и перетаскивание ----------------------------------------------------

const REFUSAL = 'move queue is not allowed from started';

/**
 * Страница с подменой ядра, которая записывает ход разговора: число страницы и ход идут в один
 * журнал в порядке времени, чтобы судить «число перед каждым ходом свежее и своё».
 * `ctl.refuse` — id, которым ядро отказывает; `ctl.delayMs` — пауза перед ответом на ход.
 */
async function freshBoard(browser, total = 120, query = '') {
  const doc = mixedDoc(total);
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await bypassOnboarding(page, { theme: 'light' });
  const state = await installInboxFacts(page, doc);
  const log = [];
  const ctl = { refuse: new Set(), delayMs: 0 };
  let issued = 0;
  await page.route(/\/api\/core\/nonce(\?|$)/, (route) => {
    issued += 1;
    const nonce = `qa-n${issued}`;
    log.push({
      kind: 'nonce',
      nonce,
      page: new URL(route.request().url()).searchParams.get('page'),
    });
    return route.fulfill({ json: { nonce, expiresAt: Date.now() + 60_000 } });
  });
  await page.route(/\/api\/core\/board\/move(\?|$)/, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    const body = route.request().postDataJSON();
    log.push({ kind: 'move', body });
    if (ctl.delayMs) await new Promise((r) => setTimeout(r, ctl.delayMs));
    if (ctl.refuse.has(body.entryId)) {
      return route.fulfill({
        status: 409,
        json: {
          error: 'Ход доски не разрешён',
          code: 'move-not-allowed',
          allowed: ['restore'],
          reason: REFUSAL,
        },
      });
    }
    return route.fallback();
  });
  await openBoard(page, query);
  const moves = () => log.filter((e) => e.kind === 'move').map((e) => e.body);
  return { page, doc, state, log, ctl, errors, moves };
}

/** Выбрать плитки `from..to` «Входящих»: Ctrl-щелчок по первой, Shift-щелчок по последней. */
async function selectRange(page, from, to) {
  await clickWith(page, tile(page, from), ['Control']);
  if (to > from) await clickWith(page, tile(page, to), ['Shift']);
}

const shownIds = (page, from, to) =>
  page
    .locator(`${INBOX} [data-board-card]`)
    .evaluateAll(
      (els, [a, b]) => els.slice(a, b + 1).map((el) => el.getAttribute('data-board-card')),
      [from, to],
    );

const runDone = (page) => page.locator('[data-board-bulk-run="done"]').waitFor({ timeout: 30_000 });
const progressText = (page) => page.locator('[data-board-bulk-progress]').first().innerText();

/** Число перед каждым ходом свежее: журнал идёт парами «число, ход», ход несёт то число. */
function pairedFresh(log) {
  const moves = log.filter((e) => e.kind === 'move');
  const sequence = log.filter((e) => e.kind === 'nonce' || e.kind === 'move');
  const tail = sequence.slice(-2 * moves.length);
  return (
    tail.length === 2 * moves.length &&
    tail.every((e, i) =>
      i % 2 === 0
        ? e.kind === 'nonce'
        : e.kind === 'move' && e.body.proof.nonce === tail[i - 1].nonce,
    )
  );
}

/** Тянуть плитку мышью до цели; `hold` вызывается над целью до отпускания. */
async function drag(page, from, target, hold) {
  await from.scrollIntoViewIfNeeded();
  const a = await from.boundingBox();
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(a.x + a.width / 2 + 12, a.y + a.height / 2 + 12, { steps: 4 });
  const t = await target.boundingBox();
  await page.mouse.move(t.x + t.width / 2, t.y + 60, { steps: 12 });
  if (hold) await hold();
  await page.mouse.up();
}

async function bulkMoveChecks(browser) {
  console.log('Массовый ход');
  // A. 14 карточек «В очередь»: по ходу на карточку, у каждого своё число и свой ключ повтора.
  {
    const b = await freshBoard(browser);
    const { page } = b;
    const ids = await shownIds(page, 0, 13);
    await selectRange(page, 0, 13);
    check('выбрано 14', (await barCount(page)) === 14);
    check(
      'кнопка хода называет все 14: «В очередь (14)»',
      (await page.locator('[data-board-bulk-move="queue"]').innerText()).includes('(14)'),
    );
    await page.locator('[data-board-bulk-move="queue"]').click();
    await runDone(page);
    const sent = b.moves();
    check(
      'ровно 14 ходов «queue», по порядку показа',
      sent.length === 14 &&
        sent.every((m) => m.to === 'queue') &&
        sent.map((m) => m.entryId).join() === ids.join(),
      `ходов ${sent.length}: ${sent.map((m) => m.entryId).join()}`,
    );
    check('14 разных ключей повтора', new Set(sent.map((m) => m.cmdId)).size === 14);
    check(
      '14 разных чисел страницы: перед каждым ходом число из ядра, ход несёт именно его',
      pairedFresh(b.log) && new Set(sent.map((m) => m.proof.nonce)).size === 14,
    );
    check(
      'итог «Перемещено 14»',
      (await progressText(page)).trim() === 'Перемещено 14',
      await progressText(page),
    );
    await page
      .waitForFunction(
        () =>
          document
            .querySelector('[data-board-column="queue"]')
            ?.getAttribute('data-board-column-count') === '15',
        null,
        { timeout: 15_000 },
      )
      .catch(() => {});
    check(
      'доска перечитана: в «Очереди» 15, во «Входящих» на 14 меньше',
      (await page
        .locator('[data-board-column="queue"]')
        .first()
        .getAttribute('data-board-column-count')) === '15' &&
        (await page.locator(INBOX).getAttribute('data-board-column-count')) === '106',
    );
    check('после полного успеха выбор снят', (await barCount(page)) === 0);
    check('ошибок страницы нет', b.errors.length === 0, b.errors.join(' | '));
    await page.close();
  }

  // B. «В работу»: порядок обратный, первая из показанных оказывается в голове.
  {
    const b = await freshBoard(browser);
    const { page } = b;
    const ids = await shownIds(page, 0, 2);
    await selectRange(page, 0, 2);
    await page.locator('[data-board-bulk-move="work"]').click();
    await runDone(page);
    check(
      '«В работу»: ходы идут в обратном порядке показа',
      b
        .moves()
        .map((m) => m.entryId)
        .join() === [...ids].reverse().join(),
      b
        .moves()
        .map((m) => m.entryId)
        .join(),
    );
    await page.close();
  }

  // C. Часть карточек ход не делает: счёт «N из M», карточка в нужной колонке не двигается.
  {
    const b = await freshBoard(browser);
    const { page } = b;
    await selectRange(page, 0, 1);
    await clickWith(page, page.locator('[data-board-column="queue"] [data-board-card]').first(), [
      'Control',
    ]);
    const queueLabel = await page.locator('[data-board-bulk-move="queue"]').innerText();
    check(
      '«В очередь (2 из 3)»: карточка, уже стоящая в «Очереди», не считается',
      /\(2 из 3\)/.test(queueLabel),
      queueLabel,
    );
    await page.locator('[data-board-bulk-move="queue"]').click();
    await runDone(page);
    check('ушло 2 хода, не 3', b.moves().length === 2, String(b.moves().length));
    check(
      'под итогом названо, сколько карточек осталось без этого хода',
      (await page.locator('[data-board-bulk-skipped]').innerText()).includes('1'),
    );
    await page.close();
  }

  // D. Отказ двум из 14: итог «Перемещено 12, отказано 2», причины словами панели, повтор.
  {
    const b = await freshBoard(browser);
    const { page } = b;
    const ids = await shownIds(page, 0, 13);
    b.ctl.refuse = new Set([ids[3], ids[9]]);
    await selectRange(page, 0, 13);
    await page.locator('[data-board-bulk-move="queue"]').click();
    await runDone(page);
    check(
      'ядру ушли все 14 ходов, отказ не обрывает очередь',
      b.moves().length === 14,
      String(b.moves().length),
    );
    check(
      'итог «Перемещено 12, отказано 2»',
      (await progressText(page)).trim() === 'Перемещено 12, отказано 2',
      await progressText(page),
    );
    check('выбор остался на двух отказанных', (await barCount(page)) === 2);
    await page.locator('[data-board-bulk-refusals] summary').click();
    const lines = await page.locator('[data-board-bulk-refusal]').allInnerTexts();
    check(
      'две строки отказа: название, причина словами панели, проза ядра подсказкой',
      lines.length === 2 &&
        lines.every((l) => /отсюда не делается/.test(l)) &&
        (await page.locator('[data-board-bulk-refusal]').first().getAttribute('title')) === REFUSAL,
      lines.join(' | '),
    );
    if (SHOTS) {
      await page.screenshot({
        path: join(SHOTS, `06-bulk-run_${process.env.SHOT_TAG || 'AFTER'}.png`),
      });
    }
    const refusedKeys = b
      .moves()
      .filter((m) => b.ctl.refuse.has(m.entryId))
      .map((m) => m.cmdId);
    b.ctl.refuse = new Set();
    const before = b.moves().length;
    await page.locator('[data-board-bulk-retry]').click();
    await page.waitForFunction(() =>
      /Перемещено 2/.test(document.querySelector('[data-board-bulk-progress]')?.textContent ?? ''),
    );
    const again = b.moves().slice(before);
    check(
      '«Повторить (2)»: ушли ровно две отказанные, с новыми ключами повтора',
      again.length === 2 &&
        again.every((m) => !refusedKeys.includes(m.cmdId)) &&
        new Set(again.map((m) => m.cmdId)).size === 2,
      again.map((m) => m.cmdId).join(),
    );
    await page.locator('[data-board-bulk-dismiss]').click();
    check(
      '«Закрыть» убирает строку итога',
      (await page.locator('[data-board-bulk-run]').count()) === 0,
    );
    await page.close();
  }

  // E. Больше 20 карточек — подтверждение, отмена не шлёт ничего.
  {
    const b = await freshBoard(browser);
    const { page } = b;
    await selectRange(page, 0, 24);
    await page.locator('[data-board-bulk-move="queue"]').click();
    const dialog = page.locator('[role="dialog"]').filter({ hasText: 'Подтвердите массовый ход' });
    await dialog.waitFor({ timeout: 5_000 });
    check(
      'выше 20 карточек — окно подтверждения, ни одного хода пока не ушло',
      b.moves().length === 0 && (await dialog.innerText()).includes('карточек — 25'),
      await dialog.innerText(),
    );
    await dialog.getByRole('button', { name: 'Отмена' }).click();
    await dialog.waitFor({ state: 'detached' });
    check(
      '«Отмена»: ходов нет, выбор цел',
      b.moves().length === 0 && (await barCount(page)) === 25,
    );
    await page.locator('[data-board-bulk-move="queue"]').click();
    await dialog.waitFor({ timeout: 5_000 });
    await dialog.getByRole('button', { name: 'Переместить' }).click();
    await runDone(page);
    check(
      'после подтверждения ушли все 25',
      b.moves().length === 25 && pairedFresh(b.log),
      String(b.moves().length),
    );
    await page.locator('[data-board-bulk-dismiss]').click();
    await selectRange(page, 0, 19);
    await page.locator('[data-board-bulk-move="queue"]').click();
    await runDone(page);
    check(
      'ровно 20 карточек идут без вопроса',
      (await page.locator('[role="dialog"]').count()) === 0 && b.moves().length === 45,
      String(b.moves().length),
    );
    await page.close();
  }

  // F. «Остановить» между ходами: остальным ходы не уходят.
  {
    const b = await freshBoard(browser);
    const { page } = b;
    b.ctl.delayMs = 250;
    await selectRange(page, 0, 9);
    await page.locator('[data-board-bulk-move="queue"]').click();
    await page.locator('[data-board-bulk-stop]').click();
    await runDone(page);
    const text = (await progressText(page)).trim();
    const sent = b.moves().length;
    const m = /^Перемещено (\d+), осталось (\d+)$/.exec(text);
    check(
      `остановка: ушло ${sent} из 10, итог «${text}», остальные не отправлены`,
      sent >= 1 && sent < 10 && m && Number(m[1]) === sent && Number(m[1]) + Number(m[2]) === 10,
    );
    check('выбор остался на неотправленных', (await barCount(page)) === 10 - sent);
    await page.close();
  }

  // G. «Объединить в одну задачу».
  {
    const b = await freshBoard(browser);
    const { page } = b;
    const ids = await shownIds(page, 0, 2);
    await selectRange(page, 0, 2);
    await page.locator('[data-board-bulk-merge="ok"]').click();
    await page.locator('[data-board-bulk-merge-result="done"]').waitFor({ timeout: 10_000 });
    const sent = b.moves();
    check(
      'один ход merge: цель — первая показанная, остальные в entryIds',
      sent.length === 1 &&
        sent[0].to === 'merge' &&
        sent[0].entryId === ids[0] &&
        sent[0].entryIds.join() === ids.slice(1).join(),
      JSON.stringify(sent),
    );
    check('после слияния выбор снят', (await barCount(page)) === 0);
    await selectRange(page, 0, 16);
    check(
      'выбрано 17 — «Объединить» выключена с причиной',
      (await page.locator('[data-board-bulk-merge="many"]').isDisabled()) &&
        /не больше 16/.test(
          (await page.locator('[data-board-bulk-merge="many"]').getAttribute('title')) ?? '',
        ),
    );
    await page.locator('[data-board-bulk-clear]').click();
    await clickWith(page, tile(page, 0), ['Control']);
    check(
      'одна запись — «Объединить» выключена',
      await page.locator('[data-board-bulk-merge="few"]').isDisabled(),
    );
    await page.locator('[data-board-bulk-clear]').click();
    b.state.board.mergeRefusal = true;
    await selectRange(page, 0, 1);
    await page.locator('[data-board-bulk-merge="ok"]').click();
    await page.locator('[data-board-bulk-merge-result="refused"]').waitFor({ timeout: 10_000 });
    check(
      'отказ ядра при слиянии: строка «Объединение не принято: …», выбор остаётся',
      /Объединение не принято/.test(
        await page.locator('[data-board-bulk-merge-result]').innerText(),
      ) && (await barCount(page)) === 2,
    );
    await page.close();
  }
}

/** H. «Сделать группой» (P231): по ходу `group` на карточку, якорь — первая показанная запись. */
async function groupChecks(browser) {
  console.log('Сделать группой');
  {
    const b = await freshBoard(browser);
    const { page } = b;
    const ids = await shownIds(page, 0, 3);
    await selectRange(page, 0, 3);
    check(
      'выбрано 4 записи: «Сделать группой» включена, в подсказке — якорь',
      !(await page.locator('[data-board-bulk-group="ok"]').isDisabled()) &&
        /Остальные присоединятся/.test(
          (await page.locator('[data-board-bulk-group="ok"]').getAttribute('title')) ?? '',
        ),
    );
    await page.locator('[data-board-bulk-group="ok"]').click();
    await runDone(page);
    const sent = b.moves();
    check(
      '3 хода group на якоре: у каждого одна присоединяемая запись, свой ключ и своё число',
      sent.length === 3 &&
        sent.every(
          (m, i) => m.to === 'group' && m.entryId === ids[0] && m.entryIds.join() === ids[i + 1],
        ) &&
        new Set(sent.map((m) => m.cmdId)).size === 3 &&
        pairedFresh(b.log),
      JSON.stringify(sent.map((m) => [m.entryId, m.to, m.entryIds])),
    );
    check(
      'итог «Связано 3», выбор снят',
      (await progressText(page)).trim() === 'Связано 3' && (await barCount(page)) === 0,
      await progressText(page),
    );
    await page.close();
  }
  {
    const b = await freshBoard(browser);
    const { page } = b;
    await clickWith(page, tile(page, 0), ['Control']);
    check(
      'одна запись — «Сделать группой» выключена с причиной',
      (await page.locator('[data-board-bulk-group="few"]').isDisabled()) &&
        /не меньше двух/.test(
          (await page.locator('[data-board-bulk-group="few"]').getAttribute('title')) ?? '',
        ),
    );
    await page.locator('[data-board-bulk-clear]').click();
    // Отказ ядра по одной записи: итог «Связано 1, отказано 1», выбор остаётся на отказанной.
    const ids = await shownIds(page, 0, 2);
    b.ctl.refuse.add(ids[0]);
    await selectRange(page, 0, 2);
    await page.locator('[data-board-bulk-group="ok"]').click();
    await runDone(page);
    check(
      'якорь отказан: итог «Связано 0, отказано 2»',
      /^Связано 0, отказано 2$/.test((await progressText(page)).trim()),
      await progressText(page),
    );
    check(
      '«Повторить (2)» есть, выбор остался на двух',
      (await page.locator('[data-board-bulk-retry]').innerText()).includes('(2)') &&
        (await barCount(page)) === 2,
    );
    await page.close();
  }
}

async function dragChecks(browser) {
  console.log('Перетаскивание');
  // H. Три выбранные карточки на «Очередь»: тянут одну из выбранных — уходят все.
  {
    const b = await freshBoard(browser);
    const { page } = b;
    const ids = await shownIds(page, 0, 2);
    await selectRange(page, 0, 2);
    check(
      'выбранная плитка — перетаскиваемая',
      (await wrap(page, 0).getAttribute('draggable')) === 'true',
    );
    await drag(
      page,
      tile(page, 1),
      page.locator('[data-board-column="queue"]').first(),
      async () => {
        check(
          'над «Очередью» колонка названа приёмником',
          (await page.locator('[data-board-drop="queue"]').count()) === 1,
        );
      },
    );
    await runDone(page);
    check(
      'бросок трёх выбранных на «Очередь»: три хода «queue» по порядку показа',
      b.moves().length === 3 &&
        b.moves().every((m) => m.to === 'queue') &&
        b
          .moves()
          .map((m) => m.entryId)
          .join() === ids.join(),
      b
        .moves()
        .map((m) => m.entryId)
        .join(),
    );
    check('число перед каждым ходом своё', pairedFresh(b.log));
    await page.close();
  }

  // I. Невыбранную карточку тянут одну; выбор не меняется.
  {
    const b = await freshBoard(browser);
    const { page } = b;
    await selectRange(page, 0, 2);
    const lone = (await shownIds(page, 10, 10))[0];
    await drag(page, tile(page, 10), page.locator('[data-board-column="queue"]').first());
    await runDone(page);
    check(
      'тянут невыбранную: уходит она одна, выбор из трёх цел',
      b.moves().length === 1 && b.moves()[0].entryId === lone && (await barCount(page)) === 3,
      b
        .moves()
        .map((m) => m.entryId)
        .join(),
    );
    await page.close();
  }

  // J. Колонка, которую ведёт журнал, ход не принимает и говорит почему.
  {
    const b = await freshBoard(browser);
    const { page } = b;
    await selectRange(page, 0, 2);
    const work = page.locator('[data-board-column="work"]').first();
    await drag(page, tile(page, 0), work, async () => {
      check(
        'во время перетаскивания «Работа» пишет: «Сюда нельзя: колонку ведёт журнал задачи»',
        (await work.locator('[data-board-no-drop]').innerText()).includes(
          'Сюда нельзя: колонку ведёт журнал задачи',
        ) && (await work.getAttribute('data-board-drop')) === null,
      );
      if (SHOTS) {
        await page.screenshot({
          path: join(SHOTS, `07-drag_${process.env.SHOT_TAG || 'AFTER'}.png`),
        });
      }
    });
    await page.waitForTimeout(400);
    check('бросок на «Работу»: ни одного хода', b.moves().length === 0, String(b.moves().length));
    check('после броска подписи нет', (await page.locator('[data-board-no-drop]').count()) === 0);
    await page.close();
  }

  // K. Полоса «Отклонить» есть только пока тянут.
  {
    const b = await freshBoard(browser);
    const { page } = b;
    await selectRange(page, 0, 1);
    check(
      'без перетаскивания полосы «Отклонить» нет',
      (await page.locator('[data-board-drop="rejected"]').count()) === 0,
    );
    await drag(
      page,
      tile(page, 0),
      page.locator('[data-board-column="inbox"]').first(),
      async () => {
        check(
          'при перетаскивании полоса есть',
          (await page.locator('[data-board-drop="rejected"]').count()) === 1,
        );
        const z = await page.locator('[data-board-drop="rejected"]').boundingBox();
        await page.mouse.move(z.x + z.width / 2, z.y + z.height / 2, { steps: 8 });
      },
    );
    await runDone(page);
    check(
      'бросок на «Отклонить»: два хода «rejected»',
      b.moves().length === 2 && b.moves().every((m) => m.to === 'rejected'),
      JSON.stringify(b.moves().map((m) => m.to)),
    );
    check('ошибок страницы нет', b.errors.length === 0, b.errors.join(' | '));
    await page.close();
  }
}

/**
 * Выбор, подготовленный ассистентом панели (`core_board_prepare` → `?sel=…&prep=…`): доска читает
 * ключи один раз, выбирает, взводит кнопку и снимает ключи из адреса; ходов до нажатия НЕТ.
 */
async function preparedChecks(browser) {
  console.log('Подготовка выбора ассистентом');
  const search = (page) => new URL(page.url()).searchParams;
  const stripped = (page) =>
    page.waitForFunction(() => !/[?&](sel|prep)=/.test(location.search), null, { timeout: 15_000 });
  {
    const doc = mixedDoc(120);
    const jira = mixedTallyJira(doc);
    const b = await freshBoard(browser, 120, '&insource=jira&sel=filtered&prep=work');
    const { page } = b;
    await stripped(page);
    check(
      '«filtered»: выбраны все записи Jira, и только они',
      (await barCount(page)) === jira,
      `${await barCount(page)} из ${jira}`,
    );
    check(
      'взведена кнопка «В работу», на ней фокус, подпись названа',
      (await page
        .locator('[data-board-bulk-move="work"][data-board-bulk-armed="true"]')
        .count()) === 1 &&
        (await page.evaluate(
          () => document.activeElement?.getAttribute('data-board-bulk-move') === 'work',
        )) &&
        /Подготовлено ассистентом панели/.test(
          await page.locator('[data-board-bulk-prepared]').innerText(),
        ),
    );
    check(
      'ключи sel и prep сняты из адреса, фильтр остался',
      !search(page).has('sel') &&
        !search(page).has('prep') &&
        /jira/.test(search(page).get('insource') ?? ''),
      page.url(),
    );
    await page.waitForTimeout(800);
    check(
      'ни одного хода, пока человек не нажал',
      b.moves().length === 0,
      String(b.moves().length),
    );
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator(`${INBOX} [data-board-card]`).first().waitFor({ timeout: 30_000 });
    check('после перезагрузки выбор не возвращается', (await barCount(page)) === 0);
    check('ошибок страницы нет', b.errors.length === 0, b.errors.join(' | '));
    await page.close();
  }
  {
    const doc = mixedDoc(120);
    const ids = doc.board.cards.filter((c) => c.column === 'inbox').map((c) => c.entryId);
    const b = await freshBoard(browser, 120, `&sel=${ids.slice(0, 3).join(',')}&prep=queue`);
    const { page } = b;
    await stripped(page);
    check(
      'три названные записи выбраны',
      (await barCount(page)) === 3,
      String(await barCount(page)),
    );
    check('до нажатия ходов нет', b.moves().length === 0);
    await page.locator('[data-board-bulk-move="queue"]').click();
    await runDone(page);
    const sent = b.moves();
    check(
      'после нажатия — три хода «queue», у каждого свой ключ повтора и своё число',
      sent.length === 3 &&
        sent.every((m) => m.to === 'queue' && ids.slice(0, 3).includes(m.entryId)) &&
        new Set(sent.map((m) => m.cmdId)).size === 3 &&
        pairedFresh(b.log),
      JSON.stringify(sent.map((m) => [m.entryId, m.to])),
    );
    await page.close();
  }
  {
    // Фильтр главнее: запись, которую он скрыл, не выбирается, и ключи всё равно сняты.
    const doc = mixedDoc(120);
    const jiraId = doc.board.cards.find(
      (c) => c.column === 'inbox' && c.source?.kind === 'tracker',
    ).entryId;
    const b = await freshBoard(browser, 120, `&insource=gitlab&sel=${jiraId}&prep=queue`);
    const { page } = b;
    await stripped(page);
    check('скрытая фильтром запись не выбрана, строки нет', (await barCount(page)) === 0);
    check(
      'без выбора кнопка не взведена',
      (await page.locator('[data-board-bulk-armed]').count()) === 0,
    );
    await page.close();
  }
}

async function main() {
  const browser = await chromium.launch();
  try {
    console.log('Выбор карточек');
    await selectionChecks(browser);
    await bulkMoveChecks(browser);
    await groupChecks(browser);
    await preparedChecks(browser);
    await dragChecks(browser);
  } finally {
    await browser.close();
  }
  console.log(bad === 0 ? '\nВсё сходится.' : `\nПровалов: ${bad}`);
  process.exit(bad === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
