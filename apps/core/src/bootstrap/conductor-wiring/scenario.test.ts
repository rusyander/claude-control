import { describe, expect, it } from 'vitest';
import type { StepDef } from '@agentdeck/contracts/core/scenario';
import type { UserLayerInventory } from '@agentdeck/contracts/core/user-layer';
import type { StepCtx } from '../../conductor/run/run.types.ts';
import { presetStep } from '../../conductor/scenario/index.ts';
import { buildBrief } from '../../context/brief/index.ts';
import { deltaOf, sentAfter } from '../../context/sent/sent.ts';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { RED_DETAIL_CHARS } from '../../conductor/run/red-reason.ts';
import {
  PLAN_CONTRACT,
  scenarioHooks,
  scenarioSections,
  type ScenarioWiringDeps,
} from './scenario.ts';

/**
 * Уровень 5 = только порядок шагов навыка (G4): опись слоя даёт `flow` навыков шага, бриф шага
 * раскладывает их подшагами; место подшага из «Пути» привязывается к шагу навыка по заголовку,
 * затем по номеру. Нет порта или описи — остаётся текст «Пути»; опись не прочлась — причина названа.
 */

const FLOW = {
  steps: [
    { id: 'read', title: 'Read the ticket' },
    { id: 'plan', title: 'Write the plan' },
    { id: 'code', title: 'Write the code' },
  ],
};

function inventory(flow: typeof FLOW | null): UserLayerInventory {
  return {
    cli: 'claude',
    hash: 'h',
    sources: [],
    hooks: [],
    skills: [{ name: 'ticket-flow', path: '/l/skills/ticket-flow/SKILL.md', flow, extraKeys: [] }],
    agents: [],
    unread: [],
  };
}

const STATE = { created: { title: 'Задача' }, scenario: null } as unknown as TaskFoldState;

function ctx(def: StepDef): StepCtx {
  return {
    taskId: 't1',
    unitId: 'u1',
    repoKey: 'r1',
    copyDir: null,
    stepId: 's1',
    def,
    round: 0,
    sessionId: null,
  };
}

function hooks(port?: ScenarioWiringDeps['userLayerInventory']) {
  // `live` — задачи нет в живых: ни запроса человека, ни журнала прежних кругов.
  const deps = {
    registry: { view: () => STATE, live: () => undefined },
    userLayerInventory: port,
  };
  return scenarioHooks(deps as unknown as ScenarioWiringDeps);
}

async function knowledge(def: StepDef, port?: ScenarioWiringDeps['userLayerInventory']) {
  const got = await hooks(port).preStep?.(ctx(def));
  return got?.sections.find((s) => s.id === 'knowledge')?.text;
}

const withSkill = presetStep('work', 'work', 'Работа', [], {});
withSkill.knowledge.skills = ['ticket-flow'];
const within = (w: NonNullable<StepDef['within']>): StepDef => ({
  ...presetStep('extra', 'work', 'Доп. шаг', []),
  within: w,
});

/**
 * Этап 13, дефект c (прогон dry-debug/go-s-01): ревьюер второго круга идёт в продолженной сессии,
 * id шага жил только в системной части первой — дельта его не несла, `step_done` с единственным
 * известным модели id отказывался `foreign-step`, круг кончался провалом. Сборка дельты настоящая.
 */
describe('a continued session learns the id of its new step from the delta', () => {
  it('the step section names the step instance id, so the delta of round 1 carries the new id', async () => {
    const review = presetStep('review', 'review', 'Ревью', []);
    const first = await hooks().preStep!({ ...ctx(review), stepId: 'step-round-0' });
    const brief = buildBrief(first.sections, 'review');
    const sent = sentAfter({}, brief.placed);
    const second = await hooks().preStep!({ ...ctx(review), stepId: 'step-round-1', round: 1 });
    const delta = deltaOf(sent, second.sections, 'review');
    expect(brief.text).toContain('agentdeck-step: step-round-0');
    expect(delta?.sections.map((s) => s.id)).toContain('step');
    expect(delta?.text).toContain('agentdeck-step: step-round-1');
    expect(delta?.text).not.toContain('step-round-0');
  });
});

/**
 * Договор плана (D7): шаг плана и деления получает в части `step` строки договора — исполнитель
 * единицы слабее и без контекста; шаг работы их не получает. Бриф собирается настоящей сборкой
 * (корзина `step` 2000 байт) — договор в неё помещается и с воротами шага.
 */
describe('plan contract in the step section (D7)', () => {
  const stepText = async (def: StepDef) =>
    (await hooks().preStep!(ctx(def))).sections.find((s) => s.id === 'step')?.text ?? '';

  it.each(['plan', 'split'] as const)(
    '%s step: every contract line is in the step section and the brief builds within the bins',
    async (kind) => {
      const def = presetStep(kind, kind, 'План', [], {
        gate: [{ kind: 'requirements-covered' }],
      });
      const text = await stepText(def);
      for (const line of PLAN_CONTRACT) expect(text).toContain(line);
      expect(text).toContain(
        'Plan contract: a weaker model with no other context executes each unit.',
      );
      // be-m-01e (12.11): round 1 of the plan was refused `input-not-dep` — inputs named a recon piece.
      expect(text).toContain('inputs.from is a unit of THIS plan listed in its deps');
      // ts-l-04 (25.11): the plan's interface named positional `from, to` against the request's `{ from?, to? }`.
      expect(text).toContain(
        'spec.interface keeps every literal a requirement names (identifiers, codes, messages, routes, flags, signatures, field sets) exactly as the requirement writes it.',
      );
      const got = await hooks().preStep!(ctx(def));
      expect(() => buildBrief(got.sections, 'plan')).not.toThrow();
    },
  );

  it('a work step carries no contract line', async () => {
    const text = await stepText(presetStep('work', 'work', 'Работа', []));
    expect(text).not.toContain('Plan contract');
    expect(text).not.toContain('Premortem');
  });
});

/**
 * Настоящий прогон P11 15.11 (ts-s-01, своя модель): план отказан, второй круг плана получил
 * причину отказа до `RED_DETAIL_CHARS` знаков поверх договора плана — корзина `step` 2611 > 2000,
 * сборка брифа отказала, задача кончилась провалом вместо нового круга. Сборка брифа настоящая.
 */
describe('the previous red reason fits the step bin', () => {
  const plan = presetStep('plan', 'plan', 'План', [], { gate: [{ kind: 'requirements-covered' }] });
  const longRed =
    'split-refused: ' +
    'untraced-piece: unit u3 traces to no requirement; причина отказа. '.repeat(40);

  it('a plan round after a red with a reason as long as the signal keeps: the brief builds, the head of the reason and the cut size are named', () => {
    const red = longRed.slice(0, RED_DETAIL_CHARS);
    const sections = scenarioSections(STATE, { ...ctx(plan), round: 1 }, undefined, red);
    expect(() => buildBrief(sections, 'plan')).not.toThrow();
    const text = sections.find((s) => s.id === 'step')?.text ?? '';
    expect(text).toContain(
      'The previous round of this step was red: split-refused: untraced-piece',
    );
    expect(text).toMatch(/… \[\d+ more bytes cut; the full reason is the step-red signal/);
    for (const line of PLAN_CONTRACT) expect(text).toContain(line);
  });

  it('a short red reason goes whole, with no cut marker', () => {
    const red = 'check-red: js:test exit 1';
    const sections = scenarioSections(STATE, { ...ctx(plan), round: 1 }, undefined, red);
    const text = sections.find((s) => s.id === 'step')?.text ?? '';
    expect(text).toContain(`The previous round of this step was red: ${red}`);
    expect(text).not.toContain('more bytes cut');
  });
});

describe('level 5 = skill flow only (G4): flow → within sub-steps in the brief', () => {
  it('a step skill with a flow lists its sub-steps in order', async () => {
    expect(await knowledge(withSkill, () => inventory(FLOW))).toBe(
      [
        'skill ticket-flow',
        'skill ticket-flow steps, in order:',
        '  1. Read the ticket (read)',
        '  2. Write the plan (plan)',
        '  3. Write the code (code)',
      ].join('\n'),
    );
  });

  it('a Path within anchors on the flow step title first, then on the index', async () => {
    const port = () => inventory(FLOW);
    const byTitle = await knowledge(
      within({ skillId: 'ticket-flow', index: 0, after: 'Write the plan' }),
      port,
    );
    expect(byTitle?.split('\n').at(-1)).toBe(
      'this sub-step goes right after step 2 "Write the plan" of skill ticket-flow',
    );
    const byIndex = await knowledge(
      within({ skillId: 'ticket-flow', index: 2, after: 'Renamed title' }),
      port,
    );
    expect(byIndex?.split('\n').at(-1)).toBe(
      'this sub-step goes right after step 3 "Write the code" of skill ticket-flow',
    );
    const first = await knowledge(within({ skillId: 'ticket-flow', index: -1, after: '' }), port);
    expect(first?.split('\n').at(-1)).toBe('this sub-step goes before step 1 of skill ticket-flow');
    const lost = await knowledge(within({ skillId: 'ticket-flow', index: 7, after: 'Gone' }), port);
    expect(lost?.split('\n').at(-1)).toBe(
      `this is sub-step 7 of skill ticket-flow, after "Gone" (not found in the skill's steps: place it by the text)`,
    );
  });

  it('no port, no flow in the inventory: the Path-only within stays as the fallback', async () => {
    const def = within({ skillId: 'ticket-flow', index: 1, after: 'Write the plan' });
    const pathOnly = 'this is sub-step 1 of skill ticket-flow, after "Write the plan"';
    expect(await knowledge(def)).toBe(pathOnly);
    expect(await knowledge(def, () => inventory(null))).toBe(pathOnly);
    expect(await knowledge(def, async () => null)).toBe(pathOnly);
  });

  it('an unreadable inventory does not stop the step: the brief names why the flow is unknown', async () => {
    const got = await hooks(() => {
      throw new Error('EACCES skills dir');
    }).preStep?.(ctx(withSkill));
    expect(got?.verdict).toEqual({ ok: true });
    expect(got?.sections.find((s) => s.id === 'knowledge')?.text).toBe(
      'skill ticket-flow\nskill steps unknown: user layer inventory unread (EACCES skills dir)',
    );
  });
});
