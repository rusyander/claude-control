import { describe, expect, it } from 'vitest';
import { claudeRunFacts } from '@agentdeck/providers/claude';
import { capabilityFactsOf } from '@agentdeck/providers/ladder';
import { qwenRunFacts } from '@agentdeck/providers/qwen';
import { decideTier } from './tier.ts';
import type { AllowedRoute, TierInput, TierLadder } from './tier.types.ts';

/**
 * Ревьюер не слабее автора между разными CLI (этап 18, G6, P196). Усилие у каждого CLI — своя
 * лестница своих слов: `xhigh` Claude нет у Codex, а `high` Codex и `high` Claude совпали только
 * именем. До этапа 18 усилие автора мерилось лестницей РЕВЬЮЕРА — неверно в обе стороны: автор
 * Claude на `xhigh` против ревьюера Codex терял пол (`xhigh` нет на лестнице Codex), а автор Codex
 * на `high` поднимал ревьюера Claude словом чужой лестницы. Теперь усилие сравнивается только на
 * одной лестнице (один CLI); между CLI — нет, и решение называет это.
 */

const TASK = '01920000-0000-7000-8000-0000000000a1';
const UNIT = '01920000-0000-7000-8000-0000000000b1';
const STEP = '01920000-0000-7000-8000-0000000000c1';

const CLAUDE: TierLadder = {
  models: ['haiku', 'sonnet', 'opus', 'fable'],
  aliases: [['claude-haiku'], ['claude-sonnet'], ['claude-opus'], ['claude-fable']],
  efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  autoCeiling: 'opus',
};
/** Лестница Codex в форме `tierLadderOf`: моделей нет, усилие low..high. */
const CODEX: TierLadder = { models: [], aliases: [], efforts: ['low', 'medium', 'high'] };

const CLAUDE_LOGIN: AllowedRoute = {
  adapter: 'claude',
  route: { kind: 'cli-login', id: 'cli-login:claude' },
  modelPattern: '*',
};
const CODEX_LOGIN: AllowedRoute = {
  adapter: 'codex',
  route: { kind: 'cli-login', id: 'cli-login:codex' },
  modelPattern: '*',
};

const QWEN_LOGIN: AllowedRoute = {
  adapter: 'qwen',
  route: { kind: 'cli-login', id: 'cli-login:qwen' },
  modelPattern: '*',
};
/** Факты способности из фактов запуска провайдеров — как их отдают переходники загрузки. */
const FACTS: NonNullable<TierInput['capabilities']> = {
  claude: capabilityFactsOf(claudeRunFacts)!,
  qwen: capabilityFactsOf(qwenRunFacts)!,
};

const review = (over: Partial<TierInput>): TierInput => ({
  taskId: TASK,
  unitId: UNIT,
  stepId: STEP,
  stepModel: { tier: 'ceiling' },
  allowed: [CLAUDE_LOGIN],
  ceiling: null,
  overrides: [],
  stepKind: 'review',
  role: 'review',
  ladders: { claude: CLAUDE, codex: CODEX },
  ...over,
});

describe('stage 18 reviewer floor across adapters (G6, P196)', () => {
  it('Claude author xhigh, Codex reviewer: effort is not compared on the Codex ladder, the decision names it', () => {
    const got = decideTier(
      review({
        allowed: [CODEX_LOGIN],
        roleRow: { row: { tier: 'ceiling', effort: 'medium' }, source: 'profile' },
        author: { adapter: 'claude', model: 'opus', effort: 'xhigh' },
      }),
    );
    expect(got.ok).toBe(true);
    if (!got.ok) return;
    expect(got.adapter).toBe('codex');
    expect(got.effort).toBe('medium');
    expect(got.sources.effort).toBe('profile');
    expect(got.reasons).toContainEqual(
      expect.stringMatching(
        /^reviewer on codex vs author on claude: effort not compared across adapters/,
      ),
    );
  });

  it('Codex author high, Claude reviewer low: the reviewer is not raised by a word of the other ladder', () => {
    const got = decideTier(
      review({
        allowed: [CLAUDE_LOGIN],
        ceiling: 'opus',
        roleRow: { row: { tier: 'ceiling', effort: 'low' }, source: 'profile' },
        author: { adapter: 'codex', model: null, effort: 'high' },
      }),
    );
    expect(got.ok).toBe(true);
    if (!got.ok) return;
    expect(got.adapter).toBe('claude');
    expect(got.effort).toBe('low');
    expect(got.sources.effort).toBe('profile');
    expect(got.reasons.join('\n')).not.toMatch(/reviewer raised to the author/);
  });

  it('P196 Claude author opus (frontier), Qwen Code cross reviewer (standard): refused by class, flagged for the cross skip', () => {
    const got = decideTier(
      review({
        allowed: [QWEN_LOGIN],
        capabilities: FACTS,
        author: { adapter: 'claude', model: 'opus', effort: 'xhigh' },
      }),
    );
    expect(got.ok).toBe(false);
    if (got.ok) return;
    expect(got.reviewerClass).toBe(true);
    expect(got.reasons[0]).toBe(
      "reviewer cannot reach the author's capability frontier on qwen/cli-login:qwen/* (reviewer standard)",
    );
  });

  it('P196 Qwen Code author (standard), Claude reviewer haiku (standard): passes, both classes named, effort not compared', () => {
    const got = decideTier(
      review({
        allowed: [CLAUDE_LOGIN],
        ceiling: 'haiku',
        capabilities: FACTS,
        author: { adapter: 'qwen', model: null, effort: null },
      }),
    );
    expect(got.ok).toBe(true);
    if (!got.ok) return;
    expect(got.model).toBe('haiku');
    expect(got.reasons).toContain(
      'reviewer on claude vs author on qwen: effort not compared across adapters; capability standard vs author standard',
    );
  });

  it('P196 a Qwen Code author lifted to strong by the human: the Claude reviewer haiku is raised by class to sonnet', () => {
    const got = decideTier(
      review({
        allowed: [CLAUDE_LOGIN],
        // Потолок задачи — haiku: пол класса автора поднимает ревьюера и над ним (как P35).
        ceiling: 'haiku',
        capabilities: FACTS,
        machineCapabilities: [{ adapter: 'qwen', model: '*', capability: 'strong' }],
        author: { adapter: 'qwen', model: null, effort: null },
      }),
    );
    expect(got.ok).toBe(true);
    if (!got.ok) return;
    expect(got.model).toBe('sonnet');
    expect(got.sources.model).toBe('author');
    expect(got.reasons).toContain(
      'reviewer on claude vs author on qwen: effort not compared across adapters; capability standard vs author strong; reviewer raised haiku → sonnet',
    );
  });

  it('P196 a cross reviewer pinned by the human below the author: one warning, no refusal', () => {
    const got = decideTier(
      review({
        allowed: [QWEN_LOGIN],
        capabilities: FACTS,
        overrides: [
          {
            seq: 1,
            scope: 'task',
            scopeId: TASK,
            field: 'model',
            value: 'qwen3-coder',
            timing: 'now',
          },
        ],
        author: { adapter: 'claude', model: 'opus', effort: null },
      }),
    );
    expect(got.ok).toBe(true);
    if (!got.ok) return;
    expect(got.warnings).toEqual([
      'reviewer below the author by user override: standard < frontier',
    ]);
  });

  it('P196 without capability facts the cross review keeps the pre-stage note only (no class floor)', () => {
    const got = decideTier(
      review({
        allowed: [QWEN_LOGIN],
        author: { adapter: 'claude', model: 'opus', effort: null },
      }),
    );
    expect(got.ok).toBe(true);
    if (!got.ok) return;
    expect(got.reasons).toContain(
      'reviewer on qwen vs author on claude: effort not compared across adapters',
    );
  });

  it('same adapter: effort still compared on that one ladder (xhigh author raises a high reviewer)', () => {
    const got = decideTier(
      review({
        ceiling: 'opus',
        roleRow: { row: { tier: 'ceiling', effort: 'high' }, source: 'profile' },
        author: { adapter: 'claude', model: 'opus', effort: 'xhigh' },
      }),
    );
    expect(got.ok).toBe(true);
    if (!got.ok) return;
    expect(got.effort).toBe('xhigh');
    expect(got.sources.effort).toBe('author');
    expect(got.reasons).toContainEqual('reviewer raised to the author: effort high < xhigh');
  });

  describe('a long window step-down never puts the reviewer below the author (P196 over P214)', () => {
    /** Долгое окно Claude на 99 %: шаг ревью опустился бы на ступень того же CLI. */
    const LONG: NonNullable<TierInput['windows']> = [
      {
        routeId: 'cli-login:claude',
        limitKind: 'window',
        verdict: 'held',
        defer: ['work', 'review', 'background'],
        resumeAt: null,
        reasons: ['seven_day ≥99%'],
        stepDown: true,
        window: 'seven_day',
      },
    ];
    /** То же длинное окно плюс вход Qwen Code, держащийся своим окном без ступени ниже: не предложение. */
    const LONG_QWEN_HELD: NonNullable<TierInput['windows']> = [
      ...LONG,
      {
        routeId: 'cli-login:qwen',
        limitKind: 'window',
        verdict: 'held',
        defer: ['work', 'review', 'background'],
        resumeAt: null,
        reasons: ['five_hour ≥99%'],
      },
    ];
    const crossReview = (authorClass: 'frontier' | 'standard') =>
      decideTier(
        review({
          allowed: [CLAUDE_LOGIN],
          ceiling: 'opus',
          capabilities: FACTS,
          windows: LONG,
          machineCapabilities: [{ adapter: 'qwen', model: '*', capability: authorClass }],
          author: { adapter: 'qwen', model: null, effort: null },
        }),
      );

    it('frontier Qwen Code author: opus → sonnet would be weaker — the step waits for the window instead', () => {
      const got = crossReview('frontier');
      expect(got.ok).toBe(false);
      if (got.ok) return;
      expect(got.waits?.verdict).toBe('held');
      expect(got.reasons.join('\n')).toContain(
        'window held: a rung below (opus→sonnet) puts the reviewer below the author',
      );
    });

    it('the waiting step offers the other usable routes as a click (P169): the hold never switches by itself', () => {
      const got = decideTier(
        review({
          allowed: [CLAUDE_LOGIN, QWEN_LOGIN, CODEX_LOGIN],
          ceiling: 'opus',
          capabilities: FACTS,
          windows: LONG_QWEN_HELD,
          machineCapabilities: [
            { adapter: 'qwen', model: '*', capability: 'frontier' },
            { adapter: 'codex', model: '*', capability: 'frontier' },
          ],
          author: { adapter: 'qwen', model: null, effort: null },
        }),
      );
      expect(got.ok).toBe(false);
      if (got.ok) return;
      expect(got.waits?.route.adapter).toBe('claude');
      expect(got.offers).toEqual(['cli:codex']);
      // Один маршрут в наборе — предлагать нечего, но поле есть: экран знает, что клика нет.
      const alone = crossReview('frontier');
      expect(alone.ok === false && alone.offers).toEqual([]);
    });

    /** Автор Claude opus (frontier), долгое окно Claude: ступень ниже — sonnet < opus, шаг ждёт. */
    const frontierAuthor = (over: Partial<TierInput>) =>
      decideTier(
        review({
          allowed: [CLAUDE_LOGIN, QWEN_LOGIN],
          ceiling: 'opus',
          capabilities: FACTS,
          windows: LONG,
          author: { adapter: 'claude', model: 'opus', effort: 'xhigh' },
          ...over,
        }),
      );

    it('a click below the reviewer floor is never offered: standard Qwen Code under a frontier Claude author drops out', () => {
      const got = frontierAuthor({});
      expect(got.ok).toBe(false);
      if (got.ok) return;
      expect(got.waits?.route.adapter).toBe('claude');
      expect(got.offers).toEqual([]);
      // Тот же клик, судимый как правка задачи, — отказ класса: предложение кончило бы шаг no-route.
      const clicked = frontierAuthor({
        overrides: [
          { seq: 1, scope: 'task', scopeId: TASK, field: 'adapter', value: 'qwen', timing: 'now' },
        ],
      });
      expect(clicked.ok === false && clicked.reviewerClass).toBe(true);
      expect(clicked.ok === false && clicked.reviewerFloor).toBeUndefined();
    });

    it('a Qwen Code of the author class stays offered, and its click reviews', () => {
      const lifted = [{ adapter: 'qwen', model: '*', capability: 'frontier' as const }];
      const got = frontierAuthor({ machineCapabilities: lifted });
      expect(got.ok === false && got.offers).toEqual(['cli:qwen']);
      const clicked = frontierAuthor({
        machineCapabilities: lifted,
        overrides: [
          { seq: 1, scope: 'task', scopeId: TASK, field: 'adapter', value: 'qwen', timing: 'now' },
        ],
      });
      expect(clicked.ok).toBe(true);
      expect(clicked.ok && clicked.adapter).toBe('qwen');
    });

    it('the hold of a review filters its offers by class too: a reviewer of unknown class is no reviewer', () => {
      const got = frontierAuthor({
        allowed: [CLAUDE_LOGIN, QWEN_LOGIN, CODEX_LOGIN],
        machineCapabilities: [{ adapter: 'qwen', model: '*', capability: 'frontier' }],
      });
      expect(got.ok).toBe(false);
      if (got.ok) return;
      expect(got.reasons.join('\n')).toContain(
        'window held: a rung below (opus→sonnet) puts the reviewer below the author',
      );
      // Qwen Code поднят человеком до класса автора; у Codex фактов класса нет — не ревьюер.
      expect(got.offers).toEqual(['cli:qwen']);
    });

    it('a review never reaches the «no rung below» hold: the long window judges the route before the pick', () => {
      // Ревьюер без модели стоит на потолке автоматики, уровни ревьюера не опускают: модель, от
      // которой шагает окно, судит уже выбор маршрута. Потолок haiku — ступени ниже нет, вход Claude
      // держится окном, и ревью берёт годный маршрут того же класса, что автор haiku.
      const got = frontierAuthor({
        allowed: [CLAUDE_LOGIN, QWEN_LOGIN, CODEX_LOGIN],
        ceiling: 'haiku',
        author: { adapter: 'claude', model: 'haiku', effort: 'xhigh' },
      });
      expect(got.reasons.join('\n')).toContain(
        'route claude/cli-login:claude/* long window seven_day: no rung below haiku inside *',
      );
      expect(got.reasons.join('\n')).not.toContain('window held: long window and no rung below');
      expect(got.ok && got.adapter).toBe('qwen');
    });

    it('the started-task hold (P169) filters its offers through the same floor', () => {
      const FIVE: NonNullable<TierInput['windows']> = [
        {
          routeId: 'cli-login:claude',
          limitKind: 'window',
          verdict: 'held',
          defer: ['work', 'review', 'background'],
          resumeAt: null,
          reasons: ['five_hour ≥99%'],
        },
      ];
      const held = (over: Partial<TierInput>) =>
        frontierAuthor({
          windows: FIVE,
          started: true,
          startedOn: CLAUDE_LOGIN,
          ...over,
        });
      const got = held({});
      expect(got.ok).toBe(false);
      if (got.ok) return;
      expect(got.waits?.route.adapter).toBe('claude');
      expect(got.offers).toEqual([]);
      const lifted = held({
        machineCapabilities: [{ adapter: 'qwen', model: '*', capability: 'frontier' }],
      });
      expect(lifted.ok === false && lifted.offers).toEqual(['cli:qwen']);
    });

    it('standard Qwen Code author: sonnet still reviews it — the window steps down as before', () => {
      const got = crossReview('standard');
      expect(got.ok).toBe(true);
      if (!got.ok) return;
      expect(got.model).toBe('sonnet');
      expect(got.sources.model).toBe('window-step-down');
    });

    it('the levels already took the pick to the bottom: the «no rung below» hold offers the other routes the same way', () => {
      const lowered = (allowed: AllowedRoute[]) =>
        decideTier(
          review({
            stepKind: 'work',
            role: 'implement',
            stepModel: { tier: 'lower-if-mechanical' },
            allowed,
            ceiling: 'sonnet',
            windows: LONG_QWEN_HELD,
          }),
        );
      const got = lowered([CLAUDE_LOGIN, QWEN_LOGIN, CODEX_LOGIN]);
      expect(got.ok).toBe(false);
      if (got.ok) return;
      expect(got.reasons.join('\n')).toContain(
        'route claude/cli-login:claude/* window held: long window and no rung below haiku inside *',
      );
      expect(got.waits?.route.adapter).toBe('claude');
      expect(got.offers).toEqual(['cli:codex']);
      const alone = lowered([CLAUDE_LOGIN]);
      expect(alone.ok === false && alone.offers).toEqual([]);
    });

    it('a work step is no reviewer: the same window steps it down even past a frontier author', () => {
      const got = decideTier(
        review({
          stepKind: 'work',
          allowed: [CLAUDE_LOGIN],
          ceiling: 'opus',
          capabilities: FACTS,
          windows: LONG,
          machineCapabilities: [{ adapter: 'qwen', model: '*', capability: 'frontier' }],
          author: { adapter: 'qwen', model: null, effort: null },
        }),
      );
      expect(got.ok).toBe(true);
      if (!got.ok) return;
      expect(got.model).toBe('sonnet');
      expect(got.sources.model).toBe('window-step-down');
    });
  });

  describe('the click judge of a waiting step (stage 18): what it keeps and why its probe stops', () => {
    /** Два входа на CLI; держатся входы «a» обоих CLI — плановый Claude «a» и Codex «a». */
    const at = (adapter: string, id: string): AllowedRoute => ({
      adapter,
      route: { kind: 'cli-login', id },
      modelPattern: '*',
    });
    const CLAUDE_A = at('claude', 'claude-a');
    const CLAUDE_B = at('claude', 'claude-b');
    const CODEX_A = at('codex', 'codex-a');
    const CODEX_B = at('codex', 'codex-b');
    const heldOn = (routeId: string): NonNullable<TierInput['windows']>[number] => ({
      routeId,
      limitKind: 'window',
      verdict: 'held',
      defer: ['work', 'review', 'background'],
      resumeAt: null,
      reasons: ['five_hour ≥99%'],
    });
    const twoLogins = (over: Partial<TierInput>) =>
      decideTier(
        review({
          allowed: [CLAUDE_A, CODEX_A, CLAUDE_B, CODEX_B],
          windows: [heldOn('claude-a'), heldOn('codex-a')],
          started: true,
          startedOn: CLAUDE_A,
          ...over,
        }),
      );

    it('the probe of a click never judges its own clicks: two CLIs, each held on its planned login, still return', () => {
      // Проба cli:codex ждёт плановый вход Codex «a» и предлагала бы cli:claude, проба которого ждёт
      // Claude «a» и предлагала бы cli:codex — без границы пробы суд уходил бы в глубину без конца.
      for (const stepKind of ['work', 'review'] as const) {
        const got = twoLogins({ stepKind });
        expect(got.ok).toBe(false);
        if (got.ok) return;
        expect(got.waits?.route.route.id).toBe('claude-a');
        expect(got.offers).toEqual(['cli:codex']);
      }
    });

    it('a click whose probe is refused for another reason than the reviewer floor stays offered', () => {
      // Проба cli:codex — тоже отказ (P169 держит плановый Codex «a», хотя Codex «b» годен), но не
      // отказ пола: клик только переносит ожидание на Codex, выбор остаётся за человеком.
      expect(twoLogins({}).offers).toEqual(['cli:codex']);
      const clicked = twoLogins({
        overrides: [
          { seq: 1, scope: 'task', scopeId: TASK, field: 'adapter', value: 'codex', timing: 'now' },
        ],
      });
      expect(clicked.ok).toBe(false);
      if (clicked.ok) return;
      expect(clicked.waits?.route.route.id).toBe('codex-a');
      expect(clicked.reviewerClass).toBeUndefined();
    });
  });
});

describe('stage 18 review: long-window hold vs reviewer floor (F-63, F-106)', () => {
  const longWindow = (routeId: string): NonNullable<TierInput['windows']>[number] => ({
    routeId,
    limitKind: 'window',
    verdict: 'held',
    defer: ['work', 'review', 'background'],
    resumeAt: null,
    reasons: ['seven_day ≥99%'],
    stepDown: true,
    window: 'seven_day',
  });

  it('F-63: an author on the CLI default (the autoCeiling model) is not undercut by a rung below', () => {
    for (const authorModel of [null, 'opus']) {
      const got = decideTier(
        review({
          ceiling: 'opus',
          windows: [longWindow('cli-login:claude')],
          author: { adapter: 'claude', model: authorModel, effort: null },
        }),
      );
      expect(got.ok, `author model ${authorModel}`).toBe(false);
      if (got.ok) continue;
      expect(got.reasons.join('\n')).toContain(
        'window held: a rung below (opus→sonnet) puts the reviewer below the author',
      );
    }
  });

  it('F-63: an author on a rung below the ceiling still lets the reviewer step down to its rung', () => {
    const got = decideTier(
      review({
        ceiling: 'opus',
        windows: [longWindow('cli-login:claude')],
        author: { adapter: 'claude', model: 'sonnet', effort: null },
      }),
    );
    expect(got.ok && got.model).toBe('sonnet');
  });

  it('F-62: no rung of the chosen route reaches the author class: the next route of the pool does', () => {
    const HAIKU_LOGIN: AllowedRoute = { ...CLAUDE_LOGIN, modelPattern: 'haiku' };
    const KEY: AllowedRoute = {
      adapter: 'claude',
      route: { kind: 'api-key', id: 'api-key:claude' },
      modelPattern: '*',
    };
    for (const allowed of [
      [HAIKU_LOGIN, KEY],
      [KEY, HAIKU_LOGIN],
    ]) {
      const got = decideTier(
        review({
          allowed,
          ceiling: 'opus',
          capabilities: FACTS,
          machineCapabilities: [{ adapter: 'qwen', model: '*', capability: 'frontier' }],
          author: { adapter: 'qwen', model: null, effort: null },
        }),
      );
      expect(got.ok).toBe(true);
      if (!got.ok) return;
      expect([got.route.id, got.model]).toEqual(['api-key:claude', 'opus']);
      expect(got.reasons.some((r) => r.includes('left: reviewer cannot reach'))).toBe(true);
    }
    // Ни один маршрут пула не достаёт до класса автора — отказ класса прежний.
    const none = decideTier(
      review({
        allowed: [HAIKU_LOGIN],
        ceiling: 'opus',
        capabilities: FACTS,
        machineCapabilities: [{ adapter: 'qwen', model: '*', capability: 'frontier' }],
        author: { adapter: 'qwen', model: null, effort: null },
      }),
    );
    expect(none.ok === false && none.reviewerClass).toBe(true);
  });

  describe('the next route of the pool after a floor refusal (F-62 transition: F-80, F-81, F-130)', () => {
    const HAIKU_LOGIN: AllowedRoute = { ...CLAUDE_LOGIN, modelPattern: 'haiku' };
    const KEY: AllowedRoute = {
      adapter: 'claude',
      route: { kind: 'api-key', id: 'api-key:claude' },
      modelPattern: '*',
    };
    const FRONTIER_QWEN = [{ adapter: 'qwen', model: '*', capability: 'frontier' as const }];
    const classOf = (over: Partial<TierInput>) =>
      decideTier(
        review({
          ceiling: 'opus',
          capabilities: FACTS,
          machineCapabilities: FRONTIER_QWEN,
          author: { adapter: 'qwen', model: null, effort: null },
          ...over,
        }),
      );

    it('F-80: a route that cannot reach the author model on the same CLI hands over to the next route, both set orders', () => {
      for (const allowed of [
        [HAIKU_LOGIN, KEY],
        [KEY, HAIKU_LOGIN],
      ]) {
        const got = decideTier(
          review({
            allowed,
            ceiling: 'opus',
            author: { adapter: 'claude', model: 'opus', effort: null },
          }),
        );
        expect(got.ok, allowed.map((r) => r.route.id).join(',')).toBe(true);
        if (!got.ok) continue;
        expect([got.route.id, got.model]).toEqual(['api-key:claude', 'opus']);
        expect(got.reasons[0]).toBe(
          "route claude/cli-login:claude/haiku left: reviewer cannot reach the author's model opus on claude/cli-login:claude/haiku",
        );
      }
      // Ни один маршрут пула не достаёт модель автора — отказ прежний, без отказа класса.
      const none = decideTier(
        review({
          allowed: [HAIKU_LOGIN],
          author: { adapter: 'claude', model: 'opus', effort: null },
        }),
      );
      expect(none.ok).toBe(false);
      expect(none.ok === false && none.reviewerClass).toBeUndefined();
    });

    it('F-81: the next route that waits on a long window is the answer, not a class refusal that skips the review', () => {
      const got = classOf({
        allowed: [HAIKU_LOGIN, KEY],
        windows: [longWindow('api-key:claude')],
      });
      expect(got.ok).toBe(false);
      if (got.ok) return;
      expect(got.reviewerClass).toBeUndefined();
      expect(got.waits?.route.route.id).toBe('api-key:claude');
      expect(got.reasons[0]).toContain(
        'route claude/cli-login:claude/haiku left: reviewer cannot reach',
      );
      // Тот же ключ один в наборе — то же ожидание.
      const alone = classOf({ allowed: [KEY], windows: [longWindow('api-key:claude')] });
      expect(alone.ok === false && alone.waits?.route.route.id).toBe('api-key:claude');
    });

    it('F-130: a started task on the route the floor removes waits with offers, never moves to the next route unasked', () => {
      const started = classOf({
        allowed: [HAIKU_LOGIN, KEY],
        started: true,
        startedOn: HAIKU_LOGIN,
      });
      expect(started.ok).toBe(false);
      if (started.ok) return;
      expect(started.started).toBe(true);
      expect(started.waits?.route.route.id).toBe('cli-login:claude');
      expect(started.reviewerClass).toBeUndefined();
      expect(started.offers).toEqual([]);
      expect(started.reasons[0]).toContain(
        "reviewer cannot reach the author's capability frontier",
      );
      // Платный ключ, разрешённый задачей кликом человека, — вариант клика, а не молчаливый уход.
      const paid = classOf({
        allowed: [HAIKU_LOGIN, KEY],
        started: true,
        startedOn: HAIKU_LOGIN,
        paidOnRefusal: true,
      });
      expect(paid.ok).toBe(false);
      expect(paid.ok === false && paid.waits?.route.route.id).toBe('cli-login:claude');
      // Не начатая задача идёт на следующий маршрут, как прежде (F-62).
      const fresh = classOf({ allowed: [HAIKU_LOGIN, KEY] });
      expect(fresh.ok && fresh.route.id).toBe('api-key:claude');
    });
  });

  describe('F-82: the click-probe flag belongs to the review wait only', () => {
    const heldLong = (routeId: string): NonNullable<TierInput['windows']>[number] => ({
      routeId,
      limitKind: 'window',
      verdict: 'held',
      defer: ['work', 'review', 'background'],
      resumeAt: null,
      reasons: ['seven_day ≥99%'],
      stepDown: true,
      window: 'seven_day',
    });
    const work = (over: Partial<TierInput> = {}) =>
      decideTier(
        review({
          stepKind: 'work',
          role: 'implement',
          stepModel: { tier: 'lower-if-mechanical' },
          allowed: [CLAUDE_LOGIN, CODEX_LOGIN],
          ceiling: 'sonnet',
          // У Codex есть ступени модели: его длинное окно не держит маршрут, но у механики, уже
          // опущенной уровнем до низа, ниже нет ничего — проба клика на него тоже ждёт.
          ladders: {
            claude: CLAUDE,
            codex: {
              models: ['haiku', 'sonnet', 'opus'],
              aliases: [['x-haiku'], ['x-sonnet'], ['x-opus']],
              efforts: ['low', 'high'],
              autoCeiling: 'opus',
            },
          },
          windows: [heldLong('cli-login:claude'), heldLong('cli-login:codex')],
          ...over,
        }),
      );

    it('a work step waiting «no rung below» on both CLIs still offers the other CLI, also when started', () => {
      for (const over of [{}, { started: true, startedOn: CLAUDE_LOGIN }]) {
        const got = work(over);
        expect(got.ok).toBe(false);
        if (got.ok) continue;
        expect(got.waits?.route.adapter).toBe('claude');
        expect(got.offers).toEqual(['cli:codex']);
      }
    });
  });

  it('F-106: a click into a route that would itself wait below the author is not offered', () => {
    const QWEN: TierLadder = {
      models: ['q-small', 'q-max'],
      aliases: [['q-small'], ['q-max']],
      efforts: ['low', 'high'],
      autoCeiling: 'q-max',
    };
    const got = decideTier(
      review({
        allowed: [CLAUDE_LOGIN, QWEN_LOGIN],
        ladders: { claude: CLAUDE, qwen: QWEN },
        capabilities: FACTS,
        windows: [longWindow('cli-login:claude'), longWindow('cli-login:qwen')],
        machineCapabilities: [{ adapter: 'qwen', model: '*', capability: 'frontier' }],
        author: { adapter: 'qwen', model: 'q-max', effort: null },
      }),
    );
    expect(got.ok).toBe(false);
    if (got.ok) return;
    expect(got.waits?.route.adapter).toBe('claude');
    expect(got.offers).toEqual([]);
  });
});
