import type { LearnedRaise, LearnedRaiseQuery } from '@agentdeck/contracts/core/economy';
import type { Route } from '@agentdeck/contracts/core/routes';
import { describe, expect, it } from 'vitest';
import { decideTier } from './tier.ts';
import { replayTierInput } from './tier-capture.ts';
import type { TierCaptureRecord } from './tier-capture.types.ts';
import type { AllowedRoute, TierInput, TierLadder } from './tier.types.ts';

/**
 * Снятие входа суда `tier` (этап 13, P205): без приёмника — тот же суд без обёрток; с приёмником —
 * функции входа стали таблицами «вопрос → ответ», и повтор по таблицам через настоящий
 * `decideTier` даёт то же решение. Вопрос вне таблицы — исключение: повтор краснеет, а не угадывает.
 */

const TASK = '01920000-0000-7000-8000-0000000000a1';
const UNIT = '01920000-0000-7000-8000-0000000000b1';
const STEP = '01920000-0000-7000-8000-0000000000c1';

const ANY: AllowedRoute = {
  adapter: 'claude',
  route: { kind: 'cli-login', id: 'cli-login-claude' },
  modelPattern: '*',
};
const KEY: AllowedRoute = {
  adapter: 'claude',
  route: { kind: 'api-key', id: 'anthropic-key' },
  modelPattern: 'claude-*',
};

const LADDER: TierLadder = {
  models: ['haiku', 'sonnet', 'opus', 'fable'],
  efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  autoCeiling: 'opus',
};

const ROUTES: Record<string, Route> = {
  'cli-login-claude': { id: 'cli-login-claude', kind: 'cli-login' } as unknown as Route,
  'anthropic-key': { id: 'anthropic-key', kind: 'api-key' } as unknown as Route,
};

const RAISE: LearnedRaise = {
  rungs: 1,
  evidence: ['s1', 's2'],
  rate: 0.9,
  samples: 8,
  basis: 'key',
};

/** Вход, на котором суд спрашивает все три функции: выученное, реестр и модели маршрута. */
function fullInput(asked: LearnedRaiseQuery[] = []): TierInput {
  return {
    taskId: TASK,
    unitId: UNIT,
    stepId: STEP,
    stepModel: { tier: 'ceiling' },
    allowed: [ANY, KEY],
    ceiling: 'opus',
    overrides: [],
    stepKind: 'work',
    ladders: { claude: LADDER },
    role: 'mechanical',
    roleRow: { row: { tier: 'lower-if-mechanical', effort: 'high' }, source: 'profile' },
    project: 'r1',
    learnedRaise: (q) => {
      asked.push(q);
      return RAISE;
    },
    registry: {
      ofKind: (kind) => Object.values(ROUTES).filter((r) => r.kind === kind),
      require: (id) => {
        const route = ROUTES[id];
        if (!route) throw new Error(`no route ${id}`);
        return route;
      },
    },
    servedModels: (id) => (id === 'cli-login-claude' ? ['haiku', 'sonnet', 'opus'] : null),
  };
}

function captureOf(input: TierInput): { record: TierCaptureRecord; decision: unknown } {
  const records: TierCaptureRecord[] = [];
  const decision = decideTier(input, 'step', (r) => records.push(r));
  expect(records).toHaveLength(1);
  return { record: records[0] as TierCaptureRecord, decision };
}

/** Строка корпуса проходит через JSON: повтор читает её с диска, а не из памяти процесса. */
const viaDisk = (record: TierCaptureRecord): TierCaptureRecord =>
  JSON.parse(JSON.stringify(record)) as TierCaptureRecord;

describe('stage 13 tier capture (P205)', () => {
  it('no capture: the decision equals plain decideTier and every function is the caller’s own', () => {
    const asked: LearnedRaiseQuery[] = [];
    const input = fullInput(asked);
    const got = decideTier(input, 'step');
    expect(got).toEqual(decideTier(fullInput()));
    // Без приёмника суд зовёт функцию вызывающего напрямую — ни одной обёртки.
    expect(asked).toHaveLength(1);
  });

  it('capture: the record holds plain fields, the asked tables and the decision; the decision is unchanged', () => {
    const { record, decision } = captureOf(fullInput());
    expect(decision).toEqual(decideTier(fullInput()));
    expect(record).toMatchObject({ v: 1, site: 'step', decision });
    expect(record.input).not.toHaveProperty('learnedRaise');
    expect(record.input.learned).toEqual([
      { query: expect.objectContaining({ class: null }), result: RAISE },
    ]);
    expect(record.input.registry?.ofKind.length).toBeGreaterThan(0);
    // Модели маршрута суд спрашивает только у начатой задачи под окном — здесь вопроса не было.
    expect(record.input.served).toEqual([]);
    expect(record.input.taskId).toBe(TASK);
  });

  it('started task under a window: the served-models answer is captured and the replay offers the same click', () => {
    const sonnetLogin: AllowedRoute = {
      adapter: 'claude',
      route: { kind: 'cli-login', id: 'cli-login-claude' },
      modelPattern: 'claude-sonnet*',
    };
    const opusLocal: AllowedRoute = {
      adapter: 'claude',
      route: { kind: 'local', id: 'opus-box' },
      modelPattern: 'claude-opus-5-5',
    };
    const input: TierInput = {
      taskId: TASK,
      unitId: UNIT,
      stepId: STEP,
      stepModel: { tier: 'ceiling' },
      allowed: [sonnetLogin, opusLocal],
      ceiling: 'claude-sonnet-5-5',
      overrides: [],
      windows: [
        {
          routeId: 'cli-login-claude',
          limitKind: 'window',
          verdict: 'refused',
          defer: [],
          resumeAt: null,
          reasons: [],
        },
      ],
      started: true,
      servedModels: (id) => (id === 'opus-box' ? ['claude-opus-5-5'] : null),
    };
    const { record } = captureOf(input);
    expect(record.decision).toMatchObject({ ok: false, offers: ['model:claude-opus-5-5'] });
    expect(record.input.served).toEqual([{ routeId: 'opus-box', models: ['claude-opus-5-5'] }]);
    const disk = viaDisk(record);
    expect(decideTier(replayTierInput(disk.input))).toEqual(disk.decision);
    disk.input.served = [];
    expect(() => decideTier(replayTierInput(disk.input))).toThrow(
      /served models of .* was not captured/,
    );
  });

  it('replay of a captured input through decideTier gives the identical decision (core-proof replay)', () => {
    const { record } = captureOf(fullInput());
    const disk = viaDisk(record);
    expect(decideTier(replayTierInput(disk.input))).toEqual(disk.decision);
  });

  it('replay goes red when the learned table is dropped: the judge asks a question that was not captured', () => {
    const { record } = captureOf(fullInput());
    const disk = viaDisk(record);
    disk.input.learned = [];
    expect(() => decideTier(replayTierInput(disk.input))).toThrow(
      /learned query .* was not captured/,
    );
  });

  it('replay goes red when a registry answer is missing', () => {
    const { record } = captureOf(fullInput());
    const disk = viaDisk(record);
    if (disk.input.registry) disk.input.registry.ofKind = [];
    expect(() => decideTier(replayTierInput(disk.input))).toThrow(
      /registry kind .* was not captured/,
    );
  });

  it('a throwing sink never changes or breaks the decision', () => {
    const got = decideTier(fullInput(), 'board-route', () => {
      throw new Error('disk full');
    });
    expect(got).toEqual(decideTier(fullInput()));
  });

  it('the record is a copy: reasons the caller appends after the judge do not leak into the corpus', () => {
    const records: TierCaptureRecord[] = [];
    const got = decideTier(fullInput(), 'step', (r) => records.push(r));
    const before = records[0]?.decision.reasons.length;
    got.reasons.push('contour: appended by the caller');
    expect(records[0]?.decision.reasons).toHaveLength(before ?? -1);
  });

  it('a plan-floor input is captured with the floor and the ladder floor, and replays to the identical lifted decision', () => {
    const floorLadder: TierLadder = {
      ...LADDER,
      planFloor: { standard: 'opus', strongest: 'fable', effort: 'xhigh' },
    };
    const input: TierInput = {
      taskId: TASK,
      unitId: null,
      stepId: STEP,
      stepModel: { tier: 'ceiling' },
      allowed: [ANY],
      ceiling: null,
      overrides: [],
      stepKind: 'plan',
      role: 'plan',
      ladders: { claude: floorLadder },
      roleRow: { row: { tier: 'ceiling', effort: 'medium' }, source: 'profile' },
      planFloor: { choice: 'strongest' },
    };
    const { record } = captureOf(input);
    expect(record.decision).toMatchObject({ ok: true, model: 'fable', effort: 'xhigh' });
    const disk = viaDisk(record);
    expect(disk.input.planFloor).toEqual({ choice: 'strongest' });
    expect(decideTier(replayTierInput(disk.input))).toEqual(disk.decision);
    // Контроль: без пола в записи повтор даёт другое решение — пол записан, а не угадан.
    const { planFloor: _gone, ...bare } = disk.input;
    expect(decideTier(replayTierInput(bare))).not.toEqual(disk.decision);
  });

  it('an input without functions captures no tables and replays as is', () => {
    const plain: TierInput = {
      taskId: TASK,
      unitId: null,
      stepId: null,
      stepModel: { tier: 'ceiling' },
      allowed: [KEY],
      ceiling: null,
      overrides: [],
    };
    const { record } = captureOf(plain);
    expect(record.input).toEqual(plain);
    expect(decideTier(replayTierInput(viaDisk(record).input))).toEqual(record.decision);
  });
});
