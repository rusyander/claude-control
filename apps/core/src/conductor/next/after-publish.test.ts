import { describe, expect, it } from 'vitest';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { afterPublishHold, answerOwed, extractingSiblings } from './after-publish.ts';
import { CONDUCTOR_QUESTIONS } from './answers.ts';
import type { NextAction, NextInput, UnitView } from './next.types.ts';

/** Деление: web (сдала MR), api, интеграция; состояния задаёт тест. */
function stateOf(units: Record<string, { state: string; role?: string }>): TaskFoldState {
  return {
    units: Object.fromEntries(
      Object.entries(units).map(([id, u]) => [
        id,
        { state: u.state, splitId: 's', role: u.role ?? 'implement', after: [] },
      ]),
    ),
    splits: { s: { units: Object.keys(units), state: 'accepted' } },
  } as unknown as TaskFoldState;
}
const input = (state: TaskFoldState, open?: NextInput['openAfterPublish']): NextInput =>
  ({ state, ...(open ? { openAfterPublish: open } : {}) }) as unknown as NextInput;
const end = (event: 'no-threads' | 'answered' | 'published'): NextAction => ({
  kind: 'end-unit',
  unitId: 'web',
  event,
  reason: 'all steps satisfied',
});
const OPEN = { web: { labels: ['R3'], sinceSeq: 40 } };

describe('after publish (D5 residual): a split unit past its MR ends only with its zone closed', () => {
  it('a sibling planned, blocked or running can still extract → no-threads and answered wait, naming it', () => {
    for (const state of ['planned', 'blocked', 'running']) {
      const s = stateOf({ web: { state: 'published' }, api: { state } });
      expect(extractingSiblings(s, 'web')).toEqual(['api']);
      for (const event of ['no-threads', 'answered'] as const) {
        const got = afterPublishHold(input(s, OPEN), 'web', end(event));
        expect(got.kind).toBe('wait');
        expect((got as { reason: string }).reason).toContain('unit api');
      }
    }
  });

  it('siblings past their own publish, closed or the integration waiting to publish do not hold', () => {
    const s = stateOf({
      web: { state: 'published' },
      api: { state: 'ready-to-publish' },
      ui: { state: 'done' },
      cut: { state: 'closed' },
      int: { state: 'ready-to-publish', role: 'integrate' },
    });
    expect(extractingSiblings(s, 'web')).toEqual([]);
    expect(afterPublishHold(input(s), 'web', end('no-threads'))).toEqual(end('no-threads'));
  });

  it('an open requirement of its zone: no-threads → threads-found naming it; answered → close naming it', () => {
    const s = stateOf({ web: { state: 'published' }, api: { state: 'done' } });
    expect(afterPublishHold(input(s, OPEN), 'web', end('no-threads'))).toEqual({
      kind: 'end-unit',
      unitId: 'web',
      event: 'threads-found',
      reason: 'requirements open after publish: R3',
    });
    expect(afterPublishHold(input(s, OPEN), 'web', end('answered'))).toEqual({
      kind: 'end-unit',
      unitId: 'web',
      event: 'close',
      reason: 'requirements still open after the answer: R3',
    });
    const empty = { web: { labels: [], sinceSeq: 0 } };
    expect(afterPublishHold(input(s, empty), 'web', end('answered'))).toEqual(end('answered'));
  });

  it('other ends, the integration and a unit outside a split pass unchanged', () => {
    const s = stateOf({ web: { state: 'ready-to-publish' }, api: { state: 'running' } });
    expect(afterPublishHold(input(s, OPEN), 'web', end('published'))).toEqual(end('published'));
    const int = stateOf({
      web: { state: 'published', role: 'integrate' },
      api: { state: 'running' },
    });
    expect(afterPublishHold(input(int, OPEN), 'web', end('no-threads'))).toEqual(end('no-threads'));
    const solo = {
      units: { web: { state: 'published', splitId: null, after: [] } },
      splits: {},
    } as unknown as TaskFoldState;
    expect(afterPublishHold(input(solo, OPEN), 'web', end('no-threads'))).toEqual(
      end('no-threads'),
    );
    expect(extractingSiblings(solo, 'web')).toEqual([]);
  });

  it('answer owed until an answer attempt started after the line that opened the requirement is done', () => {
    const def = { id: 'answer-reviewers' } as never;
    const viewOf = (attempts: { state: string; startedSeq: number }[]): UnitView =>
      ({
        unitId: 'web',
        byDef: new Map([['answer-reviewers', attempts.map((rec) => ({ stepId: 'x', rec }))]]),
      }) as unknown as UnitView;
    const open = OPEN.web;
    expect(answerOwed(viewOf([{ state: 'skipped', startedSeq: 30 }]), def, open)).toBe(true);
    expect(answerOwed(viewOf([{ state: 'done', startedSeq: 30 }]), def, open)).toBe(true);
    expect(answerOwed(viewOf([{ state: 'skipped', startedSeq: 50 }]), def, open)).toBe(true);
    expect(answerOwed(viewOf([{ state: 'done', startedSeq: 40 }]), def, open)).toBe(true);
    expect(answerOwed(viewOf([{ state: 'done', startedSeq: 41 }]), def, open)).toBe(false);
    expect(answerOwed(viewOf([]), def, open)).toBe(true);
    expect(answerOwed(viewOf([]), def, undefined)).toBe(false);
    expect(answerOwed(viewOf([]), def, { labels: [], sinceSeq: 0 })).toBe(false);
  });
});

describe('point 6 question names the open requirements (D5)', () => {
  const rows = [1, 2, 3, 4, 5, 6, 7].map((n) => ({ ordinal: n, text: `text ${n}` }));
  it('lists R<n> with the text, at most five, the rest counted; none → nothing', () => {
    expect(CONDUCTOR_QUESTIONS.openRequirements('en', rows.slice(0, 1))).toBe(
      ' Open requirements: R1 “text 1”.',
    );
    expect(CONDUCTOR_QUESTIONS.openRequirements('ru', rows)).toBe(
      ' Открытые требования: R1 «text 1»; R2 «text 2»; R3 «text 3»; R4 «text 4»; R5 «text 5» и ещё 2.',
    );
    expect(CONDUCTOR_QUESTIONS.openRequirements('en', rows.slice(0, 5))).not.toContain('more');
    expect(CONDUCTOR_QUESTIONS.openRequirements('en', rows.slice(0, 6))).toContain(' and 1 more.');
    expect(CONDUCTOR_QUESTIONS.openRequirements('ru', [])).toBe('');
  });

  it('the text is one line and carries no quote of its own: line breaks fold to a space, «» “” become "', () => {
    expect(
      CONDUCTOR_QUESTIONS.openRequirements('ru', [{ ordinal: 4, text: 'a\n\n  b «c» “d”\r\n' }]),
    ).toBe(' Открытые требования: R4 «a b "c" "d"».');
  });

  it('a long text is clipped to 120 characters', () => {
    const long = 'x'.repeat(200);
    const got = CONDUCTOR_QUESTIONS.openRequirements('en', [{ ordinal: 9, text: long }]);
    expect(got).toBe(` Open requirements: R9 “${'x'.repeat(119)}…”.`);
    const exact = CONDUCTOR_QUESTIONS.openRequirements('en', [
      { ordinal: 9, text: 'y'.repeat(120) },
    ]);
    expect(exact).toBe(` Open requirements: R9 “${'y'.repeat(120)}”.`);
  });

  it('every double quote kind becomes ", single curly quotes an apostrophe; bidi and zero-width format characters and controls are gone', () => {
    // Невидимые символы собраны по кодам: в исходнике их не видно (Trojan Source).
    const [rlo, pdf, zwsp, bell] = [0x202e, 0x202c, 0x200b, 0x07].map((c) =>
      String.fromCodePoint(c),
    );
    const text = `a „b‟ ‹c› ‘d’${rlo}evil${pdf}${zwsp}${bell}e`;
    expect(CONDUCTOR_QUESTIONS.openRequirements('ru', [{ ordinal: 1, text }])).toBe(
      ' Открытые требования: R1 «a "b" "c" \'d\'evil e».',
    );
  });

  it('the clip counts characters, not UTF-16 units: a surrogate pair at the cut is kept whole, and no space is left before the ellipsis', () => {
    const emoji = '\u{1F600}';
    const text = `${'x'.repeat(118)}${emoji}${'z'.repeat(10)}`;
    const got = CONDUCTOR_QUESTIONS.openRequirements('en', [{ ordinal: 2, text }]);
    expect(got).toBe(` Open requirements: R2 “${'x'.repeat(118)}${emoji}…”.`);
    expect(got).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    const spaced = `${'x'.repeat(118)} tail`;
    expect(CONDUCTOR_QUESTIONS.openRequirements('en', [{ ordinal: 3, text: spaced }])).toBe(
      ` Open requirements: R3 “${'x'.repeat(118)}…”.`,
    );
  });

  it('F-94 r3: the rarer double quotes (fullwidth, ornamental, CJK, double prime) become " and the rarer single ones an apostrophe', () => {
    const text = 'a ＂b＂ ❝c❞ 〝d〞 〝e〟 5″ ‶f″ ❛g❜ ＇h＇ 3′ ‵i′';
    expect(CONDUCTOR_QUESTIONS.openRequirements('en', [{ ordinal: 1, text }])).toBe(
      ` Open requirements: R1 “a "b" "c" "d" "e" 5" "f" 'g' 'h' 3' 'i'”.`,
    );
  });

  it('F-50 r3: joiners ZWJ/ZWNJ stay (an emoji family, Persian text), while bidi and zero-width space still go', () => {
    const [zwj, zwnj, rlo, zwsp] = [0x200d, 0x200c, 0x202e, 0x200b].map((c) =>
      String.fromCodePoint(c),
    );
    const family = `\u{1F468}${zwj}\u{1F469}${zwj}\u{1F467}`;
    const persian = `می${zwnj}خواهم`;
    const text = `${family} ${persian}${rlo}x${zwsp}y`;
    expect(CONDUCTOR_QUESTIONS.openRequirements('en', [{ ordinal: 1, text }])).toBe(
      ` Open requirements: R1 “${family} ${persian}xy”.`,
    );
  });

  it('F-50 r3: the clip stops at a grapheme boundary — an emoji sequence or a letter with its combining mark at the cut is dropped whole, never split', () => {
    const zwj = String.fromCodePoint(0x200d);
    const family = `\u{1F468}${zwj}\u{1F469}${zwj}\u{1F467}`;
    const got = CONDUCTOR_QUESTIONS.openRequirements('en', [
      { ordinal: 2, text: `${'x'.repeat(116)}${family}tail` },
    ]);
    expect(got).toBe(` Open requirements: R2 “${'x'.repeat(116)}…”.`);
    // `e` и отдельный знак ударения U+0301: одна графема из двух кодовых точек.
    const accented = `${'x'.repeat(118)}e\u{0301}zz`;
    expect(CONDUCTOR_QUESTIONS.openRequirements('en', [{ ordinal: 3, text: accented }])).toBe(
      ` Open requirements: R3 “${'x'.repeat(118)}…”.`,
    );
  });
});
