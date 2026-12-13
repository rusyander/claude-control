import type { LearnedRaise, WindowDecision } from '@agentdeck/contracts/core/economy';
import type { Route } from '@agentdeck/contracts/core/routes';
import type { TierSite } from '../../tier-capture.types.ts';
import type { AllowedRoute, OverrideRow, TierInput, TierLadder } from '../../tier.types.ts';

/**
 * Золотой корпус суда `tier` (этап 18, P198): входы, на которых выход суда заморожен ДО первой
 * правки маршрутизации многих провайдеров. Каждый случай — один путь суда, который этап 18 не
 * вправе сдвинуть при выключенном делегировании: понижение механики и его отказы, ревьюер не
 * слабее автора на одном CLI, подъём плана, окно, начатая задача, платный ключ, эскалация,
 * обучение, реестр, пол плана, второе ревью без автора. Корпус — данные: функции входа (`learnedRaise`,
 * `registry`) снимает `captureTierInput`, повтор отвечает из таблиц.
 *
 * Чего здесь нет нарочно: ревью с автором на ДРУГОМ CLI — его усилие этап 18 перестаёт сравнивать
 * (G6, P196), выход такого случая обязан измениться. Так же нет окна `held` и ступени ниже по
 * долгому окну (P214): этап 18 сдвинул их выход осознанно — ревью автора на том же CLI в долгом
 * окне ждёт окно, а не опускается ниже автора (P196 над P214, `tier.reviewer-floor.test.ts`); а
 * замороженный каталог второго не примет. Новый случай — только до заморозки;
 * замороженный файл переписывать нельзя (`freeze.ts` отказывает).
 */

const TASK = '01920000-0000-7000-8000-0000000000a1';
const UNIT = '01920000-0000-7000-8000-0000000000b1';
const STEP = '01920000-0000-7000-8000-0000000000c1';

/** Лестница Claude в форме `tierLadderOf` (имена — только в данных фикстуры, P108). */
const CLAUDE: TierLadder = {
  models: ['haiku', 'sonnet', 'opus', 'fable'],
  aliases: [['claude-haiku'], ['claude-sonnet'], ['claude-opus'], ['claude-fable']],
  efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  autoCeiling: 'opus',
  planFloor: { standard: 'opus', strongest: 'fable', effort: 'xhigh' },
};
/** У Qwen лестницы нет: понижать и сравнивать нечем. */
const LADDERS: Readonly<Record<string, TierLadder>> = { claude: CLAUDE };

const LOGIN: AllowedRoute = {
  adapter: 'claude',
  route: { kind: 'cli-login', id: 'cli-login:claude' },
  modelPattern: '*',
};
const QWEN_LOGIN: AllowedRoute = {
  adapter: 'qwen',
  route: { kind: 'cli-login', id: 'cli-login:qwen' },
  modelPattern: '*',
};
const KEY: AllowedRoute = {
  adapter: 'claude',
  route: { kind: 'api-key', id: 'api-key:claude' },
  modelPattern: 'claude-*',
};
const LOCAL: AllowedRoute = {
  adapter: 'claude',
  route: { kind: 'local', id: 'local:own' },
  modelPattern: 'qwen3-coder',
};

let seq = 10;
const override = (
  scope: OverrideRow['scope'],
  field: OverrideRow['field'],
  value: string | null,
): OverrideRow => ({
  seq: (seq += 1),
  scope,
  scopeId: { task: TASK, unit: UNIT, step: STEP }[scope],
  field,
  value,
  timing: 'safe-point',
});

/**
 * Окно корпуса — только `refused`/`open`: окна `held` (и ступени ниже по долгому окну) здесь нет, см. шапку;
 * тип не пропускает `held` — его окно несло бы `defer`, а этот помощник всегда пишет `[]` (F-305).
 */
const window = (
  routeId: string,
  verdict: Exclude<WindowDecision['verdict'], 'held'>,
): WindowDecision => ({
  routeId,
  limitKind: 'window',
  verdict,
  defer: [],
  resumeAt: null,
  reasons: [],
});

const route = (id: string, kind: Route['kind'], offline = false): Route =>
  ({
    id,
    kind,
    caps: {
      dialects: ['anthropic-messages'],
      offline,
      sessionCap: null,
    },
  }) as unknown as Route;

/** Реестр маршрутов фикстуры: `ofKind` и `require` — то, что суд спросит, снимется таблицей. */
const registryOf = (routes: readonly Route[]): NonNullable<TierInput['registry']> => ({
  ofKind: (kind) => routes.filter((r) => r.kind === kind),
  require: (id) => {
    const got = routes.find((r) => r.id === id);
    if (!got) throw new Error(`no route ${id}`);
    return got;
  },
});

const base = (over: Partial<TierInput> = {}): TierInput => ({
  taskId: TASK,
  unitId: UNIT,
  stepId: STEP,
  stepModel: { tier: 'ceiling' },
  allowed: [LOGIN],
  ceiling: 'opus',
  overrides: [],
  stepKind: 'implement',
  stepChecks: { mid: 'narrow', required: [] },
  ladders: LADDERS,
  project: 'repo-a',
  ...over,
});

const mechanical = {
  row: { tier: 'lower-if-mechanical', effort: 'high' },
  source: 'profile',
} as const;
const implement = { row: { tier: 'ceiling', effort: 'high' }, source: 'profile' } as const;

const raise: LearnedRaise = {
  rungs: 1,
  evidence: ['01920000-0000-7000-8000-0000000000d1'],
  rate: 0.5,
  samples: 10,
  basis: 'key',
};

export interface GoldenCase {
  name: string;
  site: TierSite;
  input: TierInput;
}

export const GOLDEN_CASES: readonly GoldenCase[] = [
  {
    name: 'implement on claude at the ceiling',
    site: 'step',
    input: base({ role: 'implement', roleRow: implement }),
  },
  {
    name: 'mechanical lowered one rung on claude',
    site: 'step',
    input: base({ stepKind: 'implement', role: 'mechanical', roleRow: mechanical }),
  },
  {
    name: 'mechanical kept: model is the human override (task)',
    site: 'step',
    input: base({
      role: 'mechanical',
      roleRow: mechanical,
      overrides: [override('task', 'model', 'opus')],
    }),
  },
  {
    name: 'mechanical kept: model is the human role row',
    site: 'step',
    input: base({
      role: 'mechanical',
      roleRow: { row: { tier: 'lower-if-mechanical', model: 'sonnet' }, source: 'project' },
    }),
  },
  {
    name: 'mechanical kept: no mid checks',
    site: 'step',
    input: base({
      role: 'mechanical',
      roleRow: mechanical,
      stepChecks: { mid: 'none', required: [] },
    }),
  },
  {
    name: 'mechanical kept: already failed lower here',
    site: 'step',
    input: base({ role: 'mechanical', roleRow: mechanical, lowerFailedHere: true }),
  },
  {
    name: 'mechanical on ladderless qwen: never lowered',
    site: 'step',
    input: base({ allowed: [QWEN_LOGIN], ceiling: null, role: 'mechanical', roleRow: mechanical }),
  },
  {
    name: 'review raised to the author on the same adapter',
    site: 'step',
    input: base({
      stepKind: 'review',
      role: 'review',
      ceiling: 'sonnet',
      roleRow: { row: { tier: 'ceiling', effort: 'medium' }, source: 'profile' },
      author: { adapter: 'claude', model: 'opus', effort: 'high' },
    }),
  },
  {
    name: 'review below the author by the human override: one warning',
    site: 'step',
    input: base({
      stepKind: 'review',
      role: 'review',
      overrides: [override('unit', 'model', 'haiku')],
      author: { adapter: 'claude', model: 'opus', effort: 'xhigh' },
    }),
  },
  {
    name: 'review refused: author model outside the route pattern',
    site: 'step',
    input: base({
      stepKind: 'review',
      role: 'review',
      allowed: [{ ...LOGIN, modelPattern: 'sonnet' }],
      ceiling: null,
      author: { adapter: 'claude', model: 'opus', effort: null },
    }),
  },
  {
    name: 'plan effort raised for planning',
    site: 'step',
    input: base({
      stepKind: 'plan',
      role: 'plan',
      roleRow: { row: { tier: 'raise-for-planning' }, source: 'profile' },
    }),
  },
  {
    name: 'plan floor lifts the model above the task ceiling',
    site: 'step',
    input: base({
      stepKind: 'plan',
      role: 'plan',
      ceiling: 'sonnet',
      roleRow: { row: { tier: 'raise-for-planning' }, source: 'profile' },
      planFloor: { choice: 'standard' },
    }),
  },
  {
    name: 'raise-for-planning ignored on a work step',
    site: 'step',
    input: base({ stepModel: { tier: 'raise-for-planning' } }),
  },
  {
    name: 'effort max from the step clamped to xhigh',
    site: 'step',
    input: base({ stepModel: { tier: 'ceiling', effort: 'max' } }),
  },
  {
    name: 'effort max by the human stays',
    site: 'step',
    input: base({ overrides: [override('task', 'effort', 'max')] }),
  },
  {
    name: 'claude window refused at launch: the other login in the set is taken',
    site: 'step',
    input: base({
      allowed: [LOGIN, QWEN_LOGIN],
      windows: [window('cli-login:claude', 'refused')],
      stepClass: 'work',
    }),
  },
  {
    name: 'started task waits for its planned route (P169)',
    site: 'step-recheck',
    input: base({
      allowed: [LOGIN, QWEN_LOGIN],
      windows: [window('cli-login:claude', 'refused')],
      stepClass: 'work',
      started: true,
    }),
  },
  {
    name: 'paid key not taken on a login refusal without paid-on-refusal (P117)',
    site: 'step',
    input: base({
      allowed: [KEY, LOGIN],
      ceiling: null,
      windows: [window('cli-login:claude', 'refused')],
    }),
  },
  {
    name: 'paid key taken with paid-on-refusal (P117)',
    site: 'step',
    input: base({
      allowed: [KEY, LOGIN],
      ceiling: 'claude-opus-5',
      windows: [window('cli-login:claude', 'refused')],
      paidOnRefusal: true,
    }),
  },
  {
    name: 'escalation after a red check climbs effort first',
    site: 'step',
    input: base({
      role: 'implement',
      roleRow: implement,
      ceiling: 'opus',
      escalation: {
        cause: { stepId: STEP, seq: 40, recordId: null, why: 'red-check' },
        from: { model: 'sonnet', effort: 'high' },
      },
    }),
  },
  {
    name: 'escalation after a lowered failure',
    site: 'step',
    input: base({
      role: 'mechanical',
      roleRow: mechanical,
      escalation: {
        cause: { stepId: STEP, seq: 41, recordId: null, why: 'lowered-failure' },
        from: { model: 'sonnet', effort: 'high' },
      },
    }),
  },
  {
    name: 'learned promotion raises one rung',
    site: 'step',
    input: base({
      role: 'implement',
      roleRow: implement,
      ceiling: 'opus',
      stepModel: { tier: 'ceiling' },
      overrides: [],
      learnedRaise: () => raise,
      taskClass: 'M',
    }),
  },
  {
    name: 'registry known routes: caps offline counted, unregistered dropped',
    site: 'step',
    input: base({
      allowed: [LOGIN, LOCAL],
      registry: registryOf([
        route('cli-login:claude', 'cli-login'),
        route('api-key:claude', 'api-key'),
      ]),
    }),
  },
  {
    name: 'local route model taken from the route pattern',
    site: 'step',
    input: base({
      allowed: [LOCAL],
      ceiling: null,
      registry: registryOf([route('local:own', 'local', true)]),
    }),
  },
  {
    name: 'step routes outside the allowed set are dropped',
    site: 'step',
    input: base({ stepModel: { tier: 'ceiling', routes: [LOGIN, KEY] } }),
  },
  {
    name: 'model override outside every pattern refused',
    site: 'override-trial',
    input: base({ allowed: [KEY], overrides: [override('task', 'model', 'gpt-5')] }),
  },
  {
    name: 'adapter pin filters the set',
    site: 'override-trial',
    input: base({
      allowed: [LOGIN, QWEN_LOGIN],
      ceiling: null,
      overrides: [override('task', 'adapter', 'qwen')],
    }),
  },
  {
    name: 'second review avoids the first reviewer adapter (no author)',
    site: 'step',
    input: base({
      stepKind: 'review',
      role: 'review',
      allowed: [LOGIN, QWEN_LOGIN],
      ceiling: null,
      avoidAdapter: 'claude',
    }),
  },
  {
    name: 'board head of queue: no unit, no step',
    site: 'board-route',
    input: base({ unitId: null, stepId: null, stepKind: 'intake', project: null, started: false }),
  },
  {
    name: 'no allowed route at all',
    site: 'step',
    input: base({ allowed: [] }),
  },
];
