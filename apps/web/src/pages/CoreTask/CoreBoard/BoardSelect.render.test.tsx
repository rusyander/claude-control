import { describe, expect, it } from 'vitest';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { i18n } from '@shared/config/i18n';
import { card } from '../model/__fixtures__/inboxCards';
import { BoardCardTile } from './BoardCardTile';
import { BoardColumns } from './BoardColumns';

/**
 * Выбор карточек на разметке: чекбокс только у записи с разрешённым ходом, рядом с кнопкой
 * карточки, а не внутри неё; выбранная плитка и «Выбрать все» колонки. Полоса действий — `BulkBar.render.test.tsx`.
 */

async function render(node: ReactNode, lang = 'ru'): Promise<string> {
  await i18n.changeLanguage(lang);
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>,
  );
}

const entry = card(1, { assignees: ['Олег Ким'] }, { moves: ['queue', 'rejected'] });
const noop = () => {};

describe('tile selection markup', () => {
  it('a selectable entry has a checkbox beside the card button, never inside it', async () => {
    const html = await render(<BoardCardTile card={entry} onOpen={noop} onSelect={noop} />);
    expect(html).toContain('data-board-card-wrap="e-1"');
    expect(html).toContain('data-board-card-select="e-1"');
    expect(html).toContain('aria-label="Выбрать «Тикет 1»"');
    const button = html.slice(html.indexOf('<button'), html.indexOf('</button>'));
    expect(button).not.toContain('<input');
    expect(html.match(/<button/g)).toHaveLength(1);
  });

  it('no checkbox on a task, on an entry without moves, or on a board that cannot select', async () => {
    const task = card(2, undefined, { kind: 'task', moves: [] });
    const frozen = card(3, undefined, { moves: [] });
    expect(await render(<BoardCardTile card={task} onOpen={noop} onSelect={noop} />)).not.toContain(
      'data-board-card-select',
    );
    expect(
      await render(<BoardCardTile card={frozen} onOpen={noop} onSelect={noop} />),
    ).not.toContain('data-board-card-select');
    expect(await render(<BoardCardTile card={entry} onOpen={noop} />)).not.toContain(
      'data-board-card-select',
    );
  });

  it('the selected tile says so on the wrapper and the checkbox is checked', async () => {
    const html = await render(
      <BoardCardTile card={entry} onOpen={noop} onSelect={noop} selected />,
    );
    expect(html).toContain('data-board-card-selected="true"');
    expect(html).toMatch(/<input[^>]*checked/);
    const plain = await render(<BoardCardTile card={entry} onOpen={noop} onSelect={noop} />);
    expect(plain).not.toContain('data-board-card-selected');
  });

  it('the English panel names the checkbox in English', async () => {
    const html = await render(<BoardCardTile card={entry} onOpen={noop} onSelect={noop} />, 'en');
    expect(html).toContain('aria-label="Select «Тикет 1»"');
  });
});

describe('column «select all»', () => {
  const cards = [card(1), card(2), card(3, undefined, { moves: [] })].map((c) => ({
    ...c,
    moves: c.id === 'e-3' ? [] : (['queue'] as const).slice(),
  }));

  it('counts only what can be selected and offers the filtered wording when the column is narrowed', async () => {
    const all = await render(
      <BoardColumns
        cards={cards}
        onOpen={noop}
        ticketCtx={{ classes: new Map(), modalPriority: null }}
        onSelect={noop}
        onSelectColumn={noop}
        selection={new Set()}
      />,
    );
    expect(all).toContain('data-board-column-select-all="inbox"');
    expect(all).toContain('Выбрать все (2)');
    const narrowed = await render(
      <BoardColumns
        cards={cards}
        onOpen={noop}
        ticketCtx={{ classes: new Map(), modalPriority: null }}
        totals={{ inbox: 9 }}
        onSelect={noop}
        onSelectColumn={noop}
        selection={new Set()}
      />,
    );
    expect(narrowed).toContain('Выбрать все отфильтрованные (2)');
  });

  it('no button on a board without selection, and the selecting mark follows the selection', async () => {
    const props = { cards, onOpen: noop, ticketCtx: { classes: new Map(), modalPriority: null } };
    expect(await render(<BoardColumns {...props} />)).not.toContain('data-board-column-select-all');
    const on = await render(
      <BoardColumns
        {...props}
        onSelect={noop}
        onSelectColumn={noop}
        selection={new Set(['e-1'])}
      />,
    );
    expect(on).toContain('data-board-selecting');
    const off = await render(
      <BoardColumns {...props} onSelect={noop} onSelectColumn={noop} selection={new Set()} />,
    );
    expect(off).not.toContain('data-board-selecting');
  });
});
