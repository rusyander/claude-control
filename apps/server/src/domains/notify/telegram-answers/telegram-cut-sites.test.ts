import { describe, expect, it } from 'vitest';
import { askOfTool } from '../turn-end/turn-text.ts';
import { safeDetail } from '../telegram-api.ts';
import { composeRich } from '../telegram-text.ts';
import { digestParts } from '../telegram-notices/compose.ts';
import { summaryOf } from './collect.ts';
import { essenceLine, messageText } from './compose.ts';
import { chatName } from './replies.ts';
import type { SentItem, SentMessage } from './telegram-answers.types.ts';

/**
 * Каждое место, где Telegram-текст режется по длине, не оставляет одинокий суррогат: граница
 * приходится на середину пары (эмодзи), и результат содержит пару целиком или не содержит вовсе.
 * Откат любого места на `slice` по единицам UTF-16 краснит свой случай.
 *
 * @covers src/domains/notify/telegram-answers/compose.ts
 */

const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const A = 'а';

describe('cuts by length never leave half an emoji', () => {
  it('tool summary of a pending ask (400 units, collect.ts)', () => {
    const cut = summaryOf({ command: `${A.repeat(398)}😀😀${A.repeat(20)}` });
    expect(cut).toBe(`${A.repeat(398)}…`);
    expect(cut).not.toMatch(LONE);
  });

  it('chat name in a bot reply (60 units, replies.ts)', () => {
    const name = chatName({ chatId: '1', title: `${A.repeat(58)}😀😀` });
    expect(name).toBe(`${A.repeat(58)}…`);
    expect(name).not.toMatch(LONE);
  });

  it('a digest line longer than the limit (telegram-notices/compose.ts)', () => {
    const parts = digestParts([`${A.repeat(38)}😀😀`], 50);
    const text = parts.map((p) => p.text).join('\n');
    expect(text).toContain(`${A.repeat(38)}…`);
    expect(text).not.toMatch(LONE);
  });

  it('the essence line of a card (compose.ts essenceLine)', () => {
    const line = essenceLine(`${A.repeat(38)}😀😀`, 39);
    expect(line).toContain(`${A.repeat(38)}…`);
    expect(line).not.toMatch(LONE);
  });

  it('the question and the tool name of a rich notice (telegram-text.ts)', () => {
    const question = composeRich({ kind: 'question', question: `${A.repeat(299)}😀😀 хвост` });
    expect(question).toContain(`${A.repeat(299)}…полностью в панели`);
    expect(question).not.toMatch(LONE);
    const permission = composeRich({ kind: 'permission', toolName: `${A.repeat(198)}😀😀` });
    expect(permission).toContain(`${A.repeat(198)}…`);
    expect(permission).not.toMatch(LONE);
  });

  it('the question of a tool-asked card (turn-text.ts)', () => {
    const { ask } = askOfTool(`${A.repeat(298)}😀😀`);
    expect(ask).toBe(`${A.repeat(298)}…`);
    expect(ask).not.toMatch(LONE);
  });

  it('the failure detail of the Bot API (telegram-api.ts, 300 units)', () => {
    const detail = safeDetail(`${A.repeat(299)}😀😀`);
    expect(detail).toBe(A.repeat(299));
    expect(detail).not.toMatch(LONE);
  });

  it('the last-resort cut of a whole message that does not fit (compose.ts clipHtmlSafe)', () => {
    // Строки итога из одних эмодзи: хвост режется шагами по 100 единиц, и граница обязана пройти
    // между парами при любом числе строк.
    for (let count = 120; count < 130; count += 1) {
      const items = Array.from(
        { length: count },
        (_, i): SentItem =>
          ({
            key: `k${i}`,
            target: { kind: 'relayQuestion', toolUseId: `t${i}` },
            openId: '',
            text: '😀'.repeat(60),
            state: 'done',
            outcome: '✅ Разрешено 15:54',
          }) as SentItem,
      );
      const message = {
        sid: 's',
        chatId: '1',
        messageId: 1,
        nonce: 'n',
        sentAt: '2026-11-22T10:00:00.000Z',
        items,
        actions: {},
        nextAction: 0,
      } as SentMessage;
      const text = messageText(message);
      expect(text.length).toBeLessThanOrEqual(3900);
      expect(text).not.toMatch(LONE);
    }
  });
});
