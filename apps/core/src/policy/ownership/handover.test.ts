import { describe, expect, it } from 'vitest';
import { consequenceOf, ownedNow } from './handover.ts';
import type { ConsequenceMate, ConsequenceView } from './ownership.types.ts';

/**
 * Чьё красное (go-m-01): каждая строка таблицы суда и случаи нескольких соседей. Суд читает только
 * пути — файл Go, TypeScript или Python для него одно и то же.
 */

const MAIN = 'services/ledger/cmd/ledgerd/main.go';

const mate = (over: Partial<ConsequenceMate> = {}): ConsequenceMate => ({
  unitId: 'u3',
  name: 'ledgerd-limits-flag',
  paths: [MAIN],
  relation: 'later',
  started: false,
  integration: false,
  ...over,
});

const view = (
  mates: ConsequenceMate[],
  own = ['services/ledger/internal/**'],
): ConsequenceView => ({
  own,
  mates,
  foldCase: false,
});

describe('ownedNow: planned paths plus handed-over ones', () => {
  it('adds the handed-over paths after the planned ones; none handed over means the planned list', () => {
    expect(ownedNow({ ownedPaths: ['a/**'], handedOver: [{ path: 'b.go' }] })).toEqual([
      'a/**',
      'b.go',
    ]);
    expect(ownedNow({ ownedPaths: ['a/**'] })).toEqual(['a/**']);
  });
});

describe('consequenceOf: one owner per red file (the table)', () => {
  it('a file of this unit or of nobody is self: today fix path', () => {
    const got = consequenceOf(
      ['services/ledger/internal/httpapi/handler.go', 'tools/other.go'],
      view([mate()]),
    );
    expect(got.files.map((f) => f.owner)).toEqual(['self', 'self']);
    expect(got.share).toEqual({ paths: [], from: [] });
  });

  it('an EARLIER mate file is shared', () => {
    const got = consequenceOf([MAIN], view([mate({ relation: 'earlier', started: true })]));
    expect(got.files).toEqual([{ path: MAIN, owner: 'share', mates: ['u3'] }]);
    expect(got.share).toEqual({ paths: [MAIN], from: ['u3'] });
  });

  it('a LATER mate that is still planned or blocked is shared', () => {
    for (const started of [false]) {
      const got = consequenceOf([MAIN], view([mate({ relation: 'later', started })]));
      expect(got.files[0]?.owner).toBe('share');
    }
  });

  it('a LATER mate that already started is a conflict: no share', () => {
    const got = consequenceOf([MAIN], view([mate({ relation: 'later', started: true })]));
    expect(got.files[0]?.owner).toBe('conflict');
    expect(got.share.paths).toEqual([]);
  });

  it('a PARALLEL mate with an integration unit waiting on both is for the integration', () => {
    const got = consequenceOf([MAIN], view([mate({ relation: 'parallel', integration: true })]));
    expect(got.files[0]?.owner).toBe('integration');
    expect(got.share.paths).toEqual([]);
  });

  it('a PARALLEL mate with no common integration is a conflict (only ordered units share files)', () => {
    const got = consequenceOf([MAIN], view([mate({ relation: 'parallel' })]));
    expect(got.files[0]?.owner).toBe('conflict');
    expect(got.share.paths).toEqual([]);
  });

  it('a path already in own (handed over earlier) is self even though a mate also names it', () => {
    const got = consequenceOf([MAIN], view([mate()], ['services/ledger/internal/**', MAIN]));
    expect(got.files[0]?.owner).toBe('self');
  });
});

describe('consequenceOf: several owners of one file', () => {
  const second = (over: Partial<ConsequenceMate>): ConsequenceMate =>
    mate({ unitId: 'u4', name: 'docs', ...over });

  it('any conflict wins', () => {
    const got = consequenceOf([MAIN], view([mate(), second({ relation: 'parallel' })]));
    expect(got.files[0]?.owner).toBe('conflict');
  });

  it('all share is share and the share names every owner', () => {
    const got = consequenceOf([MAIN], view([mate(), second({ relation: 'earlier' })]));
    expect(got.files[0]?.owner).toBe('share');
    expect(got.share.from).toEqual(['u3', 'u4']);
  });

  it('all integration is integration; a mix of share and integration is a conflict', () => {
    const par = { relation: 'parallel' as const, integration: true };
    expect(consequenceOf([MAIN], view([mate(par), second(par)])).files[0]?.owner).toBe(
      'integration',
    );
    expect(consequenceOf([MAIN], view([mate(), second(par)])).files[0]?.owner).toBe('conflict');
  });

  it('several red files: only the shared ones are handed over, the reasons name the mates', () => {
    const got = consequenceOf(
      [MAIN, 'docs/x.md'],
      view([mate(), second({ paths: ['docs/**'], relation: 'later', started: true })]),
    );
    expect(got.files.map((f) => f.owner)).toEqual(['share', 'conflict']);
    expect(got.share.paths).toEqual([MAIN]);
    expect(got.reasons.join('\n')).toContain('docs');
  });
});

describe('an earlier mate that edits now (answer round) does not hand its file over', () => {
  const FILE = [MAIN];
  it('earlier + editing → conflict; earlier idle or without the field → share (as before)', () => {
    const pick = (m: ConsequenceMate) => consequenceOf(FILE, view([m])).files[0]?.owner;
    expect(pick(mate({ relation: 'earlier', editing: true }))).toBe('conflict');
    expect(pick(mate({ relation: 'earlier', editing: false }))).toBe('share');
    expect(pick(mate({ relation: 'earlier' }))).toBe('share');
    expect(pick(mate({ relation: 'earlier', started: true }))).toBe('share');
  });
});
