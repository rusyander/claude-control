import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { describe, expect, it } from 'vitest';
import { JournalCorruptError } from '../../journal/journal.types.ts';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { createAfterPublishCache, type AfterPublishRead } from './after-publish-cache.ts';

/**
 * F-59: цикл исполнителя крутится и без новых строк журнала, а зона единицы после MR требует
 * чтения журнала целиком. Настоящие: свёртка зон (`openAfterPublish`); подставлено чтение журнала —
 * счётчик вызовов, потому что число чтений и есть предмет проверки.
 */

function stateOf(seq: number, web = 'published', int = 'running'): TaskFoldState {
  return {
    seq,
    units: {
      web: { state: web, splitId: 's', role: 'implement', after: [] },
      int: { state: int, splitId: 's', role: 'integrate', after: [] },
    },
    splits: { s: { units: ['web', 'int'], state: 'accepted' } },
    steps: {},
    requirements: { a: { ordinal: 1, text: 'web.ts exports web', verdict: 'open' } },
  } as unknown as TaskFoldState;
}
const LINES = [
  { seq: 2, kind: 'requirement.extracted', data: { requirementId: 'a' } },
] as unknown as JournalLine[];

const zonesOf = (got: AfterPublishRead) => {
  if ('unknown' in got) throw new Error(`zones unknown: ${got.unknown}`);
  return got.zones;
};

describe('F-59 the after-publish zones are read from the journal once per journal seq', () => {
  it('F-59 the same seq asked again does not read the journal again and gives the same zones', () => {
    let reads = 0;
    const zones = createAfterPublishCache(() => {
      reads += 1;
      return LINES;
    });
    const first = zonesOf(zones(stateOf(7)));
    expect(first).toEqual({ web: { labels: ['R1'], sinceSeq: 2 } });
    expect(zonesOf(zones(stateOf(7)))).toBe(first);
    expect(zonesOf(zones(stateOf(7)))).toBe(first);
    expect(reads).toBe(1);
  });

  it('F-59 near-miss: a new journal line (seq moved) is read again — the zones follow the journal', () => {
    let reads = 0;
    const zones = createAfterPublishCache(() => {
      reads += 1;
      return LINES;
    });
    zones(stateOf(7));
    zones(stateOf(8));
    zones(stateOf(8));
    expect(reads).toBe(2);
  });

  it('F-59 no unit past its MR: the journal is never read, the answer is null at every seq', () => {
    let reads = 0;
    const zones = createAfterPublishCache(() => {
      reads += 1;
      return LINES;
    });
    expect(zonesOf(zones(stateOf(7, 'done')))).toBeNull();
    expect(zonesOf(zones(stateOf(8, 'done')))).toBeNull();
    expect(reads).toBe(0);
  });

  it('P216 a green integration alone makes the journal worth reading (a requirement handed back to it), once per seq', () => {
    let reads = 0;
    const zones = createAfterPublishCache(() => {
      reads += 1;
      return LINES;
    });
    expect(zonesOf(zones(stateOf(7, 'done', 'ready-to-publish')))).not.toBeNull();
    expect(zonesOf(zones(stateOf(7, 'done', 'ready-to-publish')))).not.toBeNull();
    expect(reads).toBe(1);
    expect(zonesOf(zones(stateOf(8, 'done', 'running')))).toBeNull();
    expect(reads).toBe(1);
  });
});

describe('F-35/F-56 a failed journal read is unknown, never a throw and never stale zones', () => {
  const EBUSY = 'journal unreadable: EBUSY: resource busy or locked';

  it('F-56 a throwing read answers unknown (first of the streak only once), the same seq is read again on the next call, and the zones come back once the read works', () => {
    let reads = 0;
    let jammed = true;
    const zones = createAfterPublishCache(() => {
      reads += 1;
      if (jammed) throw new Error(EBUSY);
      return LINES;
    });
    expect(zones(stateOf(7))).toEqual({ unknown: EBUSY, failures: 1, lasting: false });
    expect(zones(stateOf(7))).toEqual({ unknown: EBUSY, failures: 2, lasting: false });
    expect(reads).toBe(2);
    jammed = false;
    expect(zonesOf(zones(stateOf(7)))).toEqual({ web: { labels: ['R1'], sinceSeq: 2 } });
    expect(reads).toBe(3);
    // Новая полоса сбоев снова начинается с первого.
    jammed = true;
    expect(zones(stateOf(8))).toEqual({ unknown: EBUSY, failures: 1, lasting: false });
  });

  it('F-30 a corrupt journal (JournalCorruptError) is a lasting failure; a busy file is not', () => {
    let corrupt = true;
    const zones = createAfterPublishCache(() => {
      if (corrupt) throw new JournalCorruptError(7, 'not JSON');
      throw new Error(EBUSY);
    });
    expect(zones(stateOf(7))).toEqual({
      unknown: 'journal corrupt at line 7: not JSON',
      failures: 1,
      lasting: true,
    });
    corrupt = false;
    expect(zones(stateOf(7))).toEqual({ unknown: EBUSY, failures: 2, lasting: false });
  });

  it('F-35 zones read at an earlier seq are not handed out when the newer read fails — they may miss a requirement the unread lines opened', () => {
    let jammed = false;
    const zones = createAfterPublishCache(() => {
      if (jammed) throw new Error(EBUSY);
      return LINES;
    });
    expect(zonesOf(zones(stateOf(7)))).not.toBeNull();
    jammed = true;
    expect('unknown' in zones(stateOf(8))).toBe(true);
  });
});
