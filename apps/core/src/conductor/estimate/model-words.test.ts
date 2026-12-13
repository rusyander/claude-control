import { modelWordsProblem, recogniseModelWords } from '@agentdeck/contracts/model-words';
import { describe, expect, it } from 'vitest';

/**
 * Модель по словам человека (N5): узнаётся только явный приказ, фраза — как написана, чтобы ядро
 * нашло её в том же тексте. Обе стороны: приказ узнаётся, цитата, код, вставка, вопрос, отрицание,
 * прошлое и «подешевле» модель не выбирают.
 */

describe('recogniseModelWords', () => {
  it.each([
    ['возьми Sonnet', 'sonnet', 'возьми Sonnet'],
    ['Бери опус для этой задачи', 'opus', 'Бери опус'],
    ['переключись на Sonnet', 'sonnet', 'переключись на Sonnet'],
    ['переключись, пожалуйста, на сонет', 'sonnet', 'переключись, пожалуйста, на сонет'],
    ['давай на опусе', 'opus', 'давай на опусе'],
    ['Сделай это на хайку.', 'haiku', 'Сделай это на хайку'],
    ['Возьмём Соннет дальше', 'sonnet', 'Возьмём Соннет'],
    ['use haiku', 'haiku', 'use haiku'],
    ['Please switch to Opus for the rest', 'opus', 'switch to Opus'],
    ["let's go with sonnet here", 'sonnet', 'go with sonnet'],
    ['Посмотри баг. Возьми Sonnet', 'sonnet', 'Возьми Sonnet'],
    ['Sonnet написал код. Теперь возьми опус', 'opus', 'возьми опус'],
  ])('%s → %s', (text, model, phrase) => {
    expect(recogniseModelWords(text)).toEqual({ model, phrase });
  });

  it.each([
    ['a quote', 'он сказал «возьми Sonnet» и ушёл'],
    ['a double-quoted string', 'в логе было "use opus" — разберись'],
    ['inline code', 'флаг `use opus` в конфиге'],
    ['a code fence', 'вот скрипт:\n```\nuse opus\n```\nпочини его'],
    ['a pasted > block', 'из тикета:\n> переключись на опус\nсделай как просят'],
    ['past tense after the model', 'возьми то, что Sonnet написал'],
    ['past tense of the order', 'я включил опус вчера'],
    ['a question', 'Sonnet справится?'],
    ['a question with an order word', 'может, возьмём опус?'],
    ['a negation', 'не бери опус'],
    ['an English negation', "don't use opus"],
    ['vague budget words', 'сделай подешевле'],
    ['a model without an order', 'Sonnet и опус оба умеют это'],
    ['two orders naming different models', 'возьми сонет. Нет, используй опус'],
    ['no model at all', 'возьми задачу из трекера'],
  ])('%s → null', (_, text) => {
    expect(recogniseModelWords(text)).toBeNull();
  });

  // Холодное ревью, раунд 1: каждая фраза ревьюера, где приказа нет, — отрицательный случай.
  it.each([
    'Не стоит переключаться на Sonnet',
    'не нужно переключаться на опус',
    'не хочу переключаться на опус',
    "I don't want to use opus",
    'no need to switch to opus',
    'there is no reason to use opus here',
    'If you use opus, the cost doubles',
    'If you use opus, the cost doubles — measure it',
    'возьми результат Sonnet и проверь',
    'возьми результат опуса и проверь',
    'сделай как сказал опус',
    'take the opus output and diff it',
    'use the output from opus',
    'run the opus benchmark',
    'сделай сравнение opus и sonnet',
    'сделай сравнение opus и haiku',
    'запусти бенчмарк опуса',
    'используй sonnet-like style',
    '    use opus',
    "he said 'use opus' yesterday",
    'может, возьмём опус',
    'интересно, стоит ли взять Sonnet',
    '«возьми опус» — так написал Вася',
    'Sonnet написал код, возьми и проверь',
    'запусти тесты, которые опус написал',
    'давай не будем брать опус',
    'переключился на Sonnet вчера',
    'давай подешевле',
    'Почему ты используешь опус',
    'используй opus и sonnet',
    'use opus or sonnet',
    'возьми опуса',
    // Мутанты фикс-раунда 1, каждый пункт гасит одно правило разбора.
    'switch back over to the claude opus',
    'возьми опус-подобный стиль',
    'тесты падают на опусе',
    'на опусе тесты падают',
    'use haikus',
    'возьми опус?',
    "в README строка 'use opus'",
    // Версия за именем приказа не создаёт: без повелительного глагола, с отрицанием, с сущ. за ней.
    'Sonnet 5.5 написал этот код',
    'use sonnet 5.5 output as the baseline',
    'не бери опус 5.5',
    'сравни opus 5.5 и sonnet 5.5',
    'Sonnet 5.5 is good enough',
    'Sonnet v4.5 написал этот код',
    'не бери опус v5.5',
    'use v4.5',
    'use sonnet-like models',
  ])('no order: %s → null', (text) => {
    expect(recogniseModelWords(text)).toBeNull();
  });

  // Формы приказа: повелительное «взять/переключиться/использовать» на модель, без отрицания.
  it.each([
    ['на опусе сделай', 'opus', 'на опусе'],
    ['На Sonnet, пожалуйста: почини тест', 'sonnet', 'На Sonnet'],
    ['почини тест. На хайку.', 'haiku', 'На хайку'],
    ['возьми Sonnet модели не трогай', 'sonnet', 'возьми Sonnet'],
    ['возьми сонет правила поправь', 'sonnet', 'возьми сонет'],
    ['не используй опус, возьми сонет', 'sonnet', 'возьми сонет'],
    ['Почини тест и возьми Sonnet', 'sonnet', 'возьми Sonnet'],
    ['переключитесь на модель опус', 'opus', 'переключитесь на модель опус'],
    ['используй опус для этой задачи', 'opus', 'используй опус'],
    ['поставь хайку', 'haiku', 'поставь хайку'],
    ['работай на опусе', 'opus', 'работай на опусе'],
    ['давай возьмём опус', 'opus', 'возьмём опус'],
    ['use opus for this', 'opus', 'use opus'],
    ['take sonnet', 'sonnet', 'take sonnet'],
    ['pick haiku and fix the test', 'haiku', 'pick haiku'],
    ['switch over to sonnet now', 'sonnet', 'switch over to sonnet'],
    ['Use the opus model for this', 'opus', 'Use the opus'],
    // Ре-ревью раунда 2 (⚪-R3): номер версии за именем семейства приказ не ломает; модель — id
    // семейства (текущая модель его), номер не хранится.
    ['Use Sonnet 5.5', 'sonnet', 'Use Sonnet 5.5'],
    ['Use Opus 5.5', 'opus', 'Use Opus 5.5'],
    ['use Haiku 5.5.', 'haiku', 'use Haiku 5.5'],
    ['возьми опус 5.5 для рефакторинга', 'opus', 'возьми опус 5.5'],
    ['switch to claude-sonnet-5-5 now', 'sonnet', 'switch to claude-sonnet-5-5'],
    ['take Fable 5.2', 'fable', 'take Fable 5.2'],
    // Ре-ревью раунда 3 (⚪-R5): номер с буквой «v» — тоже версия семейства.
    ['use sonnet v4.5', 'sonnet', 'use sonnet v4.5'],
    ['Use Opus V5.5 for the refactor', 'opus', 'Use Opus V5.5'],
    ['switch to sonnet-v4.5', 'sonnet', 'switch to sonnet-v4.5'],
    ['возьми хайку v5', 'haiku', 'возьми хайку v5'],
  ])('order: %s → %s', (text, model, phrase) => {
    expect(recogniseModelWords(text)).toEqual({ model, phrase });
  });

  it('only the listed registry ids are recognised', () => {
    expect(recogniseModelWords('возьми Sonnet', ['opus'])).toBeNull();
    expect(recogniseModelWords('возьми опус', ['opus'])).toEqual({
      model: 'opus',
      phrase: 'возьми опус',
    });
  });
});

describe('modelWordsProblem (the core re-check)', () => {
  it('accepts the phrase found in the same text, the alias and a full name with it', () => {
    const words = { phrase: 'возьми Sonnet', text: 'Почини баг. возьми Sonnet' };
    expect(modelWordsProblem('sonnet', words)).toBeNull();
    expect(modelWordsProblem('claude-sonnet-5-5', words)).toBeNull();
    const versioned = { phrase: 'Use Sonnet 5.5', text: 'Fix the parser. Use Sonnet 5.5' };
    expect(modelWordsProblem('claude-sonnet-5-5', versioned)).toBeNull();
    const vee = { phrase: 'use sonnet v4.5', text: 'Fix the parser, then use sonnet v4.5' };
    expect(modelWordsProblem('claude-sonnet-5-5', vee)).toBeNull();
  });

  it('refuses a phrase missing from the text', () => {
    expect(modelWordsProblem('sonnet', { phrase: 'возьми Sonnet', text: 'почини баг' })).toMatch(
      /is not in the human's text/,
    );
  });

  it('refuses a phrase that sits only inside a pasted block', () => {
    const text = 'из тикета:\n> возьми опус\nсделай как просят';
    expect(modelWordsProblem('opus', { phrase: 'возьми опус', text })).toMatch(
      /holds no order naming a model/,
    );
  });

  it('refuses a command whose model differs from the order', () => {
    expect(modelWordsProblem('opus', { phrase: 'возьми Sonnet', text: 'возьми Sonnet' })).toMatch(
      /names sonnet, the command sets opus/,
    );
  });
});
