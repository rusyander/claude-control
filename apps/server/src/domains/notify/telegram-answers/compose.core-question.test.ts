import { describe, expect, it } from 'vitest';
import { coreAskTelegramText } from '../core-notice.ts';
import { CORE_QUESTION_LIMIT, MESSAGE_LIMIT, clip, renderItem, sentItemOf } from './compose.ts';
import type { AskTarget, PendingAskItem } from './telegram-answers.types.ts';

/**
 * Вопрос ядра после «Шаг исчерпал круги» несёт до пяти открытых требований зоны по 120 знаков
 * (`conductor/next/answers.ts`, справка «Ядро» называет «не больше пяти»). Бот резал вопрос на 300
 * знаках — в сообщение попадала одна-две строки; потолок вопроса ядра шире, а обычный вопрос
 * агента режется по-прежнему.
 *
 * @covers src/domains/notify/telegram-answers/compose.ts
 */

const ROW = (n: number) => `R${n} «${`требование ${n} `.padEnd(119, 'х')}…»`;
const CORE_QUESTION =
  `Шаг «Работа» исчерпал круги (3). Что дальше? Открытые требования: ` +
  [1, 2, 3, 4, 5].map(ROW).join('; ') +
  ' и ещё 2.';

function pending(target: AskTarget, question: string): PendingAskItem {
  return {
    key: 'k',
    target,
    openId: '',
    source: { project: 'shop', chatTitle: '', cli: '', app: 'agentdeck' },
    askedAt: '2026-11-22T10:00:00.000Z',
    immediate: true,
    questions: [{ question, options: [{ label: 'Продолжить' }] }],
  };
}
const coreTarget = (question: string): AskTarget => ({
  kind: 'coreAsk',
  taskId: 't1',
  askId: 'a1',
  cmdIds: ['c0', 'c1'],
  question,
  freeText: false,
});

describe('telegram question card: the length cap of a core question', () => {
  it('a core question keeps all five open requirements and the count of the rest, with no cut mark', () => {
    expect(CORE_QUESTION.length).toBeGreaterThan(600);
    const text = renderItem(sentItemOf(pending(coreTarget(CORE_QUESTION), CORE_QUESTION)), {
      details: true,
    });
    for (const n of [1, 2, 3, 4, 5]) expect(text).toContain(`R${n} `);
    expect(text).toContain('и ещё 2.');
    expect(text).not.toContain('полностью в панели');
    expect(text.length).toBeLessThan(MESSAGE_LIMIT);
  });

  it('five open requirements of 120 code points each, all outside the BMP (2 units each), still fit whole', () => {
    // Ядро режет требование по кодовым точкам (`OPEN_TEXT_MAX`), Telegram считает единицы UTF-16.
    const row = (n: number) => `R${n} «${'😀'.repeat(119)}…»`;
    const question =
      `Шаг «Работа» исчерпал круги (3). Что дальше? Открытые требования: ` +
      [1, 2, 3, 4, 5].map(row).join('; ') +
      ' и ещё 2.';
    expect(question.length).toBeGreaterThan(1000);
    expect(question.length).toBeLessThanOrEqual(CORE_QUESTION_LIMIT);
    const text = renderItem(sentItemOf(pending(coreTarget(question), question)), {
      details: true,
    });
    for (const n of [1, 2, 3, 4, 5]) expect(text).toContain(`R${n} `);
    expect(text).toContain('и ещё 2.');
    expect(text).not.toContain('полностью в панели');
  });

  it('F-97: the cap is exact — 1000 characters stay whole, 1001 are cut with the tail', () => {
    const render = (question: string) =>
      renderItem(sentItemOf(pending(coreTarget(question), question)), { details: true });
    const exact = `Ш${'а'.repeat(CORE_QUESTION_LIMIT - 1)}`;
    const over = `${exact}б`;
    expect(exact).toHaveLength(CORE_QUESTION_LIMIT);
    expect(render(exact)).toContain(exact);
    expect(render(exact)).not.toContain('полностью в панели');
    const cut = render(over);
    expect(cut).not.toContain(over);
    expect(cut).toContain(`${exact}…полностью в панели`);
  });

  it('F-25: the text-only core question (no buttons) keeps all five open requirements too', () => {
    const text = coreAskTelegramText(
      {
        taskId: '0198a000-0000-7000-8000-000000000001',
        askId: '0198a000-0000-7000-8000-000000000002',
        kind: 'ask',
        title: 'Задача',
        deepLink: 'http://127.0.0.1:8888/core?id=t1&ask=a1',
      },
      CORE_QUESTION,
    );
    for (const n of [1, 2, 3, 4, 5]) expect(text).toContain(`R${n} `);
    expect(text).toContain('и ещё 2.');
  });

  it('a cut never leaves a lone surrogate: an emoji across the boundary goes out whole or not at all', () => {
    const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
    const render = (question: string) =>
      renderItem(sentItemOf(pending(coreTarget(question), question)), { details: true });
    // Эмодзи занимает единицы 999 и 1000 (0-based): граница 1000 приходится ровно на середину пары.
    const straddle = `${'а'.repeat(CORE_QUESTION_LIMIT - 1)}😀хвост`;
    expect(straddle.charCodeAt(CORE_QUESTION_LIMIT - 1)).toBe(0xd83d);
    const cut = render(straddle);
    expect(cut).not.toMatch(lone);
    expect(cut).toContain('…полностью в панели');
    expect(cut).not.toContain('😀');
    // Сама пара целиком до границы остаётся в тексте.
    const fits = `${'а'.repeat(CORE_QUESTION_LIMIT - 2)}😀хвост`;
    expect(render(fits)).toContain('😀…полностью в панели');
    // `clip` режет по тому же правилу.
    expect(clip(`${'а'.repeat(298)}😀😀`, 300)).not.toMatch(lone);
    expect(clip(`${'а'.repeat(298)}😀😀`, 300)).toBe(`${'а'.repeat(298)}…`);
    expect(clip(`ab${'😀'.repeat(5)}`, 5)).toBe('ab😀…');
  });

  it('an ordinary agent question is still cut at 300 characters with the panel mark', () => {
    const long = `Вопрос агента ${'я'.repeat(600)}`;
    const target: AskTarget = { kind: 'relayQuestion', toolUseId: 'tu1' };
    const text = renderItem(sentItemOf(pending(target, long)), { details: true });
    expect(text).toContain('…полностью в панели');
    expect(text).not.toContain('я'.repeat(400));
  });
});
