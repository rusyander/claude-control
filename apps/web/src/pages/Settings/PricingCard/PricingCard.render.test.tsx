import { beforeAll, describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { AnalyticsPricing, PricingEntry } from '@agentdeck/contracts';
import { i18n } from '@shared/config/i18n';
import { PricingCard } from './PricingCard';
import { rowKey, visibleEntries } from './PricingCard.lib';

/**
 * @covers pages/Settings/PricingCard/PricingCard.tsx
 * @covers pages/Settings/PricingCard/PricingCard.lib.ts
 * @scenario карточка «Цены моделей» показывает обе ступени Haiku 5.5 отдельными строками с
 *   подписью границы запроса, ключи строк различаются (ключ по id совпадал у двух ступеней), а
 *   своя цена модели со ступенями — одна строка, без подписи ступени.
 */

const HAIKU_BASE: PricingEntry = {
  id: 'claude-haiku-5-5',
  label: 'Claude Haiku 5.5',
  price: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  promptUpTo: 100_000,
};
const HAIKU_HIGH: PricingEntry = {
  id: 'claude-haiku-5-5',
  label: 'Claude Haiku 5.5',
  price: { input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 },
  promptAbove: 100_000,
};
const OPUS: PricingEntry = {
  id: 'claude-opus-5-5',
  label: 'Claude Opus 5.5',
  price: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
};
/** Строки со сроком одной модели — их ключи тоже должны различаться. */
const DATED: PricingEntry[] = [
  { ...OPUS, id: 'claude-x-1', until: '2026-08-31' },
  { ...OPUS, id: 'claude-x-1', from: '2026-09-01' },
];

const pricing = (custom: AnalyticsPricing['custom'] = {}): AnalyticsPricing => ({
  entries: [OPUS, HAIKU_BASE, HAIKU_HIGH],
  source: 'anthropic',
  fetchedAt: '2026-11-15T00:00:00.000Z',
  url: 'https://example.com/pricing.md',
  stale: false,
  custom,
});

const render = (data: AnalyticsPricing): string => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryOnMount: false } },
  });
  client.setQueryData(['analytics', 'pricing'], data);
  // Intl пишет «100 тыс.» с неразрывным пробелом — сравниваем с обычным.
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <PricingCard />
    </QueryClientProvider>,
  ).replace(/\u00a0/g, ' ');
};

const count = (html: string, needle: string): number => html.split(needle).length - 1;

describe('PricingCard — ступени цены по размеру запроса', () => {
  beforeAll(async () => {
    await i18n.changeLanguage('ru');
  });

  it('ключи строк различаются у ступеней и у строк со сроком', () => {
    const keys = [OPUS, HAIKU_BASE, HAIKU_HIGH, ...DATED].map(rowKey);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('обе ступени Haiku 5.5 — отдельные строки с подписью границы (ru)', () => {
    const html = render(pricing());
    expect(count(html, '>Claude Haiku 5.5<')).toBe(2);
    expect(html).toContain('запрос до 100 тыс. токенов');
    expect(html).toContain('запрос больше 100 тыс. токенов');
    expect(count(html, 'токенов')).toBeGreaterThanOrEqual(2);
    // У модели без ступени подписи нет.
    const opusRow = html.slice(
      html.indexOf('>Claude Opus 5.5<'),
      html.indexOf('</tr>', html.indexOf('>Claude Opus 5.5<')),
    );
    expect(opusRow).not.toContain('запрос');
  });

  it('подпись ступени по-английски', async () => {
    await i18n.changeLanguage('en');
    try {
      const html = render(pricing());
      expect(html).toContain('prompt up to 100K tokens');
      expect(html).toContain('prompt over 100K tokens');
    } finally {
      await i18n.changeLanguage('ru');
    }
  });

  it('своя цена на модель со ступенями — одна строка, без подписи ступени', () => {
    const own = { 'claude-haiku-5-5': { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 } };
    expect(visibleEntries([OPUS, HAIKU_BASE, HAIKU_HIGH], own)).toEqual([OPUS, HAIKU_BASE]);
    const html = render(pricing(own));
    expect(count(html, '>Claude Haiku 5.5<')).toBe(1);
    expect(html).not.toContain('запрос до');
    expect(html).toContain('своя цена');
  });
});
