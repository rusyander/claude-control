import type { ModelPricing, PricingEntry } from '@agentdeck/contracts';
import { overrideFor } from '../model/overrideFor';

/**
 * Строки, действующие сегодня. Цена может меняться по расписанию (строки со
 * сроком), и показывать обе разом — путать: в таблице должна стоять та цена,
 * по которой считается расход прямо сейчас.
 */
export function activeEntries(entries: PricingEntry[]): PricingEntry[] {
  const now = Date.now();

  return entries.filter((entry) => {
    if (entry.from && now < Date.parse(`${entry.from}T00:00:00`)) return false;
    if (entry.until && now > Date.parse(`${entry.until}T23:59:59`)) return false;
    return true;
  });
}

/**
 * Ключ строки таблицы. Одного id мало: у модели бывает несколько строк — по
 * сроку действия или по ступени размера запроса (две строки Haiku 5.5), и
 * ключ по id давал React два одинаковых ключа.
 */
export function rowKey(entry: PricingEntry): string {
  return `${entry.id}|${entry.from ?? ''}|${entry.until ?? ''}|${entry.promptAbove ?? ''}`;
}

/**
 * Строки к показу. Своя цена задаётся на модель целиком и перебивает все её
 * ступени, поэтому модель со своей ценой показывается одной строкой — вторая
 * повторяла бы ту же цену и ту же кнопку правки.
 */
export function visibleEntries(
  entries: PricingEntry[],
  custom: Record<string, ModelPricing>,
): PricingEntry[] {
  const seen = new Set<string>();
  return activeEntries(entries).filter((entry) => {
    if (!overrideFor(custom, entry.id)) return true;
    if (seen.has(entry.id)) return false;
    seen.add(entry.id);
    return true;
  });
}
