import { describe, expect, it } from 'vitest';
import { TEXT_RISK_RULES, textRiskOf } from './risk-words.ts';

describe('textRiskOf', () => {
  it.each([
    ['Добавь миграцию для таблицы платежей', ['migration-words']],
    ['ALTER TABLE users add column', ['migration-words']],
    ['Вынеси пароль базы в настройки', ['secrets-words']],
    ['Поправь деплой в helm', ['deploy-words']],
    ['Почини пайплайн сборки', ['ci-words']],
    ['Проверь права доступа к отчётам', ['access-words']],
    ['Убери гонку при параллельной записи леджера', ['concurrency-words']],
    ['Тело POST /transfers меняется', ['contract-words']],
    ['Обнови пакет lodash', ['deps-words']],
    ['Добавь функцию округления суммы', []],
  ] as const)('«%s» → %j', (text, names) => {
    expect(textRiskOf(text)).toEqual(names);
  });

  it('several rules come back in table order, each once', () => {
    expect(textRiskOf('deploy: обнови пакет и пароль, снова deploy')).toEqual([
      'secrets-words',
      'deploy-words',
      'deps-words',
    ]);
  });

  it('a word inside another word does not fire: «Гонконг» is not a race', () => {
    expect(textRiskOf('Добавь Гонконг в список стран')).toEqual([]);
  });

  it('rule names are unique: the risk judge looks a name up in this table', () => {
    const names = TEXT_RISK_RULES.map((r) => r.name);
    expect(new Set(names).size).toBe(names.length);
  });
});
