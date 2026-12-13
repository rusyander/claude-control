import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { i18n } from '@shared/config/i18n';
import type { BoardCard } from '@agentdeck/contracts/core/board';
import { card, inbox25, JIRA_SOURCE } from '../../model/__fixtures__/inboxCards';
import { facetsOf } from '../../model/inboxFilter';
import {
  EMPTY_INBOX_FILTER,
  type InboxFilter as Filter,
  type InboxFilterContext,
} from '../../model/inboxFilter.types';
import { inboxTicketContextOf } from '../../model/inboxTicket';
import { BoardColumns } from '../BoardColumns';
import { InboxFilter } from './InboxFilter';

/** Строка фильтра «Входящих» (A5): счёт «показано N из M», сброс выключен без выбора, пометка служебных. */

const cards = inbox25();
const ctx: InboxFilterContext = {
  ...inboxTicketContextOf(cards, [JIRA_SOURCE]),
  areaName: (a) => a,
};

async function render(filter: Filter, shown: number, list: BoardCard[] = cards) {
  await i18n.changeLanguage('ru');
  return renderToStaticMarkup(
    <InboxFilter
      filter={filter}
      facets={facetsOf(list, filter, ctx)}
      shown={shown}
      total={list.length}
      areaName={ctx.areaName}
      onChange={() => {}}
      onReset={() => {}}
    />,
  );
}

describe('inbox filter row', () => {
  it('without a selection the count reads 25 of 25 and reset is disabled', async () => {
    const html = await render(EMPTY_INBOX_FILTER, 25);
    expect(html).toContain('Показано 25 из 25');
    expect(html).toContain('role="status"');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*data-inbox-filter-reset/);
  });

  it('with a selection the count narrows and reset is enabled', async () => {
    const html = await render({ ...EMPTY_INBOX_FILTER, assignees: ['none'] }, 2);
    expect(html).toContain('Показано 2 из 25');
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*data-inbox-filter-reset/);
    expect(html).toContain('data-multi-pick-chip="none"');
    expect(html).toContain('Не назначена · 2');
  });

  it('an area label is not called «служебная»; a common label is', async () => {
    // frontend на плитке видна областью «Фронтенд» — это не служебная метка; sprint-42 на 15 из 25 — общая.
    const html = await render({ ...EMPTY_INBOX_FILTER, labels: ['frontend', 'sprint-42'] }, 6);
    expect(html).toContain('frontend · 6<');
    expect(html).not.toContain('frontend · 6 · служебная');
    expect(html).toContain('sprint-42 · 15 · служебная');
  });

  it('the search field takes no more characters than the filter reads (200)', async () => {
    const html = await render(EMPTY_INBOX_FILTER, 25);
    expect(html).toMatch(/<input[^>]*type="search"[^>]*maxlength="200"/i);
  });
});

/** Смешанные «Входящие»: Jira PROJ и OPS, GitLab group/app (MR на ревью и ошибка по метке). */
const mixed: BoardCard[] = [
  card(1, { type: 'Bug', author: 'Анна Петрова' }, { preset: 'bug-fix' }),
  card(2, { type: 'Story', author: 'Олег Ким' }, { source: tracker('OPS-2') }),
  card(3, { assignees: ['Иван Смирнов'] }, { preset: 'bug-fix', source: forge('group/app#3') }),
  card(4, { assignees: ['Иван Смирнов'] }, { preset: 'review-link', source: forge('group/app!4') }),
];

function tracker(key: string): BoardCard['source'] {
  return { kind: 'tracker', system: 'jira', key, title: key };
}

function forge(key: string): BoardCard['source'] {
  return { kind: 'forge', system: 'gitlab', key, title: key };
}

describe('inbox filter row: source, project, type, people', () => {
  it('the row holds the controls in the agreed order, each with its QA attribute', async () => {
    const html = await render(EMPTY_INBOX_FILTER, 4, mixed);
    const order = [
      'data-inbox-filter-search',
      'data-inbox-filter-sources',
      'data-inbox-filter-projects',
      'data-inbox-filter-types',
      'data-inbox-filter-assignee',
      'data-inbox-filter-author',
      'data-inbox-filter-labels',
      'data-inbox-filter-areas',
    ].map((mark) => html.indexOf(mark));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('chips read the facet labels: system words, «Дефект (тип или метка)», «MR на ревью»', async () => {
    const bySource = await render({ ...EMPTY_INBOX_FILTER, sources: ['jira', 'gitlab'] }, 4, mixed);
    expect(bySource).toContain('Jira · 2');
    expect(bySource).toContain('GitLab · 2');
    const html = await render(
      { ...EMPTY_INBOX_FILTER, types: ['@defect', '@mr'], projects: ['gitlab:group/app'] },
      2,
      mixed,
    );
    // Тип считается при выбранном проекте: ошибка по метке и MR на ревью — по одному.
    expect(html).toContain('Дефект (тип или метка) · 1');
    expect(html).toContain('MR на ревью · 1');
    // Проекты двух систем рядом — у названия есть система.
    expect(html).toContain('GitLab · group/app · 2');
  });

  it('with one system only the project is named without a prefix', async () => {
    const onlyJira = mixed.filter((c) => c.source?.kind === 'tracker');
    const html = await render({ ...EMPTY_INBOX_FILTER, projects: ['jira:PROJ'] }, 1, onlyJira);
    expect(html).toContain('PROJ · 1');
    expect(html).not.toContain('Jira · PROJ');
  });

  it('assignees and authors are pickers with several values, not selects', async () => {
    const html = await render(
      {
        ...EMPTY_INBOX_FILTER,
        assignees: ['none', 'p:Иван Смирнов'],
        authors: ['Анна Петрова', 'Олег Ким'],
      },
      4,
      mixed,
    );
    expect(html).not.toContain('<select');
    expect(html).toContain('data-multi-pick-chip="p:Иван Смирнов"');
    expect(html).toContain('data-multi-pick-chip="p:Анна Петрова"');
    expect(html).toContain('data-multi-pick-chip="p:Олег Ким"');
  });
});

describe('inbox column under the filter', () => {
  it('the badge reads «N из M» and an emptied column offers to reset the filter', async () => {
    await i18n.changeLanguage('ru');
    const html = renderToStaticMarkup(
      <BoardColumns
        cards={[card(99, { labels: ['x'] }, { column: 'queue' })]}
        onOpen={() => {}}
        ticketCtx={ctx}
        totals={{ inbox: 25 }}
        onResetFilter={() => {}}
      />,
    );
    expect(html).toContain('0 из 25');
    expect(html).toContain('Колонка «Входящие», показано 0 из 25');
    expect(html).toContain('Ничего не подходит под фильтр');
    expect(html).toContain('Сбросить фильтр');
  });
});
