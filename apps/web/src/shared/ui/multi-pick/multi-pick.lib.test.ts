import { describe, expect, it } from 'vitest';
import { filterOptions, freeCandidate, tabLeavesList, toggleValue } from './multi-pick.lib';

const OPTIONS = [
  { value: 'PROJ', label: 'PROJ — Платформа' },
  { value: 'OPS', label: 'OPS — Эксплуатация' },
];

describe('multi-pick lib', () => {
  it('search matches name or value, case-insensitive; empty search keeps all', () => {
    expect(filterOptions(OPTIONS, 'плат').map((o) => o.value)).toEqual(['PROJ']);
    expect(filterOptions(OPTIONS, 'ops').map((o) => o.value)).toEqual(['OPS']);
    expect(filterOptions(OPTIONS, '  ')).toHaveLength(2);
  });

  it('toggle adds and removes; at the limit a new pick is refused, a removal still works', () => {
    expect(toggleValue(['A'], 'B')).toEqual(['A', 'B']);
    expect(toggleValue(['A', 'B'], 'A')).toEqual(['B']);
    expect(toggleValue(['A', 'B'], 'C', 2)).toEqual(['A', 'B']);
    expect(toggleValue(['A', 'B'], 'B', 2)).toEqual(['A']);
  });

  it('free entry: normalised, never a duplicate of a pick or an option, refused when normalise says no', () => {
    expect(freeCandidate(' ready ', OPTIONS, [])).toBe('ready');
    expect(freeCandidate('PROJ', OPTIONS, [])).toBeNull();
    expect(freeCandidate('ready', OPTIONS, ['ready'])).toBeNull();
    expect(freeCandidate('bad label', OPTIONS, [], (v) => (/\s/.test(v) ? null : v))).toBeNull();
    expect(freeCandidate('', OPTIONS, [])).toBeNull();
  });

  it('Tab past the edge of the open list closes it; inside the list it moves on', () => {
    // поиск и «Повторить»: Tab с последнего и Shift+Tab с первого выходят из списка
    expect(tabLeavesList(2, 1, false)).toBe(true);
    expect(tabLeavesList(2, 0, true)).toBe(true);
    expect(tabLeavesList(2, 0, false)).toBe(false);
    expect(tabLeavesList(2, 1, true)).toBe(false);
    // только поиск — любой Tab выходит; фокус не на своём элементе — не наше дело
    expect(tabLeavesList(1, 0, false)).toBe(true);
    expect(tabLeavesList(1, 0, true)).toBe(true);
    expect(tabLeavesList(2, -1, false)).toBe(false);
  });
});
