import { describe, expect, it } from 'vitest';
import { FUSION_OFF, fusionCallSchema, fusionSchema } from '@agentdeck/contracts/core/fusion';
import { JOURNAL_KINDS, dataSchemaFor } from '@agentdeck/contracts/core/journal';
import { delegationAllowSchema, leadSettingsPatchSchema } from '@agentdeck/contracts/core/lead';

type Parser = { safeParse(v: unknown): { success: boolean } };
const createdShape = (): { lead: Parser; allowedRoutes: Parser } =>
  (
    dataSchemaFor(1, 'task.created') as unknown as {
      shape: { lead: Parser; allowedRoutes: Parser };
    }
  ).shape;

/**
 * Схемы слияния планов (этап 18, P229): настройка выключена по умолчанию и держит не больше трёх
 * планировщиков без повторов; вердикт судьи — закрытый список с причинами; строка `fusion.judged`
 * строгая.
 */

const STEP = '01920000-0000-7000-8000-00000000c001';
const HASH = 'a'.repeat(64);

describe('stage 18 P229: fusion setting', () => {
  it('P229 absent fields default to off with no planners', () => {
    expect(fusionSchema.parse({})).toEqual(FUSION_OFF);
    expect(FUSION_OFF).toEqual({ enabled: false, planners: [] });
  });

  it('P229 at most three planners, no repeats, unknown fields refused', () => {
    const p = (adapter: string) => ({ adapter });
    expect(
      fusionSchema.safeParse({ enabled: true, planners: [p('qwen'), p('codex'), p('gemini')] })
        .success,
    ).toBe(true);
    expect(
      fusionSchema.safeParse({
        enabled: true,
        planners: [p('qwen'), p('codex'), p('gemini'), p('kimi')],
      }).success,
    ).toBe(false);
    expect(
      fusionSchema.safeParse({ enabled: true, planners: [p('qwen'), p('qwen')] }).success,
    ).toBe(false);
    expect(
      fusionSchema.safeParse({
        enabled: true,
        planners: [{ adapter: 'qwen' }, { adapter: 'qwen', model: 'm' }],
      }).success,
    ).toBe(true);
    expect(fusionSchema.safeParse({ enabled: true, candidates: 3 }).success).toBe(false);
  });
});

describe('stage 18 P229b: judge verdict field', () => {
  it('P229b verdict is pick, merge or own with 1..8 reasons', () => {
    expect(
      fusionCallSchema.safeParse({ verdict: 'merge', from: ['C1', 'C2'], reasons: ['x'] }).success,
    ).toBe(true);
    expect(fusionCallSchema.safeParse({ verdict: 'mix', reasons: ['x'] }).success).toBe(false);
    expect(fusionCallSchema.safeParse({ verdict: 'own', reasons: [] }).success).toBe(false);
    expect(
      fusionCallSchema.safeParse({ verdict: 'own', reasons: Array.from({ length: 9 }, () => 'r') })
        .success,
    ).toBe(false);
    expect(
      fusionCallSchema.safeParse({ verdict: 'pick', picked: 'C4', reasons: ['x'] }).success,
    ).toBe(false);
  });
});

describe('stage 18 P229: settings and grants', () => {
  it('P229 lead settings carry fusion apart from delegation; a delegation grant never carries plan', () => {
    expect(
      leadSettingsPatchSchema.safeParse({
        fusion: { enabled: true, planners: [{ adapter: 'qwen' }] },
      }).success,
    ).toBe(true);
    expect(delegationAllowSchema.safeParse({ adapter: 'qwen', roles: ['plan'] }).success).toBe(
      false,
    );
    expect(
      delegationAllowSchema.safeParse({ adapter: 'qwen', roles: ['mechanical'] }).success,
    ).toBe(true);
  });

  it('P229 a task triple may carry the plan role (the launch set writes it for a planner)', () => {
    const triple = {
      adapter: 'qwen',
      route: { kind: 'local', id: 'local:own' },
      modelPattern: '*',
    };
    const routes = createdShape().allowedRoutes;
    expect(routes.safeParse([{ ...triple, roles: ['plan'] }]).success).toBe(true);
    expect(routes.safeParse([{ ...triple, roles: ['plan', 'mechanical'] }]).success).toBe(true);
    expect(routes.safeParse([{ ...triple, roles: ['lead'] }]).success).toBe(false);
  });

  it('P229 task.created pins fusion as true only', () => {
    const lead = (fusion: unknown) => ({ profile: 'balanced', fusion });
    const shape = createdShape();
    expect(shape.lead.safeParse(lead(true)).success).toBe(true);
    expect(shape.lead.safeParse(lead(false)).success).toBe(false);
    expect(shape.lead.safeParse({ profile: 'balanced' }).success).toBe(true);
  });
});

describe('stage 18 P229b: fusion.judged journal line', () => {
  const judged = dataSchemaFor(1, 'fusion.judged')!;
  it('P229b the kind is registered in the journal table', () => {
    expect(JOURNAL_KINDS).toContain('fusion.judged');
    expect(judged).toBeDefined();
  });
  const line = {
    judgeStepId: STEP,
    verdict: 'merge',
    picked: null,
    from: ['C1', 'C2'],
    reasons: ['C1 cuts the api cleanly; C2 has the better migration order'],
    // Строка не противоречит себе: каждый `from` назван среди кандидатов (иначе вердикт ссылался бы на
    // план, которого строка не знает).
    candidates: [
      {
        label: 'C1',
        stepId: STEP,
        adapter: 'qwen',
        route: { kind: 'local', id: 'local:own' },
        model: 'qwen-coder',
        planHash: HASH,
        units: 2,
      },
      {
        label: 'C2',
        stepId: STEP,
        adapter: 'codex',
        route: { kind: 'cli-login', id: 'codex-login' },
        model: 'gpt-codex',
        planHash: HASH,
        units: 3,
      },
    ],
    failed: [{ label: 'C3', stepId: null, reason: 'skipped: contour' }],
  };

  it('P229b a full line parses; an extra field or a bad hash is refused', () => {
    expect(judged.safeParse(line).success).toBe(true);
    expect(judged.safeParse({ ...line, extra: 1 }).success).toBe(false);
    expect(
      judged.safeParse({ ...line, candidates: [{ ...line.candidates[0], planHash: 'sha256:x' }] })
        .success,
    ).toBe(false);
  });

  it('P229b a verdict contradicting its own line is refused: a taken label that is no candidate, pick without picked, own with from', () => {
    expect(judged.safeParse({ ...line, from: ['C1', 'C9'] }).success).toBe(false);
    expect(judged.safeParse({ ...line, verdict: 'pick', picked: null, from: [] }).success).toBe(
      false,
    );
    expect(judged.safeParse({ ...line, verdict: 'pick', picked: 'C2', from: ['C2'] }).success).toBe(
      true,
    );
    expect(judged.safeParse({ ...line, verdict: 'own', from: ['C1'] }).success).toBe(false);
  });

  it('P229b a judged line names at least one candidate', () => {
    expect(judged.safeParse({ ...line, candidates: [] }).success).toBe(false);
  });
});
