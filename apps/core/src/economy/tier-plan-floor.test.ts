import { LEAD_PROFILE_DEFAULTS, type RoleRow } from '@agentdeck/contracts/core/lead';
import { claudeRunFacts } from '@agentdeck/providers/claude';
import { codexRunFacts } from '@agentdeck/providers/codex';
import { tierLadderOf } from '@agentdeck/providers/ladder';
import { describe, expect, it } from 'vitest';
import { decideTier } from './tier.ts';
import type { AllowedRoute, TierDecision, TierInput, TierLadder } from './tier.types.ts';

/**
 * Пол шага плана (P213, D4) на чистом суде `tier`: лестницы Claude и Codex — из фактов запуска
 * (`packages/providers`), строки ролей — таблица профилей контрактов. Модель пола поднимает выбор
 * до ступени выбранного пола, усилие — до высшего, которое ядро выбирает само; человек главнее с
 * одним предупреждением; шаблон маршрута, который пол не пускает, даёт сильнейшую пускаемую.
 */

const TASK = '01920000-0000-7000-8000-0000000000a1';
const STEP = '01920000-0000-7000-8000-0000000000c1';

const CLAUDE = tierLadderOf(claudeRunFacts) as TierLadder;
const CODEX = tierLadderOf(codexRunFacts) as TierLadder;
const LOGIN: AllowedRoute = {
  adapter: 'claude',
  route: { kind: 'cli-login', id: 'claude-login' },
  modelPattern: '*',
};

const rowOf = (profile: keyof typeof LEAD_PROFILE_DEFAULTS): RoleRow =>
  LEAD_PROFILE_DEFAULTS[profile].roles?.plan as RoleRow;

const plan = (over: Partial<TierInput> = {}): TierInput => ({
  taskId: TASK,
  unitId: null,
  stepId: STEP,
  stepModel: { tier: 'ceiling' },
  allowed: [LOGIN],
  ceiling: null,
  overrides: [],
  stepKind: 'plan',
  role: 'plan',
  ladders: { claude: CLAUDE, codex: CODEX },
  roleRow: { row: rowOf('balanced'), source: 'profile' },
  planFloor: { choice: 'standard' },
  ...over,
});

const ok = (d: TierDecision) => {
  if (!d.ok) throw new Error(d.reasons.join('; '));
  return d;
};

describe('plan floor on the tier judge (P213)', () => {
  it('standard and strongest × economy, balanced, max-quality rows: opus·xhigh or fable·xhigh', () => {
    const table: [string, string, string, string][] = [];
    for (const choice of ['standard', 'strongest'] as const)
      for (const profile of ['economy', 'balanced', 'max-quality'] as const) {
        const d = ok(
          decideTier(
            plan({
              planFloor: { choice },
              roleRow: { row: rowOf(profile), source: 'profile' },
            }),
          ),
        );
        table.push([choice, profile, `${d.model}·${d.effort}`, d.sources.model]);
      }
    expect(table).toEqual([
      ['standard', 'economy', 'opus·xhigh', 'plan-floor'],
      ['standard', 'balanced', 'opus·xhigh', 'plan-floor'],
      ['standard', 'max-quality', 'opus·xhigh', 'plan-floor'],
      ['strongest', 'economy', 'fable·xhigh', 'plan-floor'],
      ['strongest', 'balanced', 'fable·xhigh', 'plan-floor'],
      ['strongest', 'max-quality', 'fable·xhigh', 'plan-floor'],
    ]);
  });

  it('economy: model and effort lifted, the decision names what was before and the reason', () => {
    const d = ok(decideTier(plan({ roleRow: { row: rowOf('economy'), source: 'profile' } })));
    expect(d.planFloor).toEqual({
      choice: 'standard',
      floor: 'opus',
      effort: 'xhigh',
      from: { model: null, effort: 'medium' },
      lifted: true,
    });
    expect(d.sources.effort).toBe('plan-floor');
    expect(d.applied).toBe('raised');
    expect(d.reasons).toContain(
      'plan floor standard: model cli default→opus, effort medium→xhigh on claude (task ceiling none)',
    );
  });

  it('a Sonnet task ceiling is lifted to the floor for the plan step', () => {
    const d = ok(decideTier(plan({ ceiling: 'sonnet' })));
    expect([d.model, d.effort]).toEqual(['opus', 'xhigh']);
    expect(d.reasons).toContain('plan floor standard: task ceiling sonnet → opus on claude');
  });

  it('a route that admits only sonnet: sonnet stays, the unavailable reason names it', () => {
    const only: AllowedRoute = { ...LOGIN, modelPattern: 'sonnet' };
    const d = ok(decideTier(plan({ allowed: [only] })));
    expect([d.model, d.effort]).toEqual(['sonnet', 'xhigh']);
    expect(d.planFloor?.unavailable).toBe(
      'opus and every rung down to sonnet are outside sonnet: sonnet kept',
    );
    expect(d.reasons.some((r) => r.startsWith('plan floor standard unavailable:'))).toBe(true);
  });

  it('another route of the same CLI that admits the floor is preferred over one that does not', () => {
    const sonnet: AllowedRoute = {
      ...LOGIN,
      route: { kind: 'cli-login', id: 'a' },
      modelPattern: 'sonnet',
    };
    const opus: AllowedRoute = {
      ...LOGIN,
      route: { kind: 'cli-login', id: 'b' },
      modelPattern: 'opus',
    };
    const d = ok(decideTier(plan({ allowed: [sonnet, opus] })));
    expect([d.route.id, d.model]).toEqual(['b', 'opus']);
    // Без пола — первый по порядку набора.
    const bare = ok(decideTier(plan({ allowed: [sonnet, opus], planFloor: undefined })));
    expect(bare.route.id).toBe('a');
  });

  it('a claude-* route with no task ceiling resolves the floor rung (the lifted ceiling names it)', () => {
    const prefixed: TierLadder = {
      models: ['claude-haiku', 'claude-sonnet', 'claude-opus', 'claude-fable'],
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      autoCeiling: 'claude-opus',
      planFloor: { standard: 'claude-opus', strongest: 'claude-fable', effort: 'xhigh' },
    };
    const route: AllowedRoute = { ...LOGIN, modelPattern: 'claude-*' };
    const d = ok(decideTier(plan({ allowed: [route], ladders: { claude: prefixed } })));
    expect([d.model, d.effort, d.sources.model]).toEqual(['claude-opus', 'xhigh', 'plan-floor']);
    // Без пола тот же шаг не находит модели: шаблон не «*», потолка нет.
    expect(
      decideTier(plan({ allowed: [route], ladders: { claude: prefixed }, planFloor: undefined }))
        .ok,
    ).toBe(false);
  });

  it('a human model below the floor wins with one warning (override and role-row model); a role-row effort is lifted', () => {
    const over = ok(
      decideTier(
        plan({
          overrides: [
            {
              seq: 5,
              scope: 'task',
              scopeId: TASK,
              timing: 'now',
              field: 'model',
              value: 'sonnet',
            },
          ],
        }),
      ),
    );
    expect([over.model, over.effort]).toEqual(['sonnet', 'xhigh']);
    expect(over.warnings).toEqual(['plan below the floor opus by override-task: sonnet']);
    expect(over.planFloor?.humanBelow).toBe('override-task: sonnet');
    const row = ok(
      decideTier(
        plan({
          roleRow: {
            row: { tier: 'ceiling', model: 'haiku', effort: 'medium' },
            source: 'project',
          },
        }),
      ),
    );
    expect([row.model, row.effort, row.sources.effort]).toEqual(['haiku', 'xhigh', 'plan-floor']);
    expect(row.warnings).toEqual(['plan below the floor opus by project: haiku']);
  });

  it('an explicit effort override below the floor effort wins with a warning', () => {
    const d = ok(
      decideTier(
        plan({
          overrides: [
            { seq: 5, scope: 'task', scopeId: TASK, timing: 'now', field: 'effort', value: 'low' },
          ],
        }),
      ),
    );
    expect([d.model, d.effort]).toEqual(['opus', 'low']);
    expect(d.warnings).toEqual(['plan below the floor effort xhigh by override-task: low']);
  });

  it('an Opus·xhigh plan step under standard is untouched (lifted false)', () => {
    const d = ok(
      decideTier(
        plan({
          ceiling: 'opus',
          roleRow: { row: { tier: 'ceiling', effort: 'xhigh' }, source: 'profile' },
        }),
      ),
    );
    expect([d.model, d.effort, d.sources.model, d.sources.effort]).toEqual([
      'opus',
      'xhigh',
      'ceiling',
      'profile',
    ]);
    expect(d.planFloor?.lifted).toBe(false);
    expect(d.reasons.some((r) => r.startsWith('plan floor'))).toBe(false);
  });

  it('no floor in the input (work step, old journal) → the choice is the plain one', () => {
    const d = ok(decideTier(plan({ planFloor: undefined, role: 'implement', stepKind: 'work' })));
    expect([d.model, d.effort]).toEqual([null, 'high']);
    expect(d).not.toHaveProperty('planFloor');
  });

  it('codex (no model rungs): the CLI model stays, effort goes to high', () => {
    const codex: AllowedRoute = {
      adapter: 'codex',
      route: { kind: 'cli-login', id: 'codex-login' },
      modelPattern: '*',
    };
    const d = ok(
      decideTier(plan({ allowed: [codex], roleRow: { row: rowOf('economy'), source: 'profile' } })),
    );
    expect([d.model, d.effort]).toEqual([null, 'high']);
    expect(d.planFloor).toMatchObject({ floor: null, effort: 'high', lifted: true });
  });

  it('a Fable floor stays Fable on the escalation retry (escalation never lowers below the floor)', () => {
    const d = ok(
      decideTier(
        plan({
          planFloor: { choice: 'strongest' },
          escalation: {
            cause: { stepId: STEP, seq: 9, recordId: null, why: 'red-check' },
            from: { model: 'fable', effort: 'xhigh' },
          },
        }),
      ),
    );
    expect([d.model, d.effort]).toEqual(['fable', 'xhigh']);
  });
});
