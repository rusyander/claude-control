import { afterEach, describe, expect, it } from 'vitest';
import { i18n } from '@shared/config/i18n';

/**
 * Слова карточки прослойки и предупреждения режима «обязательно». Найдено на кадрах справки:
 * «1 calls across 2 requests with tools» и «в 1 запросах» при одном вызове, а «Ядро AgentDeck
 * выключено — шлюз закрыт» читалось как текущее состояние, хотя шлюз работал.
 */

afterEach(async () => {
  await i18n.changeLanguage('ru');
});

describe('tool shim card and required-mode wording', () => {
  it('one call in one request reads correctly in both languages', async () => {
    await i18n.changeLanguage('en');
    const en = i18n.t('platform.toolShimCalls', { calls: 1, requests: 1 });
    expect(en).toContain('1');
    expect(en).not.toMatch(/\b1 (calls|requests)\b/);
    await i18n.changeLanguage('ru');
    const ru = i18n.t('platform.toolShimCalls', { calls: 1, requests: 1 });
    expect(ru).not.toMatch(/в 1 запросах|вызовов 1\b/);
  });

  it('the required-mode warning names a condition, not the current state', async () => {
    await i18n.changeLanguage('ru');
    expect(i18n.t('platform.modeRequiredWarning')).toMatch(/^Если ядро AgentDeck выключено/);
    await i18n.changeLanguage('en');
    expect(i18n.t('platform.modeRequiredWarning')).toMatch(/^If the AgentDeck core is off/);
  });
});
