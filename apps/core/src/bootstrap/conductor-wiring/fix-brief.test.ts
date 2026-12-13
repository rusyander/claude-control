import { describe, expect, it } from 'vitest';
import type { JournalKind, JournalLine } from '@agentdeck/contracts/core/journal';
import { buildBrief, previousAttemptPart } from '../../context/brief/index.ts';
import { initialState, reduce } from '../../journal/reduce/reduce.ts';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import type { CheckEntry } from '@agentdeck/contracts/core/records';
import {
  commandOfRegistry,
  FIX_BRIEF_BYTES,
  findingsOf,
  fixBriefText,
  gateRefusalOf,
  publishRefusalOf,
  REFUSAL_BRIEF_BYTES,
  reviewRoundOf,
  type Finding,
} from './fix-brief.ts';

/**
 * Бриф шага правки любой задачи над настоящей свёрткой журнала (`reduce`): замечания круга ревью
 * единицы (первое и второе ревью, без повторов), отказ публикации, что ведёт в правку, и то, что
 * уже закрыла сданная правка, — не едет. Пределы — байты корзины `unit-state` рядом с прошлой
 * попыткой: сверх неё сборка брифа отказала бы шагу.
 */

const TASK = newId();
const UNIT = newId();
const OTHER = newId();
type Add = (kind: JournalKind, data: unknown, x?: object) => void;

function fold(build: (add: Add) => void): TaskFoldState {
  let state: TaskFoldState = initialState(TASK);
  let seq = 0;
  const add: Add = (kind, data, x = {}) => {
    seq += 1;
    const line = {
      v: 1,
      seq,
      at: seq,
      mono: seq * 1000,
      bootId: TASK,
      taskId: TASK,
      kind,
      actor: 'core',
      data,
      ...x,
    };
    state = reduce(state, line as JournalLine);
  };
  build(add);
  return state;
}

function started(add: Add, kind: string, defId = kind, unitId = UNIT): string {
  const stepId = newId();
  add(
    'step.started',
    {
      stepId,
      unitId,
      stepKind: kind,
      stepDefId: defId,
      round: 0,
      scenario: { id: 'lead', version: 1 },
      budgetMs: 0,
    },
    { unitId, stepId },
  );
  add('step.transition', { stepId, event: 'start', from: 'queued', to: 'running' }, { stepId });
  return stepId;
}

/** Шаг сдан зелёным; у ревью — заявление с замечаниями. */
function done(add: Add, kind: string, findings?: Finding[], defId = kind, unitId = UNIT): string {
  const stepId = started(add, kind, defId, unitId);
  if (findings) {
    add(
      'step.claimed',
      {
        stepId,
        sessionId: newId(),
        claim: { stepId, outcome: 'done', requirements: [], summary: 'r', findings },
      },
      { stepId },
    );
  } else {
    add('step.transition', { stepId, event: 'check', from: 'running', to: 'checking' }, { stepId });
  }
  add(
    'step.transition',
    { stepId, event: 'checked-green', from: 'checking', to: 'done' },
    { stepId },
  );
  return stepId;
}

function failed(add: Add, kind: string, reason: string, unitId = UNIT): string {
  const stepId = started(add, kind, kind, unitId);
  add('step.transition', { stepId, event: 'fail', from: 'running', to: 'failed' }, { stepId });
  add('step.ended', { stepId, outcome: 'failed', basis: 'core', reason }, { stepId });
  return stepId;
}

const f = (file: string, line: number, severity: string, text: string): Finding =>
  ({ file, line, severity, text }) as Finding;

const REFUSED =
  'publish-refused: fix-step: requirements R9 — the requirement has no proven change; sieve destructive-migration:migrations/0004.up.sql — разрушающий оператор миграции';

describe('fix brief of any task (review findings and publish refusal)', () => {
  it('before any done review there is nothing to brief', () => {
    let fix = '';
    const state = fold((add) => {
      done(add, 'work');
      started(add, 'review');
      fix = started(add, 'fix');
    });
    expect(fixBriefText(state, UNIT, fix)).toBeNull();
    expect(findingsOf(state, UNIT)).toEqual([]);
  });

  it('after a done review the fix gets its findings, blocking first as the reviewer listed them; another unit gets none', () => {
    let fix = '';
    const state = fold((add) => {
      done(add, 'review', [
        f('src/a.ts', 26, 'blocking', 'no test calls\n formatAmount with JPY'),
        f('src/b.ts', 53, 'major', 'fraction printed for minorUnits 0'),
      ]);
      done(add, 'review', [f('src/x.ts', 1, 'blocking', 'other unit')], 'review', OTHER);
      fix = started(add, 'fix');
    });
    expect(fixBriefText(state, UNIT, fix)).toBe(
      [
        'Review findings to fix (2):',
        '1. `src/a.ts:26` [blocking] — no test calls formatAmount with JPY',
        '2. `src/b.ts:53` [major] — fraction printed for minorUnits 0',
      ].join('\n'),
    );
  });

  it('cross review round: both reviews after the last fix, deduped, the latest attempt per step; the earlier round does not ride', () => {
    let fix = '';
    let round: string[] = [];
    const state = fold((add) => {
      done(add, 'review', [f('old.ts', 9, 'major', 'fixed')]);
      done(add, 'review', [f('old-cross.ts', 4, 'major', 'fixed too')], 'review-cross');
      done(add, 'fix');
      done(add, 'review', [f('stale.ts', 1, 'minor', 'superseded attempt')]);
      const primary = done(add, 'review', [
        f('a.ts', 1, 'major', 'primary only'),
        f('c.ts', 3, 'minor', 'both saw it'),
      ]);
      const cross = done(
        add,
        'review',
        [f('b.ts', 2, 'blocking', 'cross only'), f('c.ts', 3, 'minor', 'both saw it')],
        'review-cross',
      );
      round = [primary, cross];
      fix = started(add, 'fix');
    });
    expect(fixBriefText(state, UNIT, fix)).toBe(
      [
        'Review findings to fix (3):',
        '1. `a.ts:1` [major] — primary only',
        '2. `c.ts:3` [minor] — both saw it',
        '3. `b.ts:2` [blocking] — cross only',
      ].join('\n'),
    );
    expect(findingsOf(state, UNIT).map((x) => x.file)).toEqual(['a.ts', 'c.ts', 'b.ts']);
    expect(reviewRoundOf(state, UNIT)?.stepIds).toEqual(round);
    // Второе ревью нового круга ещё не сдано: второе ревью прошлого круга не едет.
    let early = '';
    const half = fold((add) => {
      done(add, 'review', [f('old.ts', 9, 'major', 'fixed')]);
      done(add, 'review', [f('old-cross.ts', 4, 'major', 'fixed too')], 'review-cross');
      done(add, 'fix');
      done(add, 'review', [f('a.ts', 1, 'major', 'primary only')]);
      early = started(add, 'fix');
    });
    expect(fixBriefText(half, UNIT, early)).toBe(
      ['Review findings to fix (1):', '1. `a.ts:1` [major] — primary only'].join('\n'),
    );
  });

  it('a publish refusal into the fix step names every unmet condition; after a done fix the old findings stay out of the brief but not out of the MR note', () => {
    let fix = '';
    let publish = '';
    const state = fold((add) => {
      done(add, 'review', [f('a.ts', 1, 'major', 'rename')]);
      done(add, 'fix');
      publish = failed(add, 'publish', REFUSED);
      fix = started(add, 'fix');
    });
    expect(publishRefusalOf(state, UNIT)).toMatchObject({
      stepId: publish,
      next: 'fix-step',
      unmet: [
        'requirements R9 — the requirement has no proven change',
        'sieve destructive-migration:migrations/0004.up.sql — разрушающий оператор миграции',
      ],
    });
    expect(fixBriefText(state, UNIT, fix)).toBe(
      [
        `Publishing was refused (publish step ${publish}): fix every unmet condition, then it runs again:`,
        '- requirements R9 — the requirement has no proven change',
        '- sieve destructive-migration:migrations/0004.up.sql — разрушающий оператор миграции',
      ].join('\n'),
    );
    expect(findingsOf(state, UNIT)).toHaveLength(1);
  });

  it('a refusal right after review carries both blocks; a failed fix retry keeps them, a done fix closes them', () => {
    let retry = '';
    let after = '';
    let publish = '';
    const state = fold((add) => {
      done(add, 'review', [f('a.ts', 1, 'minor', 'naming')]);
      publish = failed(add, 'publish', 'publish-refused: resolve-conflict: rebase stopped on a.ts');
      failed(add, 'fix', 'hook: red check');
      retry = started(add, 'fix');
    });
    expect(fixBriefText(state, UNIT, retry)).toBe(
      [
        `Publishing was refused on a conflict with the base (publish step ${publish}): resolve it, then it runs again:`,
        '- rebase stopped on a.ts',
        'Review findings to fix (1):',
        '1. `a.ts:1` [minor] — naming',
      ].join('\n'),
    );
    const closed = fold((add) => {
      done(add, 'review', [f('a.ts', 1, 'minor', 'naming')]);
      failed(add, 'publish', REFUSED);
      done(add, 'fix');
      after = started(add, 'fix');
    });
    expect(fixBriefText(closed, UNIT, after)).toBeNull();
  });

  it('refusals that do not lead into the fix step, and a later successful publish, add nothing', () => {
    for (const reason of [
      'publish-refused: wait-forge: forge-unknown 502',
      'publish-refused: ask: 1 open human point',
      'publisher-unwired: no publish hook answered',
    ]) {
      let fix = '';
      const state = fold((add) => {
        failed(add, 'publish', reason);
        fix = started(add, 'fix');
      });
      expect(fixBriefText(state, UNIT, fix)).toBeNull();
    }
    let fix = '';
    const state = fold((add) => {
      failed(add, 'publish', REFUSED);
      done(add, 'publish');
      fix = started(add, 'fix');
    });
    expect(publishRefusalOf(state, UNIT)).toBeNull();
    expect(fixBriefText(state, UNIT, fix)).toBeNull();
  });

  it('a huge round and a huge refusal stay inside the section budget, the rest named; the fix brief still builds beside the largest previous attempt', () => {
    let fix = '';
    let publish = '';
    const long = 'я'.repeat(900);
    const state = fold((add) => {
      done(
        add,
        'review',
        Array.from({ length: 40 }, (_, i) => f(`src/f${i}.ts`, i + 1, 'major', `${i} ${long}`)),
      );
      publish = failed(
        add,
        'publish',
        `publish-refused: fix-step: ${Array.from({ length: 30 }, (_, i) => `sieve s${i} — ${long}`).join('; ')}`,
      );
      fix = started(add, 'fix');
    });
    const text = fixBriefText(state, UNIT, fix)!;
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(FIX_BRIEF_BYTES);
    const refusal = text.slice(0, text.indexOf('\nReview findings'));
    expect(Buffer.byteLength(refusal, 'utf8')).toBeLessThanOrEqual(REFUSAL_BRIEF_BYTES);
    expect(text).toMatch(
      new RegExp(`\\+\\d+ more unmet conditions: the reason of publish step ${publish}\\.`),
    );
    expect(text).toMatch(/\+\d+ more findings did not fit this brief: review step /);
    expect(text).toContain('Review findings to fix (40):');
    expect(text).toContain(' […]');
    expect(text).not.toContain('�');
    const attempt = previousAttemptPart({
      stepId: fix,
      recordId: 'r1',
      why: 'x'.repeat(2000),
      tier: null,
    })!;
    const brief = buildBrief([{ id: 'findings', text, from: 'test' }, attempt], 'fix');
    expect(brief.placed.map((p) => p.id)).toEqual(['findings', 'previous-attempt']);
  });
});

/** Запись реестра: поиск команды читает только id, argv и каталог. */
const check = (id: string, argv: string[], cwd = ''): CheckEntry =>
  ({ id, class: 'static', argv, cwd, unit: 'package' }) as CheckEntry;

const GATE_RED =
  'gate-red: compose-refused: red-unchanged js:lint:apps/web (defect: красный в изменённом замыкании на финальном дереве); service-env js:test:. (env: нет вердикта: env); review-open 01a1-review';

describe('fix brief after a red final gate (stage 13 ts-s-01d)', () => {
  it('the fix after a gate-red names every unmet condition first, with the registry check call and command; env is marked', () => {
    let gate = '';
    let fix = '';
    const state = fold((add) => {
      done(add, 'review', [f('a.ts', 1, 'minor', 'naming')]);
      gate = failed(add, 'final-gate', GATE_RED);
      fix = started(add, 'fix');
    });
    expect(gateRefusalOf(state, UNIT)).toMatchObject({ stepId: gate, more: 0 });
    const commandOf = commandOfRegistry([
      check('js:lint', ['pnpm', '--filter', '{units}', 'lint']),
      check('js:test', ['pnpm', 'vitest', 'run', '--root', '{units}'], 'apps'),
    ]);
    expect(fixBriefText(state, UNIT, fix, commandOf)).toBe(
      [
        `The final check refused (step ${gate}): fix every unmet condition, then it runs again:`,
        '- red-unchanged js:lint:apps/web (defect: красный в изменённом замыкании на финальном дереве) — reproduce: check {"checkId":"js:lint","scope":["apps/web"]}; command: pnpm --filter apps/web lint',
        '- service-env js:test:. (env: нет вердикта: env) (environment, not a code change) — reproduce: check {"checkId":"js:test"}; command: pnpm vitest run --root (in apps)',
        '- review-open 01a1-review',
        'Review findings to fix (1):',
        '1. `a.ts:1` [minor] — naming',
      ].join('\n'),
    );
    // Реестр не прочитан: проверка названа по ссылке, команды нет — так и сказано.
    expect(fixBriefText(state, UNIT, fix)).toContain(
      '- red-unchanged js:lint:apps/web (defect: красный в изменённом замыкании на финальном дереве) — reproduce: check {"checkId":"js:lint","scope":["apps/web"]}; command: not read (registry unavailable)',
    );
  });

  it('a done fix after the red closes it; a green gate after it, or a plain gate failure, adds nothing', () => {
    let after = '';
    const closed = fold((add) => {
      failed(add, 'final-gate', GATE_RED);
      done(add, 'fix');
      after = started(add, 'fix');
    });
    expect(gateRefusalOf(closed, UNIT)).not.toBeNull();
    expect(fixBriefText(closed, UNIT, after)).toBeNull();
    let fix = '';
    const green = fold((add) => {
      failed(add, 'final-gate', GATE_RED);
      done(add, 'final-gate');
      fix = started(add, 'fix');
    });
    expect(gateRefusalOf(green, UNIT)).toBeNull();
    expect(fixBriefText(green, UNIT, fix)).toBeNull();
    const plain = fold((add) => {
      failed(add, 'final-gate', 'hook: compose-refused unit stop');
      fix = started(add, 'fix');
    });
    expect(gateRefusalOf(plain, UNIT)).toBeNull();
    const other = fold((add) => {
      failed(add, 'final-gate', GATE_RED, OTHER);
      fix = started(add, 'fix');
    });
    expect(fixBriefText(other, UNIT, fix)).toBeNull();
  });

  it('a file handed over by the red of THIS gate attempt is named as the unit’s own to fix; an older hand-over and another unit get no line', () => {
    const MATE = newId();
    const unit = (add: Add, unitId: string, name: string, after: string[]) =>
      add('unit.created', {
        unitId,
        name,
        repoKey: 'r',
        branch: `b/${name}`,
        ownedPaths: [name === 'later' ? 'cmd/main.go' : 'lib/**'],
        after,
        contract: false,
        splitId: TASK,
      });
    const owned = (add: Add, unitId: string, paths: string[]) =>
      add('unit.owned', { unitId, paths, from: [MATE], decisionId: newId() });
    const gateFailed = (add: Add, handed: string[] | null): string => {
      const stepId = started(add, 'final-gate');
      if (handed) owned(add, UNIT, handed);
      add('step.transition', { stepId, event: 'fail', from: 'running', to: 'failed' }, { stepId });
      add('step.ended', { stepId, outcome: 'failed', basis: 'core', reason: GATE_RED }, { stepId });
      return stepId;
    };
    let fix = '';
    const fresh = fold((add) => {
      unit(add, UNIT, 'first', []);
      unit(add, MATE, 'later', [UNIT]);
      gateFailed(add, ['cmd/main.go']);
      fix = started(add, 'fix');
    });
    const text = fixBriefText(fresh, UNIT, fix)!;
    expect(text).toContain('Owned now by this unit too: cmd/main.go');
    expect(text).toContain('shared by later along the split order');
    expect(
      Buffer.byteLength(text.split('\n').find((l) => l.startsWith('Owned now'))!),
    ).toBeLessThanOrEqual(460);
    const stale = fold((add) => {
      unit(add, UNIT, 'first', []);
      unit(add, MATE, 'later', [UNIT]);
      owned(add, UNIT, ['cmd/main.go']);
      gateFailed(add, null);
      fix = started(add, 'fix');
    });
    expect(fixBriefText(stale, UNIT, fix)).not.toContain('Owned now');
    const otherUnit = fold((add) => {
      unit(add, UNIT, 'first', []);
      unit(add, MATE, 'later', [UNIT]);
      gateFailed(add, ['cmd/main.go']);
      fix = started(add, 'fix', 'fix', MATE);
    });
    expect(fixBriefText(otherUnit, MATE, fix) ?? '').not.toContain('Owned now');
  });

  it('the reason tail +N more rides into the brief as the count of conditions left out', () => {
    let gate = '';
    let fix = '';
    const state = fold((add) => {
      gate = failed(add, 'final-gate', `${GATE_RED}; +7 more`);
      fix = started(add, 'fix');
    });
    const text = fixBriefText(state, UNIT, fix)!;
    expect(text.split('\n').at(-1)).toBe(
      `+7 more unmet conditions: the reason of final check step ${gate}.`,
    );
  });

  it('registry lookup: the longest id prefix wins (ids carry «:»), {units} expands on the unit, parts with spaces are quoted', () => {
    const commandOf = commandOfRegistry([
      check('js:test', ['vitest']),
      check('js:test:e2e', ['playwright', 'test', '--project', 'a b', '{units}'], 'e2e'),
      check('captured:1a2b3c4d', ['node', 'tools/x.mjs']),
    ]);
    expect(commandOf('js:test:e2e:apps/web')).toEqual({
      checkId: 'js:test:e2e',
      unit: 'apps/web',
      command: 'playwright test --project "a b" apps/web (in e2e)',
    });
    expect(commandOf('js:test:apps/web')).toEqual({
      checkId: 'js:test',
      unit: 'apps/web',
      command: 'vitest',
    });
    expect(commandOf('captured:1a2b3c4d:.')).toMatchObject({ checkId: 'captured:1a2b3c4d' });
    expect(commandOf('go:vet:.')).toBeNull();
  });
});
