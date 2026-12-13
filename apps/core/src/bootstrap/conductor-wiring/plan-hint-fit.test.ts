import { describe, expect, it } from 'vitest';
import { reposLine } from './plan-hint-fit.ts';

const bytesOf = (s: string): number => Buffer.byteLength(s, 'utf8');
const repos = (...entries: [string, string][]) =>
  entries.map(([repoKey, path]) => ({ repoKey, path }));

describe('reposLine: the repo list stays within its room (F-223, F-224, F-225)', () => {
  it('everything fits: full entries only', () => {
    expect(reposLine(repos(['a', '/x/a'], ['b', '/x/b']), 500)).toBe(
      "Repos of this task (name a unit's repo by key): a = /x/a; b = /x/b.",
    );
  });

  it('F-225: one long path goes to the key-only list; shorter ones after it keep their paths', () => {
    const line = reposLine(repos(['a', `/${'p'.repeat(300)}`], ['b', '/x/b'], ['c', '/x/c']), 200);
    expect(line).toContain('b = /x/b');
    expect(line).toContain('c = /x/c');
    expect(line).toMatch(/key only: a\b/);
    expect(bytesOf(line)).toBeLessThanOrEqual(200);
  });

  it('F-224: no full entry fits: the key-only label has no leading separator', () => {
    const line = reposLine(repos(['a', `/${'p'.repeat(300)}`], ['b', `/${'q'.repeat(300)}`]), 160);
    expect(line).toContain('key only: a, b');
    expect(line).not.toContain(': ; key only');
    expect(bytesOf(line)).toBeLessThanOrEqual(160);
  });

  it('F-223: a room below head + tail is still respected', () => {
    const list = repos(['a', '/x/a'], ['b', '/x/b'], ['c', '/x/c']);
    for (const max of [30, 60, 80]) expect(bytesOf(reposLine(list, max))).toBeLessThanOrEqual(max);
  });
});
