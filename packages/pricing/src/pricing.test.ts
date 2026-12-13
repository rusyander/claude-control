import { describe, it, expect } from 'vitest';
import {
  getPricing,
  estimateCost,
  estimateStepCost,
  findEntry,
  longCacheRate,
  promptTokensOf,
  modelFactor,
  UNKNOWN_FACTOR,
  BUILT_IN_ENTRIES,
  type ModelPricing,
  type PricingEntry,
} from './pricing.ts';

/**
 * Тесты тарификации токенов. Здесь речь про деньги (пусть и справочные —
 * «столько стоило бы через API»), поэтому проверяем ТОЧНЫЕ числа по формуле
 * цены, а не «примерно». Функции чистые, временные каталоги не нужны.
 *
 * Цена привязана к КОНКРЕТНОЙ версии модели: Opus 4.1 стоит $15/$75, а Opus 4.8
 * — $5/$25. Раньше таблица знала только семейства, и все opus считались по цене
 * 4.1 — завышение втрое на каждом прогоне. Отсюда акцент тестов на том, что
 * версии не путаются между собой.
 *
 * Встроенные ставки за миллион токенов (снимок прайса на 15.11.2026):
 *   opus 5.5   → input 4,  output 20, cacheRead 0.2, cacheWrite 5
 *   opus 4.8   → input 5,  output 25, cacheRead 0.5, cacheWrite 6.25
 *   opus 4.1   → input 15, output 75, cacheRead 1.5, cacheWrite 18.75
 *   sonnet 5   → input 2,  output 10 (объявленный подъём до 3/15 отменён)
 *   haiku 5.5  → input 0.1, output 0.5 на запросах до 100 тыс. токенов, дальше 0.5/2.5
 *   haiku 4.5  → input 1,  output 5,  cacheRead 0.1, cacheWrite 1.25
 * fallback (модель не из линейки Claude) = стандартные ставки sonnet 3/15.
 */

/**
 * Строки со сроком действия — механизм смены цены по расписанию. Во встроенном
 * прайсе таких строк больше нет (подъём Sonnet 5 отменён), поэтому сам механизм
 * проверяется на отдельной таблице с той парой, что была объявлена.
 */
const DATED: PricingEntry[] = [
  {
    id: 'claude-sonnet-5',
    label: 'Claude Sonnet 5',
    price: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
    until: '2026-08-31',
  },
  {
    id: 'claude-sonnet-5',
    label: 'Claude Sonnet 5',
    price: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    from: '2026-09-01',
  },
];

/** Нулевой набор токенов — заполняем только нужные поля в конкретном тесте. */
const NO_TOKENS = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };
const M = 1_000_000; // «за миллион» — удобно давать ровно миллион и читать ставку как есть.

/**
 * Фиксированный момент для тестов. У части моделей цена меняется по дате
 * (вводная цена Sonnet 5), и без явного момента тесты протухли бы сами собой
 * 1 сентября 2026 года.
 */
const AT = Date.parse('2026-07-19T12:00:00.000Z');
const AFTER_INTRO = Date.parse('2026-09-15T12:00:00.000Z');

describe('findEntry — сопоставление модели со строкой прайса', () => {
  it('точная версия важнее семейства: opus 4.8 и opus 4.1 считаются по-разному', () => {
    expect(findEntry('claude-opus-4-8', BUILT_IN_ENTRIES, AT)?.id).toBe('claude-opus-4-8');
    expect(findEntry('claude-opus-4-1-20250805', BUILT_IN_ENTRIES, AT)?.id).toBe('claude-opus-4-1');
  });

  it('более длинный идентификатор побеждает: opus 4.8 не уходит в цену opus 4', () => {
    // `claude-opus-4` — подстрока `claude-opus-4-8`. При обходе в произвольном
    // порядке Opus 4.8 посчитался бы по цене Opus 4, то есть втрое дороже.
    const entry = findEntry('claude-opus-4-8', BUILT_IN_ENTRIES, AT);
    expect(entry?.id).toBe('claude-opus-4-8');
    expect(entry?.price.input).toBe(5);
  });

  it('суффикс окна контекста и дата в имени не мешают', () => {
    expect(findEntry('claude-opus-4-8[1m]', BUILT_IN_ENTRIES, AT)?.id).toBe('claude-opus-4-8');
    expect(findEntry('claude-haiku-4-5-20251001', BUILT_IN_ENTRIES, AT)?.id).toBe(
      'claude-haiku-4-5',
    );
  });

  it('старое написание имени (версия перед семейством) тоже находится', () => {
    // До Claude 4 модели назывались `claude-3-5-haiku-…`, а в прайсе строка
    // зовётся `claude-haiku-3-5`. Без этой пары транскрипты тех лет считались
    // бы по цене актуальной модели семейства.
    expect(findEntry('claude-3-5-haiku-20241022', BUILT_IN_ENTRIES, AT)?.id).toBe(
      'claude-haiku-3-5',
    );
    expect(findEntry('claude-3-opus-20240229', BUILT_IN_ENTRIES, AT)?.price.input).toBe(15);
  });

  it('незнакомая версия откатывается на самую свежую модель семейства', () => {
    const entry = findEntry('claude-opus-9-9-20990101', BUILT_IN_ENTRIES, AT);
    expect(entry?.id).toBe('claude-opus-5-5');
  });

  it('модель не из линейки Claude не находится вовсе', () => {
    expect(findEntry('gpt-4o', BUILT_IN_ENTRIES, AT)).toBeUndefined();
    expect(findEntry('', BUILT_IN_ENTRIES, AT)).toBeUndefined();
  });

  describe('цены со сроком действия', () => {
    it('до конца срока действует вводная цена Sonnet 5 ($2/$10)', () => {
      const entry = findEntry('claude-sonnet-5', DATED, AT);
      expect(entry?.price).toEqual<ModelPricing>({
        input: 2,
        output: 10,
        cacheRead: 0.2,
        cacheWrite: 2.5,
      });
    });

    it('после срока — обычная цена ($3/$15)', () => {
      const entry = findEntry('claude-sonnet-5', DATED, AFTER_INTRO);
      expect(entry?.price).toEqual<ModelPricing>({
        input: 3,
        output: 15,
        cacheRead: 0.3,
        cacheWrite: 3.75,
      });
    });

    it('последний день срока ещё считается вводным', () => {
      const lastDay = Date.parse('2026-08-31T23:00:00.000Z');
      expect(findEntry('claude-sonnet-5', DATED, lastDay)?.price.input).toBe(2);
    });

    it('встроенный Sonnet 5 стоит $2 и в августе, и в сентябре: подъём отменён', () => {
      expect(findEntry('claude-sonnet-5', BUILT_IN_ENTRIES, AT)?.price.input).toBe(2);
      expect(
        findEntry('claude-sonnet-5', BUILT_IN_ENTRIES, AFTER_INTRO)?.price,
      ).toEqual<ModelPricing>({ input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 });
      expect(BUILT_IN_ENTRIES.filter((entry) => entry.id === 'claude-sonnet-5')).toHaveLength(1);
    });
  });

  describe('текущие модели — у каждой своя строка', () => {
    it.each<[string, ModelPricing]>([
      ['claude-opus-5-5', { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }],
      ['claude-opus-5', { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 }],
      ['claude-fable-5-2', { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 }],
      ['claude-mythos-5-2', { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 }],
      ['claude-fable-5-1', { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 }],
      ['claude-mythos-5-1', { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 }],
      ['claude-sonnet-5-5', { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }],
    ])('%s', (model, price) => {
      const entry = findEntry(`${model}[1m]`, BUILT_IN_ENTRIES, AFTER_INTRO);
      expect(entry?.id).toBe(model);
      expect(entry?.price).toEqual(price);
    });
  });

  describe('идентификатор строки совпадает только целиком, а не подстрокой', () => {
    // `claude-fable-5[1m]` приводится к `claude-fable-5-1m`, а дата выхода
    // `-20260301` начинается с `-2`: поиск подстрокой отдавал им строки Fable 5.1
    // и 5.2 — кэш вчетверо дешевле, ввод и вывод на пятую часть.
    const ids = [...new Set(BUILT_IN_ENTRIES.map((entry) => entry.id))];
    const forms = (id: string): string[] => [
      id,
      `${id}[1m]`,
      `${id}-20260301`,
      `${id}@20260301`,
      `${id}-latest`,
      `anthropic/${id}`,
      `us.anthropic.${id}-20260301-v1:0`,
    ];

    it.each(ids.flatMap((id) => forms(id).map((model) => [model, id])))('%s → %s', (model, id) => {
      expect(findEntry(model, BUILT_IN_ENTRIES, AFTER_INTRO)?.id).toBe(id);
    });

    it('Fable 5 и Mythos 5 с окном [1m] и датой считаются по своей цене, а не по 5.1 или 5.2', () => {
      for (const family of ['fable', 'mythos']) {
        const own = findEntry(`claude-${family}-5`, BUILT_IN_ENTRIES, AFTER_INTRO)?.price;
        expect(own).toEqual<ModelPricing>({
          input: 10,
          output: 50,
          cacheRead: 1,
          cacheWrite: 12.5,
        });
        expect(findEntry(`claude-${family}-5[1m]`, BUILT_IN_ENTRIES, AFTER_INTRO)?.price).toEqual(
          own,
        );
        expect(
          findEntry(`claude-${family}-5-20260301`, BUILT_IN_ENTRIES, AFTER_INTRO)?.price,
        ).toEqual(own);
      }
    });

    it('Opus 4 с окном [1m] и под псевдонимом -4-0 — это Opus 4, а не Opus 4.1 или семейство', () => {
      expect(findEntry('claude-opus-4[1m]', BUILT_IN_ENTRIES, AFTER_INTRO)?.id).toBe(
        'claude-opus-4',
      );
      expect(findEntry('claude-opus-4-0', BUILT_IN_ENTRIES, AFTER_INTRO)?.id).toBe('claude-opus-4');
      expect(findEntry('claude-sonnet-4-0', BUILT_IN_ENTRIES, AFTER_INTRO)?.id).toBe(
        'claude-sonnet-4',
      );
    });

    it('порядок строк прайса не важен: короткий id не перехватывает длинный', () => {
      const reversed = [...BUILT_IN_ENTRIES].reverse();
      for (const id of ids) expect(findEntry(`${id}[1m]`, reversed, AFTER_INTRO)?.id, id).toBe(id);
    });

    it('незнакомая младшая версия не прилипает к строке старшей, а уходит в свежую модель семейства', () => {
      expect(findEntry('claude-fable-5-3', BUILT_IN_ENTRIES, AFTER_INTRO)?.id).toBe(
        'claude-fable-5-2',
      );
      expect(findEntry('claude-opus-4-9', BUILT_IN_ENTRIES, AFTER_INTRO)?.id).toBe(
        'claude-opus-5-5',
      );
    });
  });

  describe('ступень по размеру запроса (Haiku 5.5)', () => {
    const BASE: ModelPricing = { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 };
    const HIGH: ModelPricing = { input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 };

    it.each<[string, number | undefined, ModelPricing]>([
      ['99 999 — базовая', 99_999, BASE],
      ['ровно 100 000 — ещё базовая', 100_000, BASE],
      ['100 001 — дорогая', 100_001, HIGH],
      ['размер неизвестен — базовая', undefined, BASE],
    ])('%s', (_title, promptTokens, price) => {
      const entry = findEntry('claude-haiku-5-5', BUILT_IN_ENTRIES, AT, promptTokens);
      expect(entry?.id).toBe('claude-haiku-5-5');
      expect(entry?.price).toEqual(price);
    });

    it('размер запроса = вход + чтение кэша + запись кэша', () => {
      expect(promptTokensOf({ input: 1, cacheRead: 60_000, cacheCreation: 40_000 })).toBe(100_001);
      const tokens = { input: 1, output: M, cacheRead: 60_000, cacheCreation: 40_000 };
      const promptTokens = promptTokensOf(tokens);
      // Дорогая ступень: 1×0.5 + 1М×2.5 + 60 000×0.05 + 40 000×0.625 (за миллион).
      expect(estimateCost('claude-haiku-5-5', tokens, { at: AT, promptTokens })).toBeCloseTo(
        (0.5 + 2.5 * M + 0.05 * 60_000 + 0.625 * 40_000) / M,
        10,
      );
      // Без размера — базовая ступень, хотя сумма та же.
      expect(estimateCost('claude-haiku-5-5', tokens, { at: AT })).toBeCloseTo(
        (0.1 + 0.5 * M + 0.01 * 60_000 + 0.125 * 40_000) / M,
        10,
      );
    });

    it('порядок строк в прайсе не важен: дорогая ступень первой не перехватывает короткие запросы', () => {
      const reversed = [...BUILT_IN_ENTRIES].reverse();
      expect(findEntry('claude-haiku-5-5', reversed, AT, 99_999)?.price).toEqual(BASE);
      expect(findEntry('claude-haiku-5-5', reversed, AT)?.price).toEqual(BASE);
      expect(findEntry('claude-haiku-5-5', reversed, AT, 100_001)?.price).toEqual(HIGH);
    });

    it('незнакомая haiku откатывается на базовую ступень Haiku 5.5', () => {
      expect(findEntry('claude-haiku-9-9', BUILT_IN_ENTRIES, AT)?.price).toEqual(BASE);
    });
  });
});

describe('getPricing', () => {
  it('берёт цену актуальной модели, когда указано только семейство', () => {
    expect(getPricing('opus', { at: AT })).toEqual<ModelPricing>({
      input: 4,
      output: 20,
      cacheRead: 0.2,
      cacheWrite: 5,
    });
  });

  it('регистр имени не важен — сравнение идёт в нижнем регистре', () => {
    expect(getPricing('CLAUDE-OPUS-4-8', { at: AT })).toEqual(
      getPricing('claude-opus-4-8', { at: AT }),
    );
    expect(getPricing('Sonnet', { at: AT })).toEqual(getPricing('sonnet', { at: AT }));
  });

  it('неизвестная модель откатывается на fallback (стандартные ставки sonnet)', () => {
    expect(getPricing('gpt-4o', { at: AT })).toEqual<ModelPricing>({
      input: 3,
      output: 15,
      cacheRead: 0.3,
      cacheWrite: 3.75,
    });
  });

  it('пустая строка модели тоже уходит в fallback без ошибки', () => {
    expect(() => getPricing('')).not.toThrow();
    expect(getPricing('', { at: AT })).toEqual(getPricing('gpt-4o', { at: AT }));
  });

  describe('свои цены из настроек', () => {
    const own: ModelPricing = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 };

    it('перебивают прайс', () => {
      // Часовая ставка проставляется равной введённой пятиминутной: своя цена
      // множителем не достраивается (см. регрессию про ×1.6 ниже).
      expect(getPricing('claude-opus-4-8', { overrides: { opus: own }, at: AT })).toEqual({
        ...own,
        cacheWrite1h: own.cacheWrite,
      });
    });

    it('не задевают модели, под чей фрагмент не подходят', () => {
      expect(getPricing('claude-haiku-4-5', { overrides: { opus: own }, at: AT }).input).toBe(1);
      expect(getPricing('claude-haiku-4-5', { overrides: { opus: own }, at: AT })).not.toEqual(own);
    });

    it('при нескольких подходящих фрагментах побеждает самый точный (длинный)', () => {
      const broad: ModelPricing = { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 };
      const exact: ModelPricing = { input: 9, output: 9, cacheRead: 9, cacheWrite: 9 };
      const chosen = { ...exact, cacheWrite1h: 9 };

      // Точный фрагмент 'claude-opus-4-8' специфичнее общего 'opus' — берётся он.
      expect(
        getPricing('claude-opus-4-8', {
          overrides: { opus: broad, 'claude-opus-4-8': exact },
          at: AT,
        }),
      ).toEqual(chosen);

      // Порядок ключей на выбор не влияет — и в обратном порядке точный побеждает.
      expect(
        getPricing('claude-opus-4-8', {
          overrides: { 'claude-opus-4-8': exact, opus: broad },
          at: AT,
        }),
      ).toEqual(chosen);
    });
  });

  describe('подставленный прайс', () => {
    const entries: PricingEntry[] = [
      {
        id: 'claude-opus-4-8',
        label: 'Claude Opus 4.8',
        price: { input: 99, output: 199, cacheRead: 9, cacheWrite: 19 },
      },
    ];

    it('используется вместо встроенной таблицы', () => {
      expect(getPricing('claude-opus-4-8', { entries, at: AT }).input).toBe(99);
    });

    it('пустой прайс не роняет расчёт — работает fallback', () => {
      expect(getPricing('claude-opus-4-8', { entries: [], at: AT }).input).toBe(3);
    });
  });
});

describe('estimateCost', () => {
  describe('одиночные категории токенов — точная ставка за миллион', () => {
    it('opus 4.8 input: миллион токенов = ставка input (5)', () => {
      expect(estimateCost('claude-opus-4-8', { ...NO_TOKENS, input: M }, { at: AT })).toBe(5);
    });

    it('opus 4.8 output: миллион токенов = ставка output (25)', () => {
      expect(estimateCost('claude-opus-4-8', { ...NO_TOKENS, output: M }, { at: AT })).toBe(25);
    });

    it('opus 4.8 cache read: миллион = ставка cacheRead (0.5)', () => {
      expect(estimateCost('claude-opus-4-8', { ...NO_TOKENS, cacheRead: M }, { at: AT })).toBe(0.5);
    });

    it('opus 4.8 cache write (creation): миллион = ставка cacheWrite (6.25)', () => {
      expect(estimateCost('claude-opus-4-8', { ...NO_TOKENS, cacheCreation: M }, { at: AT })).toBe(
        6.25,
      );
    });

    it('haiku 4.5 output = ставка output (5)', () => {
      expect(estimateCost('claude-haiku-4-5', { ...NO_TOKENS, output: M }, { at: AT })).toBe(5);
    });
  });

  describe('чтение и запись кэша тарифицируются РАЗНЫМИ ставками', () => {
    it('cacheRead и cacheCreation при равном объёме дают разную стоимость', () => {
      const readCost = estimateCost('claude-opus-4-8', { ...NO_TOKENS, cacheRead: M }, { at: AT });
      const writeCost = estimateCost(
        'claude-opus-4-8',
        { ...NO_TOKENS, cacheCreation: M },
        { at: AT },
      );
      // Запись в кэш дороже чтения (6.25 против 0.5) — поля не перепутаны.
      expect(readCost).toBe(0.5);
      expect(writeCost).toBe(6.25);
      expect(writeCost).toBeGreaterThan(readCost);
    });
  });

  describe('часовой кэш дороже пятиминутного (регрессия)', () => {
    // Прайс держит две ставки записи: 1.25× базового входа за 5 минут и 2× за
    // час. Транскрипты пишут почти весь объём в часовой кэш, а считался он по
    // пятиминутной ставке — стоимость записи выходила на ~38% ниже настоящей.

    it('весь объём в часовом кэше opus 4.8 = ставка 1h (10), а не 5m (6.25)', () => {
      const cost = estimateCost(
        'claude-opus-4-8',
        { ...NO_TOKENS, cacheCreation: M, cacheCreation1h: M },
        { at: AT },
      );
      expect(cost).toBe(10);
    });

    it('cacheCreation1h — доля общего объёма, а не добавка к нему', () => {
      // Половина миллиона по 10 плюс половина по 6.25 = 8.125.
      const cost = estimateCost(
        'claude-opus-4-8',
        { ...NO_TOKENS, cacheCreation: M, cacheCreation1h: M / 2 },
        { at: AT },
      );
      expect(cost).toBe(8.125);
    });

    it('без часовой доли считается по-старому — по пятиминутной ставке', () => {
      expect(estimateCost('claude-opus-4-8', { ...NO_TOKENS, cacheCreation: M }, { at: AT })).toBe(
        6.25,
      );
    });

    it('явная часовая ставка прайса важнее выведенной из пятиминутной', () => {
      const entries: PricingEntry[] = [
        {
          id: 'claude-opus-4-8',
          label: 'Claude Opus 4.8',
          price: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25, cacheWrite1h: 99 },
        },
      ];
      expect(
        estimateCost(
          'claude-opus-4-8',
          { ...NO_TOKENS, cacheCreation: M, cacheCreation1h: M },
          { entries, at: AT },
        ),
      ).toBe(99);
    });

    /**
     * Регрессия про ДЕНЬГИ: своя цена без часовой ставки домножалась на 1.6.
     * Пользователь вводил $6.25 за запись кэша, а панель выставляла $10 — и ни
     * одно поле интерфейса этого не показывало. Часовую ставку теперь можно
     * задать явно; не задана — берётся введённая, а не выведенная.
     */
    it('своя цена без часовой ставки считается как введена, без ×1.6', () => {
      const own: ModelPricing = { input: 1, output: 2, cacheRead: 3, cacheWrite: 10 };
      const cost = estimateCost(
        'claude-opus-4-8',
        { ...NO_TOKENS, cacheCreation: M, cacheCreation1h: M },
        { overrides: { opus: own }, at: AT },
      );
      expect(cost).toBe(10);
    });

    it('своя цена с часовой ставкой считается по ней', () => {
      const own: ModelPricing = {
        input: 1,
        output: 2,
        cacheRead: 3,
        cacheWrite: 10,
        cacheWrite1h: 12,
      };
      const half = estimateCost(
        'claude-opus-4-8',
        { ...NO_TOKENS, cacheCreation: M, cacheCreation1h: M / 2 },
        { overrides: { opus: own }, at: AT },
      );
      // Половина по 12 и половина по 10 — обе ставки свои, ни одна не выведена.
      expect(half).toBe(11);
    });

    it('getPricing проставляет своей цене часовую ставку из пятиминутной', () => {
      const own: ModelPricing = { input: 1, output: 2, cacheRead: 3, cacheWrite: 10 };
      expect(getPricing('claude-opus-4-8', { overrides: { opus: own }, at: AT })).toEqual({
        ...own,
        cacheWrite1h: 10,
      });
    });

    it('строка прайса без часовой колонки по-прежнему выводит её множителем', () => {
      // Множитель — опубликованное правило (2× против 1.25× базового входа), а
      // не догадка: на встроенной таблице он выполняется точно.
      expect(longCacheRate({ input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 })).toBe(10);
    });

    it('рассогласованный usage не даёт отрицательной стоимости', () => {
      // Часовая доля больше общего объёма или отрицательная — данные не наши,
      // пишет их CLI; зажимаем в границы вместо отрицательных денег.
      expect(
        estimateCost(
          'claude-opus-4-8',
          { ...NO_TOKENS, cacheCreation: M, cacheCreation1h: 5 * M },
          { at: AT },
        ),
      ).toBe(10);
      expect(
        estimateCost(
          'claude-opus-4-8',
          { ...NO_TOKENS, cacheCreation: M, cacheCreation1h: -M },
          { at: AT },
        ),
      ).toBe(6.25);
    });
  });

  describe('точная сумма по всем категориям', () => {
    it('opus 4.8 по миллиону в каждой категории = 36.75', () => {
      const cost = estimateCost(
        'claude-opus-4-8',
        { input: M, output: M, cacheRead: M, cacheCreation: M },
        { at: AT },
      );
      // 5 + 25 + 0.5 + 6.25 = 36.75
      expect(cost).toBe(36.75);
    });
  });

  describe('масштабирование объёма линейно', () => {
    it('половина миллиона input opus 4.8 = половина ставки (2.5)', () => {
      expect(estimateCost('claude-opus-4-8', { ...NO_TOKENS, input: M / 2 }, { at: AT })).toBe(2.5);
    });

    it('удвоение токенов удваивает стоимость', () => {
      const single = estimateCost('claude-opus-4-8', { ...NO_TOKENS, input: M }, { at: AT });
      const double = estimateCost('claude-opus-4-8', { ...NO_TOKENS, input: 2 * M }, { at: AT });
      expect(double).toBe(single * 2);
      expect(double).toBe(10);
    });
  });

  describe('момент расчёта', () => {
    it('исторический расход считается по цене, действовавшей тогда', () => {
      const tokens = { ...NO_TOKENS, output: M };
      // Таблица со сменой цены по расписанию: $10 за миллион вывода по 31.08, дальше $15.
      expect(estimateCost('claude-sonnet-5', tokens, { at: AT, entries: DATED })).toBe(10);
      expect(estimateCost('claude-sonnet-5', tokens, { at: AFTER_INTRO, entries: DATED })).toBe(15);
    });
  });

  describe('граничные случаи', () => {
    it('нулевые токены = нулевая стоимость для любой модели', () => {
      expect(estimateCost('claude-opus-4-8', NO_TOKENS, { at: AT })).toBe(0);
      expect(estimateCost('claude-sonnet-5', NO_TOKENS, { at: AT })).toBe(0);
      expect(estimateCost('claude-haiku-4-5', NO_TOKENS, { at: AT })).toBe(0);
      expect(estimateCost('неизвестно', NO_TOKENS, { at: AT })).toBe(0);
    });

    it('неизвестная модель считается по fallback-ставкам, не падает', () => {
      const call = (): number => estimateCost('gpt-4o', { ...NO_TOKENS, input: M }, { at: AT });
      expect(call).not.toThrow();
      expect(call()).toBe(3);
    });
  });

  describe('суммирование/группировка по дням, моделям и проектам', () => {
    // В pricing.ts нет отдельной функции агрегации — реальные отчёты просто
    // складывают per-запись estimateCost. Проверяем именно это свойство:
    // стоимость аддитивна, поэтому группировать можно любым ключом.

    it('стоимость аддитивна: сумма по категориям = стоимость их вместе', () => {
      const byParts =
        estimateCost('claude-opus-4-8', { ...NO_TOKENS, input: M }, { at: AT }) +
        estimateCost('claude-opus-4-8', { ...NO_TOKENS, output: M }, { at: AT }) +
        estimateCost('claude-opus-4-8', { ...NO_TOKENS, cacheRead: M }, { at: AT });
      const together = estimateCost(
        'claude-opus-4-8',
        { input: M, output: M, cacheRead: M, cacheCreation: 0 },
        { at: AT },
      );
      // 5 + 25 + 0.5 = 30.5
      expect(byParts).toBe(30.5);
      expect(together).toBe(30.5);
    });

    it('группировка по дням и моделям даёт точные подытоги и общий итог', () => {
      // Модель отчёта: строки использования с датой, моделью и токенами.
      const usage = [
        { day: '2026-07-18', model: 'claude-opus-4-8', tokens: { ...NO_TOKENS, input: M } }, // 5
        { day: '2026-07-18', model: 'claude-sonnet-5', tokens: { ...NO_TOKENS, output: M } }, // 10
        { day: '2026-07-19', model: 'claude-haiku-4-5', tokens: { ...NO_TOKENS, output: M } }, // 5
      ];

      const perDay = usage.reduce<Record<string, number>>((acc, row) => {
        acc[row.day] = (acc[row.day] ?? 0) + estimateCost(row.model, row.tokens, { at: AT });
        return acc;
      }, {});

      expect(perDay['2026-07-18']).toBe(15); // opus 5 + sonnet 10
      expect(perDay['2026-07-19']).toBe(5); // haiku 5

      const grandTotal = usage.reduce(
        (sum, row) => sum + estimateCost(row.model, row.tokens, { at: AT }),
        0,
      );
      expect(grandTotal).toBe(20); // 15 + 5
    });

    it('итог по проекту = сумма стоимостей его моделей', () => {
      // «Проект» — это просто ещё один ключ группировки поверх той же аддитивности.
      const projectRows = [
        { model: 'claude-opus-4-8', tokens: { ...NO_TOKENS, input: M } }, // 5
        { model: 'claude-opus-4-8', tokens: { ...NO_TOKENS, cacheCreation: M } }, // 6.25
        { model: 'claude-haiku-4-5', tokens: { ...NO_TOKENS, output: M } }, // 5
      ];
      const projectTotal = projectRows.reduce(
        (sum, r) => sum + estimateCost(r.model, r.tokens, { at: AT }),
        0,
      );
      // 5 + 6.25 + 5 = 16.25
      expect(projectTotal).toBe(16.25);
    });
  });
});

describe('estimateStepCost — цена шага в ленте чата', () => {
  const input = { ...NO_TOKENS, input: M };

  it('локальная модель без цены — цены нет, а не ставка Sonnet (живой прогон 08.10: $0.0814 у Qwen)', () => {
    expect(estimateStepCost('qwen3.6:27b-coding', input, { at: AT })).toBeUndefined();
    expect(estimateStepCost('gpt-4o', input, { at: AT })).toBeUndefined();
  });

  it('модель Claude, которой ещё нет в прайсе, — по запасной ставке, как и раньше', () => {
    expect(estimateStepCost('claude-opus-9-9', input, { entries: [], at: AT })).toBe(3);
  });

  it('известная модель — её собственная цена', () => {
    expect(estimateStepCost('claude-opus-4-8', input, { at: AT })).toBe(5);
  });

  it('своя цена из настроек делает и локальную модель платной — человек так решил', () => {
    const own = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 };
    expect(
      estimateStepCost('qwen3.6:27b-coding', input, { overrides: { qwen: own }, at: AT }),
    ).toBe(1);
  });

  it('слово семейства в теге локальной модели не делает её Claude', () => {
    // Дистиллят под чужой моделью: «sonnet» в имени — не тариф Anthropic.
    const local = 'hf.co/someone/Qwen3-14B-Claude-Sonnet-Distill-GGUF:Q4_K_M';
    expect(estimateStepCost(local, input, { at: AT })).toBeUndefined();
    expect(estimateStepCost('llama3-opus-merge:8b', input, { at: AT })).toBeUndefined();
  });

  it('имена Claude у облаков и псевдонимы CLI цену сохраняют', () => {
    for (const model of [
      'opus',
      'sonnet[1m]',
      'claude-opus-4-8[1m]',
      'us.anthropic.claude-opus-4-8-v1:0',
      'anthropic/claude-opus-4-8',
      'claude-opus-4-8@20260101',
    ]) {
      expect(estimateStepCost(model, input, { at: AT }), model).toBeGreaterThan(0);
    }
  });
});

describe('modelFactor — window weight of a model (shared by panel and core)', () => {
  it('aliases take the newest of the family (opus=4, sonnet=2, haiku=0.1), full ids their version, unknown=5', () => {
    expect(modelFactor('opus')).toBe(4);
    expect(modelFactor('claude-opus-5-5')).toBe(4);
    expect(modelFactor('claude-opus-4-8')).toBe(5);
    expect(modelFactor('sonnet')).toBe(2);
    expect(modelFactor('claude-sonnet-5')).toBe(2);
    expect(modelFactor('claude-sonnet-4-6')).toBe(3);
    expect(modelFactor('haiku')).toBe(0.1);
    expect(modelFactor('claude-haiku-4-5')).toBe(1);
    expect(modelFactor('claude-fable-5')).toBe(10);
    expect(modelFactor(undefined)).toBe(UNKNOWN_FACTOR);
    expect(modelFactor(null)).toBe(5);
    expect(modelFactor('gpt-5')).toBe(5);
  });

  it('version, not family: Opus 4.1 weighs three times Opus 4.8; cached answer is stable', () => {
    expect(modelFactor('claude-opus-4-1')).toBe(15);
    expect(modelFactor('CLAUDE-OPUS-4-1')).toBe(15);
    expect(modelFactor('claude-opus-4-1')).toBe(15);
  });
});
