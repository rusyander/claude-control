import { describe, expect, it } from 'vitest';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from '@tanstack/react-router';
import type { BoardCard } from '@agentdeck/contracts/core/board';
import { useBoardMove } from '@entities/CoreTask';
import { i18n } from '@shared/config/i18n';
import { inbox25, JIRA_SOURCE } from '../model/__fixtures__/inboxCards';
import { inboxTicketContextOf } from '../model/inboxTicket';
import { CardFactsList } from './CardFactsList';
import { CardTicketFacts } from './CardTicketFacts';
import { CardMoves } from './CardMoves';

/**
 * Окно карточки по частям (без портала окна — статичная разметка его не рисует): факта нет —
 * «нет данных», а не 0; кнопки ходов — ровно разрешённые ядром.
 */

const entry: BoardCard = {
  kind: 'entry',
  id: 'e1',
  entryId: 'e1',
  column: 'inbox',
  title: 'Queued work',
  state: 'inbox',
  stop: 'plan',
  preset: 'feature',
  source: { kind: 'manual', title: 'Queued work' },
  waiting: false,
  questions: 0,
  takeover: null,
  moves: ['queue', 'rejected'],
  createdAt: 1_700_000_000_000,
};

async function render(node: ReactNode): Promise<string> {
  await i18n.changeLanguage('ru');
  const router = createRouter({
    routeTree: createRootRoute({ component: () => node }),
    history: createMemoryHistory({ initialEntries: ['/core'] }),
  });
  await router.load();
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

/** Ход живёт на доске; в тесте частей — свой, как его даёт доска. */
function Moves(props: { card: BoardCard; column: readonly BoardCard[]; stale?: boolean }) {
  return <CardMoves {...props} move={useBoardMove()} />;
}

const fact = (html: string, name: string) =>
  html.match(new RegExp(`data-card-fact="${name}"[^>]*>(.*?)</dd>`))?.[1] ?? '';

describe('core card modal parts', () => {
  it('an entry without a task view shows «нет данных» for spend, agents and progress, never 0', async () => {
    const html = await render(<CardFactsList card={entry} view={undefined} />);
    for (const name of ['spend', 'agents', 'progress', 'estimate', 'mr']) {
      expect(fact(html, name)).toContain('нет данных');
      expect(fact(html, name)).not.toMatch(/\b0\b/);
    }
    expect(fact(html, 'stage')).toContain('Входящие');
    expect(fact(html, 'stop')).toContain('до плана');
    // Пресет — подписью окна выбора «Сценарий», не голым id ядра.
    expect(fact(html, 'scenario')).toContain('Новая возможность');
    expect(fact(html, 'scenario')).not.toContain('feature');
  });

  it('only the moves the core allowed render as buttons', async () => {
    const html = await render(<Moves card={entry} column={[entry]} />);
    expect(html).toContain('data-card-move="queue"');
    expect(html).toContain('data-card-move="rejected"');
    expect(html).not.toContain('data-card-move="work"');
    expect(html).not.toContain('data-card-move="inbox"');
    expect(html).not.toContain('data-card-move="up"');
  });

  it('a card with no allowed moves says the core moves its stage', async () => {
    const html = await render(<Moves card={{ ...entry, moves: [] }} column={[entry]} />);
    expect(html).toContain('data-card-moves-none');
    expect(html).not.toContain('data-card-move=');
  });

  it('a window held on a stale snapshot draws no move buttons and no «no moves» line', async () => {
    const html = await render(<Moves card={entry} column={[entry]} stale />);
    expect(html).not.toContain('data-card-move=');
    expect(html).not.toContain('data-card-moves-none');
  });

  it('why a label is off the card is visible text beside it, not only a hover title', async () => {
    // regress-run-07 — метка отбора источника, bug — метка ошибки: обе скрыты с плитки.
    const cards = inbox25();
    const ctx = inboxTicketContextOf(cards, [JIRA_SOURCE]);
    const html = await render(<CardTicketFacts card={cards[4]!} ctx={ctx} />);
    // Строка одной причины — от её маркера до маркера следующей (или конца разметки).
    const row = (cls: string) =>
      html.match(
        new RegExp(`data-card-label-reason="${cls}"(.*?)(?=data-card-label-reason|$)`),
      )?.[1] ?? '';
    expect(row('selector')).toContain('regress-run-07');
    expect(row('selector')).toMatch(
      />не на карточке: метка отбора источника — есть у каждой его карточки</,
    );
    expect(row('bug')).toContain('>bug<');
    expect(row('bug')).toMatch(/>не на карточке: метка ошибки — её уже учёл сценарий</);
    // sprint-42 — на 15 из 25 карточек: правило — половина и больше, текст говорит то же.
    expect(row('common')).toContain('>sprint-42<');
    expect(row('common')).toMatch(/>не на карточке: есть на половине карточек входящих и больше/);
  });
});
