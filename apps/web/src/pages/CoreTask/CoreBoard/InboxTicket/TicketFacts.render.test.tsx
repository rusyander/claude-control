import { describe, expect, it } from 'vitest';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { INBOX_NO_REPO_PREFIX } from '@agentdeck/contracts/core/inbox';
import { i18n } from '@shared/config/i18n';
import { CardFactsList } from '../../CoreTaskCardModal/CardFactsList';
import { card, inbox25, JIRA_SOURCE } from '../../model/__fixtures__/inboxCards';
import { inboxTicketContextOf } from '../../model/inboxTicket';
import { BoardCardTile } from '../BoardCardTile';

/**
 * Карточка «Входящих» и её окно (A4, A6): исполнитель и области видны, служебные метки — нет (в
 * окне — приглушены с причиной), причина «нет репозитория» — переводом, английская проза ядра
 * только в подсказке, в окне — кнопка к источникам.
 */

const cards = inbox25();
const ctx = inboxTicketContextOf(cards, [JIRA_SOURCE]);
const NO_REPO = `${INBOX_NO_REPO_PREFIX}PROJ: add it to repos of inbox source jira-main`;

async function render(node: ReactNode, lang = 'ru'): Promise<string> {
  await i18n.changeLanguage(lang);
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>,
  );
}

/** Видимый текст разметки: без тегов и без значений атрибутов (подсказки, data-*). */
const visible = (html: string) => html.replace(/<[^>]*>/g, ' ');

describe('inbox card ticket facts', () => {
  it('the tile names the assignee and the area; the source selector label is not on it', async () => {
    const html = await render(<BoardCardTile card={cards[0]!} onOpen={() => {}} ticketCtx={ctx} />);
    expect(visible(html)).toContain('Иван Смирнов');
    expect(visible(html)).toContain('Фронтенд');
    expect(visible(html)).toContain('PROJ-1 · Ошибка · To Do');
    expect(html).not.toContain('regress-run-07');
    expect(html).not.toContain('sprint-42');
    // Описание кнопки ссылается на строку тикета.
    expect(html).toMatch(/aria-describedby="[^"]+-meta [^"]+-facts"/);
    expect(html.match(/<button/g)).toHaveLength(1);
  });

  it('five shown labels: three on the tile and «+2»', async () => {
    const five = card(31, { labels: ['a1', 'a2', 'a3', 'a4', 'a5'], assignees: ['Олег Ким'] });
    const html = await render(<BoardCardTile card={five} onOpen={() => {}} ticketCtx={ctx} />);
    expect(html).toContain('data-ticket-label="a3"');
    expect(html).not.toContain('data-ticket-label="a4"');
    expect(visible(html)).toContain('+2');
  });

  it('an unassigned ticket says «не назначена»', async () => {
    const html = await render(
      <BoardCardTile card={cards[24]!} onOpen={() => {}} ticketCtx={ctx} />,
    );
    expect(visible(html)).toContain('не назначена');
  });

  it('the author stands under the assignee: «от <имя>», and «by» in English', async () => {
    const html = await render(<BoardCardTile card={cards[0]!} onOpen={() => {}} ticketCtx={ctx} />);
    expect(visible(html)).toContain('от Анна Петрова');
    expect(html).toContain('data-ticket-author="Анна Петрова"');
    const en = await render(
      <BoardCardTile card={cards[0]!} onOpen={() => {}} ticketCtx={ctx} />,
      'en',
    );
    expect(visible(en)).toContain('by Анна Петрова');
    const none = await render(
      <BoardCardTile
        card={card(43, { assignees: ['Олег Ким'] })}
        onOpen={() => {}}
        ticketCtx={ctx}
      />,
    );
    expect(none).not.toContain('data-ticket-author');
  });

  it('a started task keeps the ticket facts: type, assignee, author, but no labels or areas', async () => {
    const started = card(
      44,
      {
        assignees: ['Иван Смирнов', 'Олег Ким'],
        author: 'Анна Петрова',
        type: 'Bug',
        labels: ['frontend', 'sprint-42'],
      },
      { kind: 'task', id: 't-44', taskId: 't-44', column: 'work' },
    );
    const html = await render(<BoardCardTile card={started} onOpen={() => {}} ticketCtx={ctx} />);
    expect(html).toContain('data-ticket-facts');
    expect(visible(html)).toContain('PROJ-44 · Bug');
    expect(visible(html)).toContain('Иван Смирнов');
    expect(visible(html)).toContain('+1');
    expect(visible(html)).toContain('от Анна Петрова');
    expect(html).not.toContain('data-ticket-labels');
    expect(html).not.toContain('data-ticket-areas');
    // Задача без блока свойств остаётся прежней.
    const bare = card(45, undefined, { kind: 'task', id: 't-45', taskId: 't-45', column: 'work' });
    expect(
      await render(<BoardCardTile card={bare} onOpen={() => {}} ticketCtx={ctx} />),
    ).not.toContain('data-ticket-facts');
  });

  it('the source chip names the system and the project; a source without a project keeps its word', async () => {
    const jira = await render(<BoardCardTile card={cards[0]!} onOpen={() => {}} ticketCtx={ctx} />);
    expect(visible(jira)).toContain('Jira · PROJ');
    expect(jira).toContain('data-board-card-source="jira:PROJ"');
    const forge = card(
      46,
      { assignees: [] },
      { source: { kind: 'forge', system: 'gitlab', key: 'group/sub/app#12', title: 'x' } },
    );
    const gl = await render(<BoardCardTile card={forge} onOpen={() => {}} ticketCtx={ctx} />);
    expect(visible(gl)).toContain('GitLab · group/sub/app');
    const manual = card(47, { assignees: [] }, { source: { kind: 'manual', title: 'x' } });
    const m = await render(<BoardCardTile card={manual} onOpen={() => {}} ticketCtx={ctx} />);
    expect(visible(m)).toContain('вручную');
    expect(m).toContain('data-board-card-source="manual"');
  });

  it('a card without a ticket block renders the title as before', async () => {
    const html = await render(<BoardCardTile card={card(40)} onOpen={() => {}} ticketCtx={ctx} />);
    expect(html).not.toContain('data-ticket-facts');
    expect(visible(html)).toContain('Тикет 40');
  });
});

describe('inbox entry reason', () => {
  const blocked = card(41, { assignees: ['Олег Ким'] }, { reason: NO_REPO });

  it('the tile shows the translated reason; the core prose is only the hint', async () => {
    const html = await render(<BoardCardTile card={blocked} onOpen={() => {}} ticketCtx={ctx} />);
    expect(visible(html)).toContain(
      'Нет локального репозитория для проекта PROJ — привяжите его в источниках',
    );
    expect(visible(html)).not.toContain('no local repository');
    expect(html).toContain(`title="${NO_REPO}"`);
  });

  it('the English panel translates it too', async () => {
    const html = await render(
      <BoardCardTile card={blocked} onOpen={() => {}} ticketCtx={ctx} />,
      'en',
    );
    expect(visible(html)).toContain(
      'No local repository for project PROJ — link it in the sources',
    );
    expect(visible(html)).not.toContain('no local repository for PROJ:');
  });

  it('the window shows the translation and a button that opens the sources', async () => {
    const html = await render(
      <CardFactsList card={blocked} view={undefined} ticketCtx={ctx} onOpenSources={() => {}} />,
    );
    expect(visible(html)).toContain('Нет локального репозитория для проекта PROJ');
    expect(visible(html)).not.toContain('no local repository');
    expect(html).toContain('data-card-open-sources="jira-main"');
    expect(visible(html)).toContain('Открыть источники');
  });
});

describe('inbox card window ticket rows', () => {
  it('assignee, author, tracker status, area and every label; hidden ones muted with the reason', async () => {
    const html = await render(<CardFactsList card={cards[4]!} view={undefined} ticketCtx={ctx} />);
    expect(html).toContain('data-card-fact="assignee"');
    expect(visible(html)).toContain('Анна Петрова');
    expect(visible(html)).toContain('To Do · Ошибка · Medium');
    expect(html).toContain('data-card-label="regress-run-07" data-card-label-class="selector"');
    expect(visible(html)).toContain(
      'не на карточке: метка отбора источника — есть у каждой его карточки',
    );
    expect(html).toContain('data-card-label-class="common"');
  });

  it('the source link carries the window link class', async () => {
    const linked = card(
      42,
      {},
      {
        source: {
          kind: 'tracker',
          key: 'PROJ-42',
          url: 'https://tracker.example.com/browse/PROJ-42',
          title: 't',
        },
      },
    );
    const html = await render(<CardFactsList card={linked} view={undefined} />);
    expect(html).toMatch(
      /<a href="https:\/\/tracker\.example\.com\/browse\/PROJ-42"[^>]*class="[^"]*link/,
    );
  });
});
