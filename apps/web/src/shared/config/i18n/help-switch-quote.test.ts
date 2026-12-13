import { describe, expect, it } from 'vitest';
import { coreLaunchLeadEn } from './core-launch/lead.en';
import { coreLaunchLeadRu } from './core-launch/lead.ru';
import { helpEn } from './help/en';
import { helpRu } from './help/ru';

/** Все строки справки одним текстом: цитата может стоять в любом разделе. */
function allText(node: unknown): string {
  if (typeof node === 'string') return node;
  if (node && typeof node === 'object') return Object.values(node).map(allText).join('\n');
  return '';
}

/** Цитаты, начинающиеся с `head`, в кавычках «», “” или "". */
function quotesOf(text: string, head: string): string[] {
  const re = new RegExp(`[«“"](${head}[^»”"]*)[»”"]`, 'g');
  return [...text.matchAll(re)].map((m) => (m[1] ?? '').replace(/\s+/g, ' '));
}

/**
 * Справка цитирует подпись выключателя делегирования в кавычках — цитата обязана совпадать с
 * подписью на экране (F-103: справка писала «your own model», экран — «the own model»).
 */
describe('справка цитирует выключатель делегирования дословно', () => {
  it.each([
    ['en', helpEn, coreLaunchLeadEn.lead.delegation.switch, 'Hand pieces to other CLIs'],
    ['ru', helpRu, coreLaunchLeadRu.lead.delegation.switch, 'Отдавать куски другим'],
  ])('%s', (_lang, help, label, head) => {
    const quotes = quotesOf(allText(help), head);
    expect(quotes.length).toBeGreaterThan(0);
    for (const quote of quotes) expect(quote).toBe(label);
  });
});
