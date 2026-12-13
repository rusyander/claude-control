/**
 * Вкладка одноразового стенда (`standPage`, она же `stand.newPage`): срок перехода под нагрузку и
 * журнал ошибок страницы. Посреди прогона группы help переход не уложился в штатные 30 с Playwright
 * (help-006, 12.12) — вкладка стенда держит свой срок, а не штатный.
 *
 *   node --test tools/qa/throwaway-stand-page.test.mjs
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { STAND_NAV_TIMEOUT_MS, standPage } from './throwaway-stand.mjs';

/** Вкладка-заглушка: записывает срок перехода и обработчики, как настоящая страница Playwright. */
function fakeBrowser() {
  const calls = { viewport: null, navTimeout: null, handlers: {} };
  const page = {
    setDefaultNavigationTimeout: (ms) => {
      calls.navTimeout = ms;
    },
    on: (name, fn) => {
      calls.handlers[name] = fn;
    },
  };
  return {
    calls,
    newPage: async ({ viewport }) => {
      calls.viewport = viewport;
      return page;
    },
  };
}

describe('standPage: вкладка одноразового стенда', () => {
  it('срок перехода — 90 с, больше штатных 30 с Playwright', async () => {
    const browser = fakeBrowser();
    await standPage(browser);
    assert.equal(STAND_NAV_TIMEOUT_MS, 90_000);
    assert.equal(browser.calls.navTimeout, 90_000);
  });

  it('размер окна по умолчанию 1440×950, заданный — как задан', async () => {
    const plain = fakeBrowser();
    await standPage(plain);
    assert.deepEqual(plain.calls.viewport, { width: 1440, height: 950 });
    const tall = fakeBrowser();
    await standPage(tall, { height: 900 });
    assert.deepEqual(tall.calls.viewport, { width: 1440, height: 900 });
  });

  it('ошибка страницы попадает в page.errors', async () => {
    const browser = fakeBrowser();
    const page = await standPage(browser);
    assert.deepEqual(page.errors, []);
    browser.calls.handlers.pageerror(new Error('boom'));
    assert.deepEqual(page.errors, ['boom']);
  });
});
