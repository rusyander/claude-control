import { LEAD_PROFILE_DEFAULTS, type RoleRow } from '@agentdeck/contracts/core/lead';
import { claudeRunFacts } from '@agentdeck/providers/claude';
import { codexRunFacts } from '@agentdeck/providers/codex';
import { tierLadderOf } from '@agentdeck/providers/ladder';
import { describe, expect, it } from 'vitest';
import { decideTier } from './tier.ts';
import { grantFilter, requiredGrantOf } from './route-grants.ts';
import { fusionModelsUnread } from './tier-fusion.ts';
import type { AllowedRoute, TierInput, TierLadder } from './tier.types.ts';

/**
 * Суд `tier` плана-кандидата (этап 18, P229a): шаг слота `k` берёт только тройку своего
 * планировщика — по роли `plan`, не по цене; D кандидатом не бывает. Обычный шаг плана тройку с одной
 * ролью `plan` не берёт (P195: план ведёт D). Окно отказало тройке слота — отказ с причиной, а не
 * другой маршрут.
 */

const TASK = '01920000-0000-7000-8000-0000000000a1';
const UNIT = '01920000-0000-7000-8000-0000000000b1';
const STEP = '01920000-0000-7000-8000-0000000000c1';

const D: AllowedRoute = {
  adapter: 'claude',
  route: { kind: 'cli-login', id: 'claude-login' },
  modelPattern: '*',
};
const QWEN: AllowedRoute = {
  adapter: 'qwen',
  route: { kind: 'local', id: 'local:own' },
  modelPattern: 'qwen-coder',
  roles: ['plan'],
};
const CODEX: AllowedRoute = {
  adapter: 'codex',
  route: { kind: 'cli-login', id: 'codex-login' },
  modelPattern: 'gpt-codex',
  roles: ['plan'],
};

const input = (over: Partial<TierInput> = {}): TierInput => ({
  taskId: TASK,
  unitId: UNIT,
  stepId: STEP,
  stepModel: { tier: 'ceiling' },
  stepKind: 'plan',
  allowed: [D, QWEN, CODEX],
  ceiling: null,
  overrides: [],
  defaultAdapter: 'claude',
  ...over,
});

describe('stage 18 P229a tier: a candidate plan runs on its slot triple only', () => {
  it('slot 2: codex taken by the plan role, every other triple named', () => {
    const d = decideTier(input({ fusionSlot: { slot: 2, route: CODEX } }));
    expect(d).toMatchObject({ ok: true, adapter: 'codex', route: CODEX.route, model: 'gpt-codex' });
    expect(d.reasons).toContain(
      'route claude/cli-login:claude-login/* not the planner of fusion slot 2 (codex/cli-login:codex-login/gpt-codex)',
    );
    // Метка маршрута не повторяет вид, когда id уже начинается с него (`local:own`, не `local:local:own`).
    expect(d.reasons).toContain(
      'route qwen/local:own/qwen-coder not the planner of fusion slot 2 (codex/cli-login:codex-login/gpt-codex)',
    );
  });

  it('the slot asks the plan role; a plan grant is granted, never a delegate', () => {
    expect(requiredGrantOf({ stepKind: 'plan', fusionSlot: { slot: 1, route: QWEN } })).toBe(
      'plan',
    );
    const split = grantFilter(
      {
        overrides: [],
        defaultAdapter: 'claude',
        stepKind: 'plan',
        fusionSlot: { slot: 1, route: QWEN },
      },
      [QWEN],
      { taskId: TASK, unitId: UNIT, stepId: STEP },
      (r) => r.adapter,
    );
    expect(split).toMatchObject({ granted: [QWEN], delegates: [], ungranted: [] });
  });

  it('a plain plan step never takes a plan-only triple: it stays on D (P195)', () => {
    const d = decideTier(input());
    expect(d).toMatchObject({ ok: true, adapter: 'claude' });
    expect(d.reasons).toContain(
      'route codex/cli-login:codex-login/gpt-codex not granted for a lead role: plan only (default provider claude)',
    );
  });

  it('the slot planner outside the set: refused with the slot named', () => {
    const d = decideTier(input({ allowed: [D, QWEN], fusionSlot: { slot: 2, route: CODEX } }));
    expect(d.ok).toBe(false);
    expect(d.reasons[0]).toBe(
      'no allowed route for fusion slot 2: planner codex/cli-login:codex-login/gpt-codex is not in the set',
    );
  });

  it('the slot window refused: the step is refused on its triple, never moved to D', () => {
    const d = decideTier(
      input({
        fusionSlot: { slot: 2, route: CODEX },
        windows: [
          {
            routeId: 'codex-login',
            limitKind: 'window',
            verdict: 'refused',
            defer: [],
            resumeAt: 1_000 + 2 * 3_600_000,
            reasons: ['five_hour refused'],
          },
        ],
      }),
    );
    expect(d.ok).toBe(false);
    expect(d.reasons).toContain(
      'route codex/cli-login:codex-login/gpt-codex skipped: window refused',
    );
  });
});

/**
 * Модель слота (P229a): лестницы — настоящие факты запуска (`packages/providers`), пол плана и строка
 * роли — как у шага плана D. Тройка слота с моделью в адресе берёт свою модель, ступень лестницы
 * туда не уходит; вход другого CLI берёт ступень СВОЕЙ лестницы, имя Claude туда не попадает.
 */
describe('stage 18 P229a tier: the model of a candidate slot', () => {
  const CLAUDE_LADDER = tierLadderOf(claudeRunFacts) as TierLadder;
  const CODEX_LADDER = tierLadderOf(codexRunFacts) as TierLadder;
  const OWN_ANY: AllowedRoute = {
    adapter: 'claude',
    route: { kind: 'local', id: 'local:own' },
    modelPattern: '*',
    roles: ['plan'],
  };
  const CODEX_ANY: AllowedRoute = { ...CODEX, modelPattern: '*' };
  const floored = (over: Partial<TierInput>): TierInput =>
    input({
      ladders: { claude: CLAUDE_LADDER, codex: CODEX_LADDER },
      roleRow: { row: LEAD_PROFILE_DEFAULTS.balanced.roles?.plan as RoleRow, source: 'profile' },
      planFloor: { choice: 'standard' },
      ceiling: 'opus',
      ...over,
    });

  it('claude on local:own with *: the first model the route serves, never the plan floor rung opus', () => {
    const d = decideTier(
      floored({
        allowed: [D, OWN_ANY],
        fusionSlot: { slot: 1, route: OWN_ANY },
        servedModels: (id) => (id === 'local:own' ? ['qwen3.8:27b', 'qwen3.8:9b'] : null),
      }),
    );
    expect(d).toMatchObject({
      ok: true,
      adapter: 'claude',
      route: OWN_ANY.route,
      model: 'qwen3.8:27b',
    });
    expect(d.reasons).toContain(
      'fusion slot 1: planner claude/local:own/* takes its own model qwen3.8:27b (the first route local:own serves under *), never a model ladder rung',
    );
  });

  it('a pattern narrower than * takes the first served model under it', () => {
    const route = { ...OWN_ANY, modelPattern: 'qwen3.8:9*' };
    const d = decideTier(
      floored({
        allowed: [D, route],
        fusionSlot: { slot: 1, route },
        servedModels: () => ['qwen3.8:27b', 'qwen3.8:9b'],
      }),
    );
    expect(d).toMatchObject({ ok: true, model: 'qwen3.8:9b' });
  });

  it('nothing served under the pattern (or the list not read): refused once, naming the fix, no rung invented', () => {
    for (const [served, list] of [
      [null, 'not read yet'],
      [['gemma-4'], 'gemma-4'],
      [[], 'none'],
    ] as const) {
      const d = decideTier(
        floored({
          allowed: [D, { ...OWN_ANY, modelPattern: 'qwen*' }],
          fusionSlot: { slot: 1, route: { ...OWN_ANY, modelPattern: 'qwen*' } },
          servedModels: () => served,
        }),
      );
      expect(d.ok).toBe(false);
      expect(d.reasons[0]).toBe(
        `no model for fusion slot 1: planner claude/local:own/qwen* names none and route local:own serves none under qwen* (its models: ${list}); a model ladder rung is never sent to an addressed route — name the model in lead.fusion.planners[].model`,
      );
    }
  });

  it('F-137: only the refusal over an unread model list carries modelsUnread; wording of the reason does not matter to the executor', () => {
    const refuse = (served: string[] | null) =>
      decideTier(
        floored({
          allowed: [D, { ...OWN_ANY, modelPattern: 'qwen*' }],
          fusionSlot: { slot: 1, route: { ...OWN_ANY, modelPattern: 'qwen*' } },
          servedModels: () => served,
        }),
      );
    const unread = refuse(null);
    expect(unread).toMatchObject({ ok: false, modelsUnread: true });
    // Список прочитан, но под шаблоном пуст или чужой: это вердикт, ждать нечего.
    expect(refuse([])).not.toHaveProperty('modelsUnread');
    expect(refuse(['gemma-4'])).not.toHaveProperty('modelsUnread');
    // Исполнитель читает признак, а не текст: переписанная причина всё равно ждёт чтения.
    expect(
      fusionModelsUnread({ ...unread, reasons: ['models of the route are being read'] } as never),
    ).toBe(true);
    expect(fusionModelsUnread(unread)).toBe(true);
    expect(fusionModelsUnread(refuse([]))).toBe(false);
    // Чужой отказ с теми же словами в тексте — не «не прочитано».
    expect(
      fusionModelsUnread({ ok: false, reasons: ['x (its models: not read yet) y'] } as never),
    ).toBe(false);
  });

  it('a model named in the planner (concrete pattern) is kept as is', () => {
    const route = { ...OWN_ANY, modelPattern: 'qwen3.8:9b' };
    const d = decideTier(
      floored({
        allowed: [D, route],
        fusionSlot: { slot: 1, route },
        servedModels: () => ['qwen3.8:27b', 'qwen3.8:9b'],
      }),
    );
    expect(d).toMatchObject({ ok: true, model: 'qwen3.8:9b' });
    expect(d.reasons.some((r) => r.startsWith('fusion slot 1: planner'))).toBe(false);
  });

  it('codex login with *: a rung of the codex ladder under the plan floor, never a Claude name', () => {
    const d = decideTier(
      floored({ allowed: [D, CODEX_ANY], fusionSlot: { slot: 1, route: CODEX_ANY } }),
    );
    expect(d.ok).toBe(true);
    if (!d.ok) return;
    expect(d.adapter).toBe('codex');
    // Ступень своей лестницы, а лестницы нет — модель самого CLI (`ceilingOn`, W3-D).
    if (CODEX_LADDER.models.length === 0) expect(d.model).toBeNull();
    else expect(CODEX_LADDER.models).toContain(d.model);
    expect(CLAUDE_LADDER.models).not.toContain(d.model);
    expect(d.reasons.some((r) => r.startsWith('fusion slot 1: planner'))).toBe(false);
  });
});
