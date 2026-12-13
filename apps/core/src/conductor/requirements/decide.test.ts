import type { Confirmation, RequirementClaim } from '@agentdeck/contracts/core/model-tools';
import { describe, expect, it } from 'vitest';
import { decideRequirements } from './decide.ts';
import type { ClaimRow, RequirementsInput } from './requirements.types.ts';

/**
 * Судья требований (02:57, P01) — таблицей по типизированным строкам: «покрыто» только со свежими
 * записями, n/a и «выполнено словами» — только подтверждением ревью, `waived` — только человеком,
 * шаг-вывод обнуляет до ревью (P16), ворота закрыты без полной сверки извлечения позже него (P93).
 */

const A = '01920000-0000-7000-8000-00000000a001';
const B = '01920000-0000-7000-8000-00000000a002';
const PLAN = '01920000-0000-7000-8000-00000000c001';
const WORK = '01920000-0000-7000-8000-00000000c002';
const REVIEW = '01920000-0000-7000-8000-00000000c003';

function base(over: Partial<RequirementsInput> = {}): RequirementsInput {
  return {
    requirements: [
      { id: A, ordinal: 1, text: 'a', source: 'ticket', stepId: PLAN, seq: 10 },
      { id: B, ordinal: 2, text: 'b', source: 'ticket', stepId: PLAN, seq: 11 },
    ],
    waivers: [],
    claims: [],
    derived: [],
    reviews: [{ stepId: REVIEW, complete: true, added: [], seq: 12 }],
    evidence: {},
    ...over,
  };
}

function claim(
  seq: number,
  stepId: string,
  stepKind: string,
  requirements: RequirementClaim[],
  confirmations?: Confirmation[],
): ClaimRow {
  return {
    seq,
    stepId,
    stepKind,
    claim: {
      stepId,
      outcome: 'done',
      requirements,
      summary: 's',
      ...(confirmations ? { confirmations } : {}),
    },
  };
}

const covered = (id: string, evidence = ['r1']): RequirementClaim => ({
  id,
  state: 'covered',
  evidence,
});
const confirm = (
  id: string,
  verdict: 'confirmed' | 'refuted',
  kind: 'requirement' | 'n/a' = 'requirement',
): Confirmation => ({
  target: { kind, id },
  verdict,
  reason: 'looked',
});

const verdicts = (input: RequirementsInput) =>
  decideRequirements(input).requirements.map((r) => r.verdict);

describe('decideRequirements', () => {
  it('table: each verdict comes only from its typed source', () => {
    const rows: [string, Partial<RequirementsInput>, string[]][] = [
      ['nothing claimed', {}, ['open', 'open']],
      [
        'covered with current evidence',
        { claims: [claim(20, WORK, 'work', [covered(A)])], evidence: { r1: 'current' } },
        ['covered', 'open'],
      ],
      [
        'covered, evidence went stale after the step',
        { claims: [claim(20, WORK, 'work', [covered(A)])], evidence: { r1: { stale: 'moved' } } },
        ['open', 'open'],
      ],
      [
        'covered, evidence not re-read',
        { claims: [claim(20, WORK, 'work', [covered(A)])] },
        ['open', 'open'],
      ],
      [
        'n/a claimed by a work step alone',
        { claims: [claim(20, WORK, 'work', [{ id: A, state: 'n/a', evidence: 'docs' }])] },
        ['open', 'open'],
      ],
      [
        'n/a confirmed by review',
        {
          claims: [
            claim(20, WORK, 'work', [{ id: A, state: 'n/a', evidence: 'docs' }]),
            claim(30, REVIEW, 'review', [], [confirm(A, 'confirmed', 'n/a')]),
          ],
        },
        ['n/a', 'open'],
      ],
      [
        'a confirmation from a non-review step is ignored',
        { claims: [claim(20, WORK, 'work', [], [confirm(A, 'confirmed')])] },
        ['open', 'open'],
      ],
      [
        'review refutes an earlier covered',
        {
          claims: [
            claim(20, WORK, 'work', [covered(A)]),
            claim(30, REVIEW, 'review', [], [confirm(A, 'refuted')]),
          ],
          evidence: { r1: 'current' },
        },
        ['open', 'open'],
      ],
      [
        'human waiver wins over everything',
        { waivers: [{ id: B, reason: 'out of scope', seq: 40 }] },
        ['open', 'waived'],
      ],
    ];
    for (const [name, over, expected] of rows) expect(verdicts(base(over)), name).toEqual(expected);
  });

  it('an unconfirmed n/a carries the claim text in its reason and in a typed pendingNa field, cut at 400 characters; other judgements carry no pendingNa', () => {
    // Ревью узнаёт заявление из поля судьи (настоящий прогон этапа 13, 001g) — одна дорога, без разбора причины (P32).
    const short = decideRequirements(
      base({ claims: [claim(20, WORK, 'work', [{ id: A, state: 'n/a', evidence: 'docs only' }])] }),
    );
    expect(short.requirements[0]?.reason).toBe(
      `n/a claimed by step ${WORK}, not confirmed by a review: docs only`,
    );
    expect(short.requirements[0]?.pendingNa).toBe('docs only');
    expect(short.requirements[1]).not.toHaveProperty('pendingNa');
    const long = 'x'.repeat(401);
    const cut = decideRequirements(
      base({ claims: [claim(20, WORK, 'work', [{ id: A, state: 'n/a', evidence: long }])] }),
    );
    // Итог не длиннее предела: 399 знаков + «…» (общая обрезка `clip`).
    expect(cut.requirements[0]?.pendingNa).toBe(`${'x'.repeat(399)}…`);
    expect(cut.requirements[0]?.reason).toBe(
      `n/a claimed by step ${WORK}, not confirmed by a review: ${'x'.repeat(399)}…`,
    );
    const exact = decideRequirements(
      base({
        claims: [claim(20, WORK, 'work', [{ id: A, state: 'n/a', evidence: 'x'.repeat(400) }])],
      }),
    );
    expect(exact.requirements[0]?.pendingNa).toBe('x'.repeat(400));
  });

  it('P16 a derived step after the requirement turns it unknown until a review types it again', () => {
    const before = base({
      claims: [claim(20, WORK, 'work', [covered(A)])],
      derived: [{ stepId: WORK, seq: 25 }],
      evidence: { r1: 'current' },
    });
    const d = decideRequirements(before);
    expect(d.requirements.map((r) => r.verdict)).toEqual(['unknown', 'unknown']);
    expect(d.covered).toBe(false);
    expect(d.missing.join('\n')).toMatch(/R1 .*unknown .*ended derived/);
    const typed = decideRequirements({
      ...before,
      claims: [
        ...before.claims,
        claim(30, REVIEW, 'review', [], [confirm(A, 'confirmed'), confirm(B, 'confirmed')]),
      ],
    });
    expect(typed.requirements.map((r) => r.verdict)).toEqual(['covered', 'covered']);
    expect(typed.covered).toBe(true);
  });

  it('P93 the gate stays closed until a later step reviews the extraction complete; all gaps named at once', () => {
    const allCovered = {
      claims: [claim(20, WORK, 'work', [covered(A), covered(B)])],
      evidence: { r1: 'current' as const },
    };
    const rows: [string, RequirementsInput['reviews'], boolean, RegExp | null][] = [
      ['no review', [], false, /not reviewed against its source/],
      [
        'the extracting step reviewed its own list',
        [{ stepId: PLAN, complete: true, added: [], seq: 12 }],
        false,
        /not reviewed against its source/,
      ],
      [
        'review before the last extraction',
        [{ stepId: REVIEW, complete: true, added: [], seq: 9 }],
        false,
        /not reviewed/,
      ],
      [
        'review found it incomplete',
        [{ stepId: REVIEW, complete: false, added: [], seq: 12 }],
        false,
        /incomplete/,
      ],
      [
        'later complete review',
        [{ stepId: REVIEW, complete: true, added: [], seq: 12 }],
        true,
        null,
      ],
    ];
    for (const [name, reviews, ok, why] of rows) {
      const d = decideRequirements(base({ ...allCovered, reviews }));
      expect(d.extractionReviewed, name).toBe(ok);
      expect(d.covered, name).toBe(ok);
      if (why) expect(d.missing.join('\n'), name).toMatch(why);
    }
    // Ни сверки, ни покрытия: названы и сверка, и каждое открытое требование.
    const none = decideRequirements(base({ reviews: [] }));
    expect(none.missing).toHaveLength(3);
  });

  it('P93 an extractor omitted a point: the review adds it, it stays open until covered, then the gate opens', () => {
    const added = '01920000-0000-7000-8000-00000000a003';
    const input = base({
      requirements: [
        ...base().requirements,
        { id: added, ordinal: 3, text: 'omitted', source: 'review', stepId: REVIEW, seq: 12 },
      ],
      reviews: [{ stepId: REVIEW, complete: true, added: [added], seq: 13 }],
      claims: [claim(20, WORK, 'work', [covered(A), covered(B)])],
      evidence: { r1: 'current' },
    });
    const d = decideRequirements(input);
    expect(d.extractionReviewed).toBe(true);
    expect(d.covered).toBe(false);
    expect(d.missing).toEqual([expect.stringMatching(/^R3 .*: open/)]);
    const fixed = decideRequirements({
      ...input,
      claims: [...input.claims, claim(30, WORK, 'work', [covered(added)])],
    });
    expect(fixed.covered).toBe(true);
  });

  it("a non-cross review's own n/a claim is a confirmed n/a; a cross review's own n/a claim is not", () => {
    // Настоящий прогон этапа 13 be-m-01: ревью r1 заявило R9 n/a в своём списке без подтверждения —
    // требование осталось open, публикация трижды отказала, круги кончились.
    const na = (text: string): RequirementClaim => ({ id: A, state: 'n/a', evidence: text });
    const own = decideRequirements(
      base({
        claims: [
          claim(20, WORK, 'work', [na('other unit owns it')]),
          claim(30, REVIEW, 'review', [na('outside this unit')]),
        ],
      }),
    );
    expect(own.requirements[0]).toEqual({
      id: A,
      ordinal: 1,
      verdict: 'n/a',
      evidence: [`review:${REVIEW}`],
      reason: `n/a (outside this unit) confirmed by review ${REVIEW}`,
    });
    const cross = decideRequirements(
      base({
        claims: [
          claim(20, WORK, 'work', [na('other unit owns it')]),
          { ...claim(30, REVIEW, 'review', [na('outside this unit')]), cross: true },
        ],
      }),
    );
    expect(cross.requirements[0]?.verdict).toBe('open');
    expect(cross.requirements[0]?.pendingNa).toBe('other unit owns it');
  });

  it('a non-review step re-claiming n/a keeps a review-confirmed n/a; a covered claim or a review refutation still changes it', () => {
    // be-m-01: R9 n/a подтверждено ревью (seq 1151), шаг fix заявил то же n/a заново (seq 1403) — вердикт вернулся в open.
    const na: RequirementClaim = { id: A, state: 'n/a', evidence: 'other unit owns it' };
    const FIX = '01920000-0000-7000-8000-00000000c004';
    const confirmed = [
      claim(20, WORK, 'work', [na]),
      claim(30, REVIEW, 'review', [], [confirm(A, 'confirmed', 'n/a')]),
    ];
    const reclaimed = decideRequirements(
      base({ claims: [...confirmed, claim(40, FIX, 'fix', [na])] }),
    );
    expect(reclaimed.requirements[0]).toEqual({
      id: A,
      ordinal: 1,
      verdict: 'n/a',
      evidence: [`review:${REVIEW}`],
      reason: `n/a (other unit owns it) confirmed by review ${REVIEW}`,
    });
    expect(
      verdicts(
        base({
          claims: [...confirmed, claim(40, FIX, 'fix', [na]), claim(50, FIX, 'fix', [covered(A)])],
          evidence: { r1: 'current' },
        }),
      ),
    ).toEqual(['covered', 'open']);
    expect(
      verdicts(
        base({
          claims: [
            ...confirmed,
            claim(40, FIX, 'fix', [na]),
            claim(50, REVIEW, 'review', [], [confirm(A, 'refuted', 'n/a')]),
          ],
        }),
      ),
    ).toEqual(['open', 'open']);
    // Без подтверждённого n/a повтор заявления остаётся неподтверждённым.
    expect(
      verdicts(base({ claims: [claim(20, WORK, 'work', [na]), claim(40, FIX, 'fix', [na])] })),
    ).toEqual(['open', 'open']);
  });
});

describe('decideRequirements: a foreign row (a step of another unit of the same split) never confirms (P216)', () => {
  // Настоящий прогон этапа 13 ts-l-03: ревью docs-gate записало R2 n/a «владеет core-archive», и это n/a
  // закрыло требование для core-archive, не видевшей его. Чужое n/a — заявление, подтвердит только
  // ревью нового держателя.
  const na: RequirementClaim = { id: A, state: 'n/a', evidence: 'core-archive owns it' };
  const foreign = (row: ClaimRow): ClaimRow => ({ ...row, foreign: true });
  const OWN_REVIEW = '01920000-0000-7000-8000-00000000c005';

  it("a foreign review's own n/a claim leaves the requirement open and pending", () => {
    const out = decideRequirements(base({ claims: [foreign(claim(30, REVIEW, 'review', [na]))] }));
    expect(out.requirements[0]?.verdict).toBe('open');
    expect(out.requirements[0]?.pendingNa).toBe('core-archive owns it');
  });

  it("a foreign review's confirmed confirm-n/a leaves the requirement open and pending too", () => {
    const out = decideRequirements(
      base({
        claims: [
          claim(20, WORK, 'work', [na]),
          foreign(claim(30, REVIEW, 'review', [], [confirm(A, 'confirmed', 'n/a')])),
        ],
      }),
    );
    expect(out.requirements[0]?.verdict).toBe('open');
    // Чужое подтверждение — заявление с его причиной («looked»): держатель видит её в брифе.
    expect(out.requirements[0]?.pendingNa).toBe('looked');
  });

  it("a foreign review's refutation still opens; a foreign covered with current evidence still covers", () => {
    expect(
      verdicts(
        base({
          claims: [
            claim(20, WORK, 'work', [covered(A)]),
            foreign(claim(30, REVIEW, 'review', [], [confirm(A, 'refuted', 'requirement')])),
          ],
          evidence: { r1: 'current' },
        }),
      ),
    ).toEqual(['open', 'open']);
    expect(
      verdicts(
        base({
          claims: [foreign(claim(20, WORK, 'work', [covered(A)]))],
          evidence: { r1: 'current' },
        }),
      ),
    ).toEqual(['covered', 'open']);
  });

  it("the new holder's own review settles it n/a after a foreign claim; its own work-step claim does not", () => {
    const FIX = '01920000-0000-7000-8000-00000000c004';
    expect(
      verdicts(
        base({
          claims: [foreign(claim(30, REVIEW, 'review', [na])), claim(40, FIX, 'fix', [na])],
        }),
      ),
    ).toEqual(['open', 'open']);
    const own = decideRequirements(
      base({
        claims: [foreign(claim(30, REVIEW, 'review', [na])), claim(50, OWN_REVIEW, 'review', [na])],
      }),
    );
    expect(own.requirements[0]?.verdict).toBe('n/a');
    expect(own.requirements[0]?.pendingNa).toBeUndefined();
  });
});

describe('decideRequirements: a moved requirement is re-judged on the code that moved it (G1)', () => {
  const reason = 'the code this verdict rested on changed: unit u4 changed errors.ts';
  const moved = [{ id: A, at: 30, reason }];
  const settled = [
    claim(20, WORK, 'work', [covered(A)]),
    claim(25, REVIEW, 'review', [], [confirm(A, 'confirmed')]),
  ];

  it('without a statement after the move the requirement is open with the move reason', () => {
    const out = decideRequirements(base({ claims: settled, evidence: { r1: 'current' }, moved }));
    expect(out.requirements[0]).toMatchObject({ verdict: 'open', reason });
    expect(out.requirements[1]?.verdict).toBe('open');
    // Без перехода тот же вход закрыт: переход единственное, что открыло требование.
    expect(verdicts(base({ claims: settled, evidence: { r1: 'current' } }))).toEqual([
      'covered',
      'open',
    ]);
  });

  it('only statements after the move by the same unit count: its review confirms → covered; a foreign confirm does not', () => {
    const OWN = '01920000-0000-7000-8000-00000000c006';
    const own = claim(40, OWN, 'review', [], [confirm(A, 'confirmed')]);
    expect(
      verdicts(base({ claims: [...settled, own], evidence: { r1: 'current' }, moved })),
    ).toEqual(['covered', 'open']);
    expect(
      verdicts(
        base({
          claims: [...settled, { ...own, foreign: true }],
          evidence: { r1: 'current' },
          moved,
        }),
      ),
    ).toEqual(['open', 'open']);
  });

  it('a refutation after the move keeps it open; a move of another id changes nothing', () => {
    const own = claim(40, REVIEW, 'review', [], [confirm(A, 'refuted')]);
    expect(
      verdicts(base({ claims: [...settled, own], evidence: { r1: 'current' }, moved })),
    ).toEqual(['open', 'open']);
    expect(
      verdicts(
        base({ claims: settled, evidence: { r1: 'current' }, moved: [{ ...moved[0]!, id: B }] }),
      ),
    ).toEqual(['covered', 'open']);
  });

  it('a waived requirement is never reset by a move', () => {
    const out = decideRequirements(
      base({ claims: settled, moved, waivers: [{ id: A, reason: 'not needed', seq: 50 }] }),
    );
    expect(out.requirements[0]?.verdict).toBe('waived');
  });
});

describe('decideRequirements: a request row of a split unit settles only through a review confirmation (G2b)', () => {
  const work = claim(20, WORK, 'work', [covered(A)]);
  const current = { r1: 'current' } as const;
  const settles = (over: Partial<RequirementsInput>) =>
    decideRequirements(base({ reviewSettles: true, evidence: current, ...over }));

  it('records alone leave it open and pending; a review confirmation covers it', () => {
    const out = settles({ claims: [work] });
    expect(out.requirements[0]).toMatchObject({ verdict: 'open', pendingConfirm: true });
    expect(out.requirements[0]?.reason).toContain('settled only by a review confirmation');
    expect(out.covered).toBe(false);
    expect(
      settles({ claims: [work, claim(30, REVIEW, 'review', [], [confirm(A, 'confirmed')])] })
        .requirements[0],
    ).toMatchObject({ verdict: 'covered' });
    // Один вызов ревью: заявление и подтверждение в одном шаге — «покрыто».
    expect(
      settles({
        claims: [claim(30, REVIEW, 'review', [covered(A)], [confirm(A, 'confirmed')])],
      }).requirements[0]?.verdict,
    ).toBe('covered');
  });

  it('without reviewSettles records still cover (a task outside a split, or before any review)', () => {
    expect(verdicts(base({ claims: [work], evidence: current }))).toEqual(['covered', 'open']);
  });

  it('after a confirmation a fresh covered stays covered; stale evidence, a refutation or n/a reset it', () => {
    const confirmed = claim(30, REVIEW, 'review', [], [confirm(A, 'confirmed')]);
    const FIX = '01920000-0000-7000-8000-00000000c004';
    expect(
      settles({ claims: [work, confirmed, claim(40, FIX, 'fix', [covered(A)])] }).requirements[0]
        ?.verdict,
    ).toBe('covered');
    // Устаревшая запись открывает требование и снимает подтверждение: новая запись одна не закрывает.
    const stale = claim(40, FIX, 'fix', [covered(A, ['r2'])]);
    const fresh = claim(50, FIX, 'fix', [covered(A, ['r3'])]);
    expect(
      settles({
        claims: [work, confirmed, stale, fresh],
        evidence: { r1: 'current', r2: { stale: 'moved' }, r3: 'current' },
      }).requirements[0],
    ).toMatchObject({ verdict: 'open', pendingConfirm: true });
    const refuted = claim(35, REVIEW, 'review', [], [confirm(A, 'refuted')]);
    expect(
      settles({ claims: [work, confirmed, refuted, claim(40, FIX, 'fix', [covered(A)])] })
        .requirements[0],
    ).toMatchObject({ verdict: 'open', pendingConfirm: true });
    const na = claim(35, REVIEW, 'review', [{ id: A, state: 'n/a', evidence: 'not mine' }]);
    expect(
      settles({ claims: [work, confirmed, na, claim(40, FIX, 'fix', [covered(A)])] })
        .requirements[0],
    ).toMatchObject({ verdict: 'open', pendingConfirm: true });
  });

  it('a review- or human-source row is unaffected', () => {
    const rows: RequirementsInput['requirements'] = [
      { id: A, ordinal: 1, text: 'a', source: 'review', stepId: PLAN, seq: 10 },
      { id: B, ordinal: 2, text: 'b', source: 'human', stepId: null, seq: 11 },
    ];
    expect(
      verdicts(
        base({
          requirements: rows,
          reviewSettles: true,
          evidence: current,
          claims: [claim(20, WORK, 'work', [covered(A), covered(B)])],
        }),
      ),
    ).toEqual(['covered', 'covered']);
  });
});
