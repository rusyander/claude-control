import { describe, expect, it } from 'vitest';
import { decideReady, disclosedFiles, readyInputsHash, readyJudge, refusalUnmet } from './ready.ts';
import type { PublishReadyInput } from './ready.types.ts';

/** Готовность к публикации (05 §Readiness): один отказ со ВСЕМИ условиями, память по хешу входа. */

const clean = (over: Partial<PublishReadyInput> = {}): PublishReadyInput => ({
  unitId: 'u1',
  compositionId: 'c1',
  compositionTreeFp: 'T1',
  outgoingTreeFp: 'T1',
  baseOnServer: { ref: 'refs/heads/main', sha: 'b'.repeat(40) },
  mergeTree: 'clean',
  requirements: 'met',
  coverage: { policy: 'refuse', gaps: [] },
  sieves: [],
  texts: [{ kind: 'commit', verdict: 'pass' }],
  openHumanPoints: [],
  ...over,
});

describe('publisher ready', () => {
  it('everything met: allow with the input hash', () => {
    const d = decideReady(clean());
    expect(d).toEqual({ kind: 'allow', inputsHash: readyInputsHash(clean()) });
  });

  it('one refusal lists every unmet condition, not only the first', () => {
    const d = decideReady(
      clean({
        requirements: { unmet: ['R1', 'R2'] },
        coverage: { policy: 'refuse', gaps: ['src/a.ts'] },
        sieves: [{ sieve: 'secret', file: 'b.ts', detail: 'token' }],
        texts: [{ kind: 'mr-body', verdict: 'refused' }],
      }),
    );
    expect(d.kind).toBe('refuse');
    if (d.kind !== 'refuse') return;
    expect(d.unmet.map((u) => `${u.code}:${u.subject}`)).toEqual([
      'requirements:R1',
      'requirements:R2',
      'coverage-gap:src/a.ts',
      'sieve:secret:b.ts',
      'text:mr-body',
    ]);
    expect(d.next).toBe('fix-step');
    expect(refusalUnmet(d)).toHaveLength(5);
  });

  it('refusal lines fit the step reason limit whole: the overflow is one «+N more» line, a semicolon never splits a line', () => {
    const long = (n: number) => `R${n} (open; refuted by review 01a24b10: ${'x'.repeat(300)})`;
    const d = decideReady(
      clean({
        requirements: { unmet: [1, 2, 3, 4, 5, 6, 7, 8].map(long) },
        sieves: [{ sieve: 'secret', file: 'b.ts', detail: 'token; key' }],
      }),
    );
    if (d.kind !== 'refuse') throw new Error('expected a refusal');
    const lines = refusalUnmet(d);
    // Причина шага: `publish-refused: <next>: ` + условия через `; ` — `stepEnded` режет её на 2000.
    expect(`publish-refused: resolve-conflict: ${lines.join('; ')}`.length).toBeLessThanOrEqual(
      2000,
    );
    const shown = lines.slice(0, -1);
    expect(shown.length).toBeGreaterThan(0);
    shown.forEach((line, i) => {
      const subject = long(i + 1).replace(';', ',');
      expect(line).toBe(`requirements ${subject} — the requirement has no proven change`);
    });
    expect(lines.at(-1)).toBe(
      `+${9 - shown.length} more unmet conditions (not listed: the step reason limit)`,
    );
    expect(lines.every((l) => !l.includes(';'))).toBe(true);
    const few = decideReady(clean({ sieves: [{ sieve: 'secret', file: 'b.ts', detail: 'a; b' }] }));
    if (few.kind !== 'refuse') throw new Error('expected a refusal');
    expect(refusalUnmet(few)).toEqual(['sieve secret:b.ts — a, b']);
  });

  it('a stripped commit message refuses (a commit goes out byte for byte); a stripped MR text is published stripped and allows', () => {
    const commit = decideReady(
      clean({
        texts: [
          { kind: 'commit', verdict: 'stripped', ref: '0123456789ab "feat: a"' },
          { kind: 'commit', verdict: 'refused', ref: 'ba9876543210' },
          { kind: 'commit', verdict: 'stripped' },
        ],
      }),
    );
    expect(commit).toMatchObject({ kind: 'refuse', next: 'fix-step' });
    if (commit.kind !== 'refuse') return;
    // Отказ называет коммит, который переписать: sha и тема (у отказанного — только sha).
    expect(refusalUnmet(commit)).toEqual([
      'text commit 0123456789ab "feat: a" — commit message carries an attribution trailer',
      'text commit ba9876543210 — outgoing text refused',
      'text commit — commit message carries an attribution trailer',
    ]);
    const mr = decideReady(
      clean({
        texts: [
          { kind: 'mr-title', verdict: 'stripped' },
          { kind: 'mr-body', verdict: 'stripped' },
        ],
      }),
    );
    expect(mr.kind).toBe('allow');
  });

  it('a destructive migration the task asks for is disclosed, never refused; other sieves still refuse', () => {
    const up = 'migrations/0004_drop_items_updated_at.up.sql';
    const drop = { sieve: 'destructive-migration' as const, file: up, detail: 'drop' };
    expect(decideReady(clean({ sieves: [drop] })).kind).toBe('allow');
    expect(disclosedFiles([drop, { sieve: 'secret', file: 'b.ts', detail: 'token' }])).toEqual([
      up,
    ]);
    const d = decideReady(
      clean({ sieves: [drop, { sieve: 'secret', file: 'b.ts', detail: 't' }] }),
    );
    expect(d).toMatchObject({ kind: 'refuse', unmet: [{ code: 'sieve', subject: 'secret:b.ts' }] });
  });

  it('the tree is compared, not the sha: a different outgoing tree refuses with regate', () => {
    expect(decideReady(clean({ outgoingTreeFp: 'T2' }))).toMatchObject({
      kind: 'refuse',
      next: 'regate',
      unmet: [{ code: 'composition-mismatch', subject: 'c1' }],
    });
  });

  it('next priority: an open human point beats a forge outage beats a conflict', () => {
    const all = clean({
      openHumanPoints: [3],
      baseOnServer: { unknown: 'timeout' },
      mergeTree: 'conflict',
      requirements: { unmet: ['R1'] },
    });
    expect(decideReady(all)).toMatchObject({ next: 'ask' });
    expect(decideReady({ ...all, openHumanPoints: [] })).toMatchObject({ next: 'wait-forge' });
    expect(
      decideReady({ ...all, openHumanPoints: [], baseOnServer: clean().baseOnServer }),
    ).toMatchObject({ next: 'resolve-conflict' });
  });

  it('coverage gaps only refuse under the refuse policy; an unknown coverage refuses', () => {
    expect(decideReady(clean({ coverage: { policy: 'warn', gaps: ['x'] } })).kind).toBe('allow');
    expect(
      decideReady(clean({ coverage: { policy: 'refuse', gaps: { unknown: 'no lcov' } } })),
    ).toMatchObject({ unmet: [{ code: 'coverage-gap', next: 'no lcov' }] });
  });

  it('memo: the same input is decided once; a changed input is decided again', () => {
    const judge = readyJudge();
    const a = judge.decide(clean());
    const b = judge.decide({ ...clean(), openHumanPoints: [] });
    expect(b).toBe(a);
    expect(judge.computed).toBe(1);
    judge.decide(clean({ openHumanPoints: [1] }));
    expect(judge.computed).toBe(2);
  });

  it('the input hash ignores field order', () => {
    const x = clean();
    const reordered = Object.fromEntries(Object.entries(x).reverse()) as PublishReadyInput;
    expect(readyInputsHash(reordered)).toBe(readyInputsHash(x));
  });
});
