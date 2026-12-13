import { describe, expect, it } from 'vitest';
import { READ_CLASSES } from './read-classes.ts';

describe('read classes', () => {
  /**
   * Срок класса меряется по стенным часам вместе с задержками цикла событий: под шестью частями
   * ts-s-01e чтение pushurl копии (5 с) отваливалось, и сверка публикации шла «не проверено».
   * Локальное чтение git, которое при «не прочитано» отказывает, не может быть строже git status.
   */
  it('a local git read that refuses on unknown waits at least as long as git status', () => {
    const floor = READ_CLASSES['git.status'].timeoutMs;
    const tight = Object.values(READ_CLASSES)
      .filter((c) => c.name.startsWith('git.') && c.onUnknown === 'refuse' && c.timeoutMs < floor)
      .map((c) => `${c.name} ${c.timeoutMs}`);
    expect(tight).toEqual([]);
  });
});
