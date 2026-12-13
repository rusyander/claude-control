import {
  capabilityRank,
  type Capability,
  type CapabilityClass,
  type CapabilityFacts,
  type CapabilityRow,
} from '@agentdeck/contracts/core/capability';
import { modelMatches } from '../tier-started.ts';
import type { CapabilityInput, CapabilityResolution } from './capability.types.ts';

/**
 * Класс способности модели на маршруте (этап 18, §3.2) — ЕДИНСТВЕННЫЙ читатель таблиц классов:
 * поставщик → конфиг маршрута → машина (ур. 2, вверх и вниз) → проект (ур. 4, только вниз) →
 * выученное (только вниз). Второй читатель разошёлся бы с этим на первой правке таблицы — тест
 * `capability.test.ts` держит, что таблицы классов читает только этот модуль. Чистая функция, без
 * IO: всё приходит данными.
 */

/** Класс ступени поставщика: имя ступени или приставка её полного имени, самая длинная побеждает. */
function providerClassOf(
  facts: CapabilityFacts | undefined,
  model: string | null,
): CapabilityClass | null {
  if (!facts) return null;
  if (model !== null) {
    let best: { capability: CapabilityClass; len: number } | null = null;
    for (const rung of facts.rungs)
      for (const name of [rung.model, ...rung.ids])
        if ((model === name || model.startsWith(name)) && (!best || name.length > best.len))
          best = { capability: rung.capability, len: name.length };
    if (best) return best.capability;
    // Семейства названы по шаблонам — набор замкнут: имя вне них (младшее семейство без строки,
    // опечатка) не получает класс модели по умолчанию (F-111).
    if (facts.names && facts.names.length > 0) {
      let family: { capability: CapabilityClass; len: number } | null = null;
      // Самый длинный шаблон; при равной длине — класс ниже: порядок строк в таблице решения не
      // меняет, а неоднозначное имя не получает больше, чем заслуживает (F-420).
      for (const { pattern, capability } of facts.names)
        if (
          modelMatches(pattern, model) &&
          (!family ||
            pattern.length > family.len ||
            (pattern.length === family.len &&
              capabilityRank(capability) < capabilityRank(family.capability)))
        )
          family = { capability, len: pattern.length };
      return family ? family.capability : null;
    }
  }
  return facts.defaultCapability ?? null;
}

/** Строка класса подходит тройке: переходник и маршрут (нет — любые), шаблон модели. */
function rowFits(row: CapabilityRow, input: CapabilityInput): boolean {
  if (row.adapter !== undefined && row.adapter !== input.adapter) return false;
  if (row.route !== undefined && row.route !== input.routeId) return false;
  return input.model === null ? row.model === '*' : modelMatches(row.model, input.model);
}

const lower = (a: Capability, b: CapabilityClass): boolean => capabilityRank(b) < capabilityRank(a);

export function capabilityOf(input: CapabilityInput): CapabilityResolution {
  const why: string[] = [];
  const at = `${input.adapter}/${input.routeId}/${input.model ?? 'cli default'}`;
  let capability: Capability = 'unknown';
  let source: CapabilityResolution['source'] = 'none';
  // Только собственные ключи: имя модели вроде `constructor` не находит свойство прототипа.
  const declared =
    input.model !== null && input.route && Object.hasOwn(input.route, input.model)
      ? input.route[input.model]
      : undefined;
  const provided = providerClassOf(input.provider, input.model);
  if (declared) {
    capability = declared;
    source = 'route';
    why.push(`${at}: ${declared} declared by the route config`);
  } else if (provided) {
    capability = provided;
    source = 'provider';
    why.push(`${at}: ${provided} from the provider facts`);
  } else why.push(`${at}: no class declared, unknown`);
  // Уровень 2: последняя подходящая строка человека побеждает — и вверх, и вниз.
  const machine = input.machine?.filter((row) => rowFits(row, input)).at(-1);
  if (machine) {
    capability = machine.capability;
    source = 'machine';
    why.push(`machine row ${machine.model} sets ${machine.capability}`);
  }
  // Уровень 4 только сужает (06 §Precedence): подъём файла проекта отвергнут и назван.
  for (const row of input.repo?.filter((r) => rowFits(r, input)) ?? []) {
    if (lower(capability, row.capability)) {
      capability = row.capability;
      source = 'repo';
      why.push(`repo row ${row.model} lowers to ${row.capability}`);
    } else if (row.capability !== capability)
      why.push(
        `repo row ${row.model} asks ${row.capability} above ${capability}: rejected, repo files only lower a class`,
      );
  }
  const learned = input.learned ?? null;
  if (learned !== null) {
    if (lower(capability, learned)) {
      capability = learned;
      source = 'learned';
      why.push(`learned first-pass ring demotes to ${learned}`);
    } else if (learned !== capability)
      why.push(`learned ${learned} is not below ${capability}: measured evidence only demotes`);
  }
  return { capability, source, why };
}

/** Класс `a` не ниже пола `floor` (`unknown` не проходит ни один пол). */
export function meetsFloor(a: Capability, floor: CapabilityClass): boolean {
  return a !== 'unknown' && capabilityRank(a) >= capabilityRank(floor);
}

/** Ревьюер класса `reviewer` может смотреть работу автора класса `author` (§3.6): не ниже, и не `unknown`. */
export function canReview(reviewer: Capability, author: Capability): boolean {
  if (reviewer === 'unknown') return false;
  return author === 'unknown' || capabilityRank(reviewer) >= capabilityRank(author);
}

/**
 * Пол роли с `top` (§3.2): относительный верх — класс провайдера по умолчанию, пол не выше него.
 * Верх `unknown` пол не опускает: неизвестный верх не слабее любого, поэтому названный пол остаётся
 * (иначе пол `strong` куска реализации сжимался бы до `light`), а относительный `top` — самый
 * высокий класс (годится только делегат, чей класс не ниже).
 */
export function effectiveFloor(floor: CapabilityClass | 'top', top: Capability): CapabilityClass {
  if (top === 'unknown') return floor === 'top' ? 'frontier' : floor;
  if (floor === 'top') return top;
  return capabilityRank(floor) <= capabilityRank(top) ? floor : top;
}

/** Порядок классов для сортировки (слабее — раньше; `unknown` — первым): ранг читает только этот модуль. */
export function compareCapability(a: Capability, b: Capability): number {
  return capabilityRank(a) - capabilityRank(b);
}
