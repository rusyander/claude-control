import { describe, expect, it } from 'vitest';
import type { BoardCard } from '@agentdeck/contracts/core/board';
import {
  coreBoardSearch,
  coreViewOf,
  groupsBoardTarget,
  inboxFilterOf,
  inboxSearchOf,
  preparedIdsOf,
} from './boardSearch';

describe('core section address', () => {
  it('without a view key the section is the board; «list» is the toggle', () => {
    expect(coreViewOf({})).toBe('board');
    expect(coreViewOf({ view: 'list' })).toBe('list');
    expect(coreViewOf({ view: 'kanban' })).toBe('board');
  });

  it('board keys survive parsing, unknown values are dropped rather than guessed', () => {
    expect(coreBoardSearch({ view: 'list', lane: 'group', group: 'g-1', other: 'x' })).toEqual({
      view: 'list',
      lane: 'group',
      group: 'g-1',
    });
    expect(coreBoardSearch({ view: 'grid', lane: 'tickets', group: '' })).toEqual({});
    expect(coreBoardSearch({ view: 3 })).toEqual({});
  });

  it('inbox filter keys: a single string is a one-item list, lists cap at 20, junk is dropped', () => {
    const many = Array.from({ length: 30 }, (_, i) => `l${i}`);
    const got = coreBoardSearch({
      inq: '  PROJ-12 ',
      inlabel: 'frontend',
      inarea: [...many, '', 3],
      inassignee: 'none',
      inauthor: 'p:Анна Петрова',
    });
    expect(got).toEqual({
      inq: 'PROJ-12',
      inlabel: ['frontend'],
      inarea: many.slice(0, 20),
      inassignee: ['none'],
      inauthor: ['p:Анна Петрова'],
    });
    // «none» — только для исполнителя; имя без приставки p: не угадывается.
    expect(coreBoardSearch({ inauthor: 'none', inassignee: 'Анна', inq: 'x'.repeat(500) })).toEqual(
      {
        inq: 'x'.repeat(200),
      },
    );
  });

  it('source, project and type keys are lists; the old single-string address still parses', () => {
    expect(
      coreBoardSearch({
        insource: ['jira', 'gitlab'],
        inproject: 'jira:PROJ',
        intype: ['@defect', '@mr', ''],
        inassignee: ['none', 'p:Иван Смирнов', 'Иван'],
        inauthor: ['p:Анна Петрова', 'none'],
      }),
    ).toEqual({
      insource: ['jira', 'gitlab'],
      inproject: ['jira:PROJ'],
      intype: ['@defect', '@mr'],
      inassignee: ['none', 'p:Иван Смирнов'],
      inauthor: ['p:Анна Петрова'],
    });
    // Старый адрес `?inassignee=p:X` — один человек, фильтр тот же.
    expect(inboxFilterOf(coreBoardSearch({ inassignee: 'p:Иван Смирнов' })).assignees).toEqual([
      'p:Иван Смирнов',
    ]);
    // Больше двадцати значений в адресе не читается.
    const many = Array.from({ length: 30 }, (_, i) => `jira:P${i}`);
    expect(coreBoardSearch({ inproject: many }).inproject).toHaveLength(20);
  });

  it('the filter round-trips through the address; empty dimensions leave no key', () => {
    const filter = {
      q: 'ёлка',
      sources: ['jira', 'gitlab'],
      projects: ['jira:PROJ', 'gitlab:group/app'],
      types: ['@defect', 'Story'],
      labels: ['a', 'b'],
      areas: ['frontend' as const],
      assignees: ['none' as const, 'p:Иван' as const],
      authors: ['Олег Ким', 'Анна Петрова'],
    };
    expect(inboxFilterOf(coreBoardSearch(inboxSearchOf(filter)))).toEqual(filter);
    expect(inboxSearchOf(inboxFilterOf({}))).toEqual({
      inq: undefined,
      insource: undefined,
      inproject: undefined,
      intype: undefined,
      inlabel: undefined,
      inarea: undefined,
      inassignee: undefined,
      inauthor: undefined,
    });
  });

  it('the former /groups address lands on the board in group-lane mode', () => {
    expect(groupsBoardTarget()).toEqual({
      to: '/core',
      search: { view: 'board', lane: 'group' },
    });
  });
});

describe('prepared selection from the panel assistant', () => {
  const A = '01900000-0000-7000-8000-000000000001';
  const B = '01900000-0000-7000-8000-000000000002';

  it('sel is «filtered» or a list of entry ids, at most 50; anything else is dropped', () => {
    expect(coreBoardSearch({ sel: 'filtered', prep: 'queue' })).toEqual({
      sel: 'filtered',
      prep: 'queue',
    });
    expect(coreBoardSearch({ sel: ` ${A}, ${B},${A},junk ` })).toEqual({ sel: `${A},${B}` });
    expect(coreBoardSearch({ sel: 'junk' })).toEqual({});
    const many = Array.from(
      { length: 60 },
      (_, i) => `01900000-0000-7000-8000-${i.toString(16).padStart(12, '0')}`,
    );
    expect(coreBoardSearch({ sel: many.join(',') }).sel!.split(',')).toHaveLength(50);
  });

  it('prep names one of the panel buttons and lives only with a selection', () => {
    expect(coreBoardSearch({ sel: 'filtered', prep: 'delete' })).toEqual({ sel: 'filtered' });
    expect(coreBoardSearch({ prep: 'queue' })).toEqual({});
    for (const prep of ['queue', 'work', 'inbox', 'rejected', 'group', 'merge']) {
      expect(coreBoardSearch({ sel: 'filtered', prep }).prep).toBe(prep);
    }
  });

  it('«filtered» takes the selectable inbox cards left after the filter; ids take any column', () => {
    const entry = (
      id: string,
      column: BoardCard['column'],
      moves: BoardCard['moves'] = ['queue'],
    ): Pick<BoardCard, 'id' | 'column' | 'kind' | 'moves'> => ({
      id,
      column,
      kind: 'entry',
      moves,
    });
    const shown = [
      entry('a', 'inbox'),
      entry('b', 'inbox', []),
      { ...entry('t', 'inbox'), kind: 'task' as const },
      entry('q', 'queue'),
    ];
    expect(preparedIdsOf('filtered', shown)).toEqual(['a']);
    expect(preparedIdsOf('a,q,b,gone', shown)).toEqual(['a', 'q']);
  });
});
