import type { BoardCard, BoardTicket } from '@agentdeck/contracts/core/board';
import {
  applyInboxFilter,
  areasOf,
  boardProjectOf,
  boardProjectValueOf,
  boardSystemOf,
  boardTypesOf,
  EMPTY_INBOX_FILTER,
  facetsOf,
  isActive,
  labelClassesOf,
  modalPriorityOf,
  normalize,
  type InboxFilter,
  type InboxFilterContext,
} from '@agentdeck/contracts/core/board-filter';
import type { InboxSource } from '@agentdeck/contracts/core/inbox';
import { describe, expect, it } from 'vitest';

/**
 * Один фильтр доски для панели и ассистента (`core/board-filter`): измерения, ИЛИ внутри и И между,
 * каскад проектов, псевдотипы `@defect`/`@mr`, счёт вариантов без своего измерения. Контракты
 * проверяются здесь: у пакета нет своего прогона, как и у остальных проверок `core/*`.
 */

const JIRA_SOURCE: InboxSource = {
  id: 'jira-main',
  system: 'jira',
  enabled: true,
  repos: {},
  jira: { labels: ['regress-run-07'], assignedToMe: false },
};

function card(n: number, ticket?: Partial<BoardTicket>, over: Partial<BoardCard> = {}): BoardCard {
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
    source: { kind: 'tracker', system: 'jira-main', key: `PROJ-${n}`, title: `Тикет ${n}` },
    ...(ticket ? { ticket: { assignees: [], labels: [], components: [], ...ticket } } : {}),
    ...over,
  };
}

/** 25 карточек «Входящих»: те же доли, что на доске справки (метки, исполнители, авторы). */
function inbox25(): BoardCard[] {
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

const cards = inbox25();
const ctx: InboxFilterContext = {
  classes: labelClassesOf(cards, [JIRA_SOURCE]),
  modalPriority: modalPriorityOf(cards),
  areaName: (a) => (a === 'frontend' ? 'Фронтенд' : a.startsWith('c:') ? a.slice(2) : a),
};
const f = (over: Partial<InboxFilter>): InboxFilter => ({ ...EMPTY_INBOX_FILTER, ...over });
const keys = (list: readonly { source?: { key?: string } }[]) => list.map((c) => c.source?.key);

describe('inbox filter (A5)', () => {
  it('labels are OR within the facet', () => {
    const got = applyInboxFilter(cards, f({ labels: ['chat-ui', 'payments'] }), ctx);
    expect(keys(got)).toEqual([
      'PROJ-7',
      'PROJ-8',
      'PROJ-9',
      'PROJ-10',
      'PROJ-11',
      'PROJ-12',
      'PROJ-13',
    ]);
  });

  it('a label AND an assignee narrow together', () => {
    const got = applyInboxFilter(
      cards,
      f({ labels: ['chat-ui'], assignees: ['p:Иван Смирнов'] }),
      ctx,
    );
    expect(keys(got)).toEqual(['PROJ-7', 'PROJ-9']);
  });

  it('«not assigned» gives exactly the tickets with no assignee; a card without a ticket block is not one', () => {
    const withOld = [...cards, card(40)];
    expect(keys(applyInboxFilter(withOld, f({ assignees: ['none'] }), ctx))).toEqual([
      'PROJ-24',
      'PROJ-25',
    ]);
  });

  it('several assignees are OR, and «none» joins them', () => {
    const both = applyInboxFilter(
      cards,
      f({ assignees: ['p:Иван Смирнов', 'p:Мария Ёлкина'] }),
      ctx,
    );
    expect(both).toHaveLength(23);
    const withNone = applyInboxFilter(cards, f({ assignees: ['p:Иван Смирнов', 'none'] }), ctx);
    expect(withNone).toHaveLength(12 + 2);
  });

  it('several authors are OR', () => {
    expect(applyInboxFilter(cards, f({ authors: ['Анна Петрова', 'Олег Ким'] }), ctx)).toHaveLength(
      25,
    );
    expect(applyInboxFilter(cards, f({ authors: ['Олег Ким'] }), ctx)).toHaveLength(12);
  });

  it('search is case-insensitive and treats ё as е; every word must match', () => {
    const upper = applyInboxFilter(cards, f({ q: 'ТИКЕТ 2' }), ctx);
    const lower = applyInboxFilter(cards, f({ q: 'тикет 2' }), ctx);
    expect(keys(upper)).toEqual(keys(lower));
    expect(keys(applyInboxFilter(cards, f({ q: 'елкина' }), ctx))).toHaveLength(11);
    expect(keys(applyInboxFilter(cards, f({ q: 'ёлкина proj-2' }), ctx))).toEqual([
      'PROJ-2',
      'PROJ-20',
      'PROJ-22',
    ]);
    expect(applyInboxFilter(cards, f({ q: 'ёлкина смирнов' }), ctx)).toEqual([]);
  });

  it('search reaches the area name on the panel language and the author', () => {
    expect(keys(applyInboxFilter(cards, f({ q: 'фронтенд' }), ctx))).toHaveLength(10);
    expect(keys(applyInboxFilter(cards, f({ q: 'олег' }), ctx))).toHaveLength(12);
  });

  it('cards outside the inbox column are never touched', () => {
    const queued = card(50, { labels: ['other'] }, { column: 'queue' });
    const got = applyInboxFilter([...cards, queued], f({ labels: ['payments'] }), ctx);
    expect(got).toContain(queued);
    expect(got).toHaveLength(4);
  });

  it('areas filter OR; an author narrows on top', () => {
    const got = applyInboxFilter(
      cards,
      f({ areas: ['frontend', 'c:Платежи'], authors: ['Олег Ким'] }),
      ctx,
    );
    expect(keys(got)).toEqual(['PROJ-2', 'PROJ-4', 'PROJ-6', 'PROJ-8', 'PROJ-10', 'PROJ-12']);
  });

  it('an inactive filter returns every card', () => {
    expect(isActive(EMPTY_INBOX_FILTER)).toBe(false);
    expect(isActive(f({ q: '  ' }))).toBe(false);
    expect(isActive(f({ authors: ['Олег Ким'] }))).toBe(true);
    expect(isActive(f({ sources: ['jira'] }))).toBe(true);
    expect(isActive(f({ projects: ['jira:PROJ'] }))).toBe(true);
    expect(isActive(f({ types: ['@mr'] }))).toBe(true);
    expect(applyInboxFilter(cards, f({ q: ' ' }), ctx)).toHaveLength(25);
  });

  it('normalize lowers, maps ё to е and squeezes spaces', () => {
    expect(normalize('  Ёлка   ПРОЕКТ ')).toBe('елка проект');
  });
});

/**
 * Смешанные «Входящие»: Jira `PROJ`/`OPS`/`MY_APP`, GitLab `group/app` и `group/sub/app` (задачи
 * и MR на ревью), ручная запись. Тип GitLab-задачи — из `issue_type` или метки ошибки (пресет).
 */
function mixed(): BoardCard[] {
  const jira = (key: string, type: string, preset = 'tracker-ticket', who: string[] = []) =>
    card(
      Number(key.split('-')[1]),
      { type, assignees: who, author: 'Мария Орлова' },
      {
        id: key,
        preset: preset === 'tracker-ticket' && type === 'Bug' ? 'bug-fix' : preset,
        source: { kind: 'tracker', system: 'jira-main', key, title: key },
      },
    );
  const forge = (key: string, preset: string, type?: string, who: string[] = []) =>
    card(
      0,
      { ...(type ? { type } : {}), assignees: who, author: 'Дмитрий Лебедев' },
      { id: key, preset, source: { kind: 'forge', system: 'gitlab', key, title: key } },
    );
  return [
    jira('PROJ-1', 'Bug', 'bug-fix', ['Анна Петрова']),
    jira('PROJ-2', 'Story', 'tracker-ticket', ['Анна Петрова']),
    jira('PROJ-3', 'Task'),
    jira('OPS-4', 'Bug', 'bug-fix', ['Олег Ким']),
    jira('OPS-5', 'Task', 'tracker-ticket', ['Олег Ким']),
    jira('MY_APP-7', 'Story', 'tracker-ticket', ['Анна Петрова']),
    // Ошибка GitLab по метке: типа у задачи нет, пресет — `bug-fix`.
    forge('group/app#3', 'bug-fix', undefined, ['Олег Ким']),
    forge('group/sub/app#4', 'tracker-ticket', 'issue'),
    forge('group/app!12', 'review-link', undefined, ['Анна Петрова']),
    forge('group/sub/app!12', 'review-link'),
    {
      ...card(90),
      id: 'manual-1',
      source: { kind: 'manual', title: 'Рукой' },
      preset: 'feature',
    },
  ];
}

const mix = mixed();
const mixCtx: InboxFilterContext = { classes: new Map(), modalPriority: null, areaName: (a) => a };
const ids = (list: readonly BoardCard[]) => list.map((c) => c.id);
const run = (over: Partial<InboxFilter>) => ids(applyInboxFilter(mix, f(over), mixCtx));

describe('inbox filter: source, project, type', () => {
  it('source, project and type of a record', () => {
    const [bug, , , , , myApp, glBug, glIssue, mr, nestedMr, manual] = [
      mix[0]!,
      mix[1]!,
      mix[2]!,
      mix[3]!,
      mix[4]!,
      mix[5]!,
      mix[6]!,
      mix[7]!,
      mix[8]!,
      mix[9]!,
      mix[10]!,
    ];
    expect(boardSystemOf(bug.source)).toBe('jira');
    expect(boardSystemOf(mr.source)).toBe('gitlab');
    expect(boardSystemOf(manual.source)).toBe('manual');
    expect(boardSystemOf(undefined)).toBeNull();
    expect(boardProjectOf(bug.source)).toBe('PROJ');
    // Ключ Jira режется по ПОСЛЕДНЕМУ дефису: подчёркивание в имени проекта целое.
    expect(boardProjectOf(myApp.source)).toBe('MY_APP');
    expect(boardProjectOf(glBug.source)).toBe('group/app');
    expect(boardProjectOf(glIssue.source)).toBe('group/sub/app');
    expect(boardProjectOf(nestedMr.source)).toBe('group/sub/app');
    expect(boardProjectValueOf(nestedMr.source)).toBe('gitlab:group/sub/app');
    expect(boardProjectOf(manual.source)).toBeNull();
    expect(boardProjectValueOf(manual.source)).toBeNull();
    expect(boardTypesOf(bug)).toEqual(['Bug', '@defect']);
    expect(boardTypesOf(glBug)).toEqual(['@defect']);
    expect(boardTypesOf(glIssue)).toEqual(['issue']);
    expect(boardTypesOf(mr)).toEqual(['@mr']);
    expect(boardTypesOf(manual)).toEqual([]);
  });

  it('source is OR inside, AND with the other dimensions', () => {
    expect(run({ sources: ['jira'] })).toHaveLength(6);
    expect(run({ sources: ['gitlab'] })).toHaveLength(4);
    expect(run({ sources: ['jira', 'manual'] })).toHaveLength(7);
    expect(run({ sources: ['jira'], authors: ['Мария Орлова'] })).toHaveLength(6);
    expect(run({ sources: ['gitlab'], authors: ['Мария Орлова'] })).toEqual([]);
  });

  it('project is OR inside; the same project name in two systems stays apart', () => {
    expect(run({ projects: ['jira:PROJ'] })).toEqual(['PROJ-1', 'PROJ-2', 'PROJ-3']);
    expect(run({ projects: ['jira:PROJ', 'jira:OPS'] })).toHaveLength(5);
    expect(run({ projects: ['gitlab:group/app'] })).toEqual(['group/app#3', 'group/app!12']);
    expect(run({ projects: ['gitlab:group/sub/app'] })).toEqual([
      'group/sub/app#4',
      'group/sub/app!12',
    ]);
    expect(run({ projects: ['gitlab:PROJ'] })).toEqual([]);
  });

  it('type: tracker types as given; @defect covers a GitLab label bug; @mr is a forge MR key', () => {
    expect(run({ types: ['Bug'] })).toEqual(['PROJ-1', 'OPS-4']);
    expect(run({ types: ['@defect'] })).toEqual(['PROJ-1', 'OPS-4', 'group/app#3']);
    expect(run({ types: ['@mr'] })).toEqual(['group/app!12', 'group/sub/app!12']);
    expect(run({ types: ['Story', '@mr'] })).toHaveLength(4);
    expect(run({ types: ['@defect'], sources: ['gitlab'] })).toEqual(['group/app#3']);
    expect(run({ types: ['@defect'], projects: ['jira:OPS'] })).toEqual(['OPS-4']);
  });

  it('people across systems: several assignees incl. none', () => {
    expect(run({ assignees: ['p:Олег Ким'] })).toEqual(['OPS-4', 'OPS-5', 'group/app#3']);
    expect(run({ assignees: ['p:Олег Ким', 'p:Анна Петрова'] })).toHaveLength(7);
    // Карточка без блока тикета (ручная запись) — не «не назначена».
    const noBlock = { ...mix[10]!, ticket: undefined } as BoardCard;
    expect(
      ids(applyInboxFilter([...mix.slice(0, 10), noBlock], f({ assignees: ['none'] }), mixCtx)),
    ).toEqual(['PROJ-3', 'group/sub/app#4', 'group/sub/app!12']);
  });

  it('a card without a ticket block is found by source, project and @defect/@mr, never by a person', () => {
    const bare: BoardCard[] = [
      { ...card(1), id: 'b1', preset: 'bug-fix' },
      {
        ...card(2),
        id: 'b2',
        source: { kind: 'forge', system: 'gitlab', key: 'g/a!5', title: 'x' },
      },
    ];
    const got = (over: Partial<InboxFilter>) => ids(applyInboxFilter(bare, f(over), mixCtx));
    expect(got({ sources: ['jira'] })).toEqual(['b1']);
    expect(got({ types: ['@defect'] })).toEqual(['b1']);
    expect(got({ types: ['@mr'] })).toEqual(['b2']);
    expect(got({ projects: ['gitlab:g/a'] })).toEqual(['b2']);
    expect(got({ authors: ['Мария Орлова'] })).toEqual([]);
  });
});

describe('inbox filter facets', () => {
  it('a facet count leaves its own selection out and follows the other facets', () => {
    const facets = facetsOf(cards, f({ labels: ['payments'] }), ctx);
    // Метки считаются без своего выбора: chat-ui по-прежнему 4.
    expect(facets.labels.find((o) => o.value === 'chat-ui')?.count).toBe(4);
    // Исполнители — с учётом выбранной метки: payments у PROJ-11 и 13 (Иван) и 12 (Мария).
    expect(facets.assignees).toEqual([
      { value: 'Иван Смирнов', count: 2 },
      { value: 'Мария Ёлкина', count: 1 },
    ]);
    expect(facets.unassigned).toBe(0);
  });

  it('every inbox label is offered with its class, hidden ones included', () => {
    const facets = facetsOf(cards, EMPTY_INBOX_FILTER, ctx);
    expect(facets.labels.find((o) => o.value === 'regress-run-07')).toEqual({
      value: 'regress-run-07',
      count: 25,
      cls: 'selector',
    });
    expect(facets.unassigned).toBe(2);
    expect(facets.areas.map((o) => o.value)).toEqual(['frontend', 'c:Платежи']);
    expect(facets.authors).toEqual([
      { value: 'Анна Петрова', count: 13 },
      { value: 'Олег Ким', count: 12 },
    ]);
  });

  it('a selected value with no match left still shows, with 0', () => {
    const facets = facetsOf(cards, f({ labels: ['payments'], authors: ['Никто'] }), ctx);
    expect(facets.authors.find((o) => o.value === 'Никто')).toEqual({ value: 'Никто', count: 0 });
    expect(facets.labels.find((o) => o.value === 'payments')?.count).toBe(0);
  });

  it('source, project and type facets count the mixed inbox', () => {
    const facets = facetsOf(mix, EMPTY_INBOX_FILTER, mixCtx);
    expect(facets.sources).toEqual([
      { value: 'jira', count: 6 },
      { value: 'gitlab', count: 4 },
      { value: 'manual', count: 1 },
    ]);
    expect(facets.projects.map((o) => `${o.value}=${o.count}`)).toEqual([
      'jira:PROJ=3',
      'gitlab:group/app=2',
      'gitlab:group/sub/app=2',
      'jira:OPS=2',
      'jira:MY_APP=1',
    ]);
    expect(facets.types.find((o) => o.value === '@defect')?.count).toBe(3);
    expect(facets.types.find((o) => o.value === '@mr')?.count).toBe(2);
  });

  it('a source count leaves its own selection out; the other dimensions still narrow it', () => {
    const facets = facetsOf(mix, f({ sources: ['jira'], types: ['@defect'] }), mixCtx);
    // Источники — без выбора источников, но с типом `@defect`: jira 2, gitlab 1.
    expect(facets.sources).toEqual([
      { value: 'jira', count: 2 },
      { value: 'gitlab', count: 1 },
      { value: 'manual', count: 0 },
    ]);
  });

  it('projects cascade: with a source picked only its projects are offered', () => {
    const jiraOnly = facetsOf(mix, f({ sources: ['jira'] }), mixCtx);
    expect(jiraOnly.projects.map((o) => o.value).sort()).toEqual([
      'jira:MY_APP',
      'jira:OPS',
      'jira:PROJ',
    ]);
    const both = facetsOf(mix, f({ sources: ['jira', 'gitlab'] }), mixCtx);
    expect(both.projects).toHaveLength(5);
    // Выбранный проект чужого источника остаётся в списке с нулём — его можно снять.
    const stale = facetsOf(mix, f({ sources: ['gitlab'], projects: ['jira:PROJ'] }), mixCtx);
    expect(stale.projects.find((o) => o.value === 'jira:PROJ')).toEqual({
      value: 'jira:PROJ',
      count: 0,
    });
  });
});

describe('inbox label classes (A4)', () => {
  const classes = labelClassesOf(inbox25(), [JIRA_SOURCE]);

  it('the source selector, the bug label, a whole-area label and a 60 % label are hidden; the rest shown', () => {
    expect(classes.get('regress-run-07')).toBe('selector');
    expect(classes.get('bug')).toBe('bug');
    expect(classes.get('frontend')).toBe('area');
    expect(classes.get('sprint-42')).toBe('common');
    expect(classes.get('chat-ui')).toBe('shown');
    expect(classes.get('payments')).toBe('shown');
  });

  it('under 20 inbox cards nothing is «common»: the share is not judged', () => {
    const few = labelClassesOf(inbox25().slice(0, 19), [JIRA_SOURCE]);
    expect(few.get('sprint-42')).toBe('shown');
  });

  it('a label on 48 % of 25 cards stays shown; the share threshold is half', () => {
    const without = (keep: number, total = 25) =>
      inbox25()
        .slice(0, total)
        .map((c, i) =>
          i < keep
            ? c
            : {
                ...c,
                ticket: { ...c.ticket!, labels: c.ticket!.labels.filter((l) => l !== 'sprint-42') },
              },
        );
    expect(labelClassesOf(without(12), [JIRA_SOURCE]).get('sprint-42')).toBe('shown');
    expect(labelClassesOf(without(13), [JIRA_SOURCE]).get('sprint-42')).toBe('common');
    // Ровно половина из 20 — уже общая.
    expect(labelClassesOf(without(10, 20), [JIRA_SOURCE]).get('sprint-42')).toBe('common');
  });

  it('without configured sources «bug» is still the default bug label; bugLabels override it', () => {
    expect(labelClassesOf(inbox25(), []).get('bug')).toBe('bug');
    const own = labelClassesOf(inbox25(), [{ ...JIRA_SOURCE, bugLabels: ['defect'] }]);
    expect(own.get('bug')).toBe('shown');
  });

  it('GitLab scoped area::, component:: and team:: labels are areas', () => {
    const list = [
      card(1, { labels: ['area::Billing', 'component::frontend', 'team::core', 'priority::high'] }),
    ];
    const cls = labelClassesOf(list, []);
    expect(cls.get('area::Billing')).toBe('area');
    expect(cls.get('component::frontend')).toBe('area');
    expect(cls.get('team::core')).toBe('area');
    expect(cls.get('priority::high')).toBe('shown');
    expect(areasOf(list[0]!.ticket!, cls)).toEqual(['c:Billing', 'frontend', 'c:core']);
  });
});
