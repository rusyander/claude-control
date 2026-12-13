import type { BoardCard, BoardTicket } from '@agentdeck/contracts/core/board';
import type { InboxSource } from '@agentdeck/contracts/core/inbox';

/** Источник с меткой отбора `regress-run-07` — она есть у каждой его карточки. */
export const JIRA_SOURCE: InboxSource = {
  id: 'jira-main',
  system: 'jira',
  enabled: true,
  repos: {},
  jira: { labels: ['regress-run-07'], assignedToMe: false },
};

export function card(
  n: number,
  ticket?: Partial<BoardTicket>,
  over: Partial<BoardCard> = {},
): BoardCard {
  return {
    kind: 'entry',
    id: `e-${n}`,
    entryId: `e-${n}`,
    column: 'inbox',
    title: `Тикет ${n}`,
    stop: 'mr',
    waiting: false,
    questions: 0,
    takeover: null,
    moves: [],
    createdAt: n,
    source: {
      kind: 'tracker',
      system: 'jira-main',
      key: `PROJ-${n}`,
      title: `Тикет ${n}`,
    },
    ...(ticket
      ? {
          ticket: {
            assignees: [],
            labels: [],
            components: [],
            ...ticket,
          },
        }
      : {}),
    ...over,
  };
}

/**
 * 25 карточек «Входящих»: `regress-run-07` на всех (метка отбора), `sprint-42` на 15 из 25 (60 % —
 * общая), `bug` на 5, `frontend` на 6 (область целиком), `chat-ui` на 4 (область по хвосту, видна),
 * `payments` на 3. Приоритет `Medium` у всех, кроме PROJ-3 (`High`). Двое без исполнителя (PROJ-24,
 * PROJ-25), автор — Анна у нечётных, Олег у чётных.
 */
export function inbox25(): BoardCard[] {
  return Array.from({ length: 25 }, (_, i) => {
    const n = i + 1;
    const labels = ['regress-run-07'];
    if (n <= 15) labels.push('sprint-42');
    if (n % 5 === 0) labels.push('bug');
    if (n <= 6) labels.push('frontend');
    if (n >= 7 && n <= 10) labels.push('chat-ui');
    if (n >= 11 && n <= 13) labels.push('payments');
    return card(n, {
      labels,
      assignees: n >= 24 ? [] : [n % 2 ? 'Иван Смирнов' : 'Мария Ёлкина'],
      author: n % 2 ? 'Анна Петрова' : 'Олег Ким',
      priority: n === 3 ? 'High' : 'Medium',
      status: 'To Do',
      type: 'Ошибка',
      components: n === 12 ? ['Платежи'] : [],
    });
  });
}
