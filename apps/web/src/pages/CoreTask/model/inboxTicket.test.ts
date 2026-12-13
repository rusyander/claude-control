import { describe, expect, it } from 'vitest';
import { card, inbox25, JIRA_SOURCE } from './__fixtures__/inboxCards';
import { areaLabel, inboxTicketContextOf, modalPriorityOf, ticketView } from './inboxTicket';

describe('inbox ticket view', () => {
  const cards = inbox25();
  const ctx = inboxTicketContextOf(cards, [JIRA_SOURCE]);

  it('«frontend» becomes an area chip and leaves the labels; «chat-ui» gives frontend and stays', () => {
    expect(ticketView(cards[0]!, ctx)).toMatchObject({ areas: ['frontend'], shown: [] });
    expect(ticketView(cards[7]!, ctx)).toMatchObject({ areas: ['frontend'], shown: ['chat-ui'] });
  });

  it('hidden labels keep their class for the window', () => {
    expect(ticketView(cards[4]!, ctx)!.hidden).toEqual([
      { label: 'regress-run-07', cls: 'selector' },
      { label: 'sprint-42', cls: 'common' },
      { label: 'bug', cls: 'bug' },
      { label: 'frontend', cls: 'area' },
    ]);
  });

  it('the meta line skips the inbox-typical priority and keeps an unusual one', () => {
    expect(modalPriorityOf(cards)).toBe('Medium');
    expect(ticketView(cards[0]!, ctx)!.meta).toEqual(['PROJ-1', 'Ошибка', 'To Do']);
    expect(ticketView(cards[2]!, ctx)!.meta).toEqual(['PROJ-3', 'Ошибка', 'To Do', 'High']);
  });

  it('assignee, extra assignees, author; no assignee is null', () => {
    const many = card(30, { assignees: ['А', 'Б', 'В'], author: 'Г' });
    expect(ticketView(many, ctx)).toMatchObject({ assignee: 'А', moreAssignees: 2, author: 'Г' });
    expect(ticketView(cards[24]!, ctx)).toMatchObject({ assignee: null, moreAssignees: 0 });
  });

  it('five shown labels: three on the card, «+2» for the rest', () => {
    const five = card(31, { labels: ['a1', 'a2', 'a3', 'a4', 'a5'] });
    expect(ticketView(five, ctx)).toMatchObject({ extraCount: 2 });
  });

  it('a card without a ticket block has no view (it renders as before)', () => {
    expect(ticketView(card(32), ctx)).toBeNull();
  });

  it('a tracker component is an area as is; a dictionary area label is translated', () => {
    expect(ticketView(cards[11]!, ctx)!.areas).toEqual(['c:Платежи']);
    expect(areaLabel('c:Платежи', () => 'x')).toBe('Платежи');
    expect(areaLabel('frontend', (id) => `«${id}»`)).toBe('«frontend»');
  });
});
