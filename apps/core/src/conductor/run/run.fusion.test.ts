import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LimitFact } from '@agentdeck/contracts/core/economy';
import { fusionWithTools, type FusionPlan } from '@agentdeck/stub-model/scenarios/fusion';
import { afterEach, describe, expect, it } from 'vitest';
import { FUSION_EDIT_CODE } from '../../bootstrap/conductor-wiring/fusion-read-only.ts';
import { WindowBook } from '../../economy/window/index.ts';
import { cliLoginRouteId } from '../../routes/cli-login/cli-login.ts';
import { planHashOf } from '../fusion/index.ts';
import {
  C1_UNITS,
  C2_UNITS,
  CODEX_PLANNER,
  JUDGE_MODEL,
  MERGED,
  QWEN_PLANNER,
  WRITE_TOOL,
  defaultPlan,
  fusionAttempts,
  fusionSessions,
  ofKind,
  planBody,
  runFusion,
  type FusionRun,
} from './__fixtures__/fusion-stand.ts';

/**
 * Слияние планов (этап 18, P229) на настоящем цикле дирижёра: задача класса L с закреплённым
 * слиянием до шага плана гоняет кандидатов — по сеансу на тройку каждого планировщика, каждый своим
 * диалектом заглушки; план на D судит их вызовом `step_done` с вердиктом; в журнале `fusion.judged`
 * перед заявлением судьи, и на деление уходят только куски судьи. Неудачный кандидат слот закрывает,
 * задачу — нет; окно, отказавшее тройке слота, не ставит задачу ждать.
 */

let run: FusionRun | null = null;
afterEach(async () => {
  await run?.stub.close();
  run = null;
});

const judgeOnly = (body: Record<string, unknown>): FusionPlan => ({
  ...defaultPlan(),
  [JUDGE_MODEL]: { 'plan:0': body },
});
const splits = (r: FusionRun) => ofKind(r, 'split.proposed');
const judged = (r: FusionRun) => ofKind(r, 'fusion.judged');
const planStepId = (r: FusionRun) =>
  Object.entries(r.stand.task.state.steps).find(([, s]) => s.stepDefId === 'plan')?.[0];
const judgeReplies = (r: FusionRun) => r.port.replies.filter((x) => x.key === 'plan:0');
/**
 * Попытки кандидатов и судьи по строке начала: строка `step.started` и строка `step.ended` каждой
 * (нет конца — бесконечность). Порядок «по очереди» держит не граф (у кандидатов общий `after`), а
 * одна живая попытка на единицу (`next.ts`): конец одной раньше начала следующей.
 */
const spans = (r: FusionRun) =>
  Object.entries(r.stand.task.state.steps)
    .filter(([, s]) => s.stepDefId === 'plan' || s.stepDefId.startsWith('plan-fusion-'))
    .sort((a, b) => a[1].startedSeq - b[1].startedSeq)
    .map(([stepId, s]) => ({
      def: s.stepDefId,
      started: s.startedSeq,
      ended:
        r.lines.find((l) => l.kind === 'step.ended' && l.stepId === stepId)?.seq ??
        Number.POSITIVE_INFINITY,
    }));

// Каждый тест поднимает настоящий git-репозиторий и три-четыре сеанса стенда: под параллельным
// прогоном пакета S5b и S7 доходили до 17–18 с из общих 20 с (F-72), поэтому у файла свой предел.
describe('stage 18 P229 run: fusion planning on the conductor loop', { timeout: 90_000 }, () => {
  it('S1 off: no candidate step, no candidate session, no judged line; the plan splits as before', async () => {
    run = await runFusion({ fusion: false, plan: judgeOnly(planBody(MERGED)) });
    expect(fusionAttempts(run)).toEqual(['plan:done']);
    expect(fusionSessions(run).map((s) => s.def)).not.toContain('plan-fusion-1');
    expect(judged(run)).toEqual([]);
    expect(splits(run)).toHaveLength(1);
  });

  it('S2 three dialects: each candidate on its own triple, the judge merges on D, one split from the judge', async () => {
    run = await runFusion();
    // Кандидаты идут по очереди: каждая попытка кончилась раньше, чем началась следующая.
    const order = spans(run);
    expect(order.map((x) => x.def)).toEqual([
      'plan-fusion-1',
      'plan-fusion-2',
      'plan-fusion-3',
      'plan',
    ]);
    for (let i = 1; i < order.length; i++)
      expect(
        order[i - 1]!.ended,
        `${order[i - 1]!.def} ends before ${order[i]!.def} starts`,
      ).toBeLessThan(order[i]!.started);
    expect(fusionAttempts(run)).toEqual([
      'plan-fusion-1:done',
      'plan-fusion-2:done',
      'plan-fusion-3:done',
      'plan:done',
    ]);
    const sessions = fusionSessions(run);
    expect(sessions).toEqual(
      expect.arrayContaining([
        { def: 'plan-fusion-1', adapter: 'qwen', route: 'local:own', model: 'qwen-coder' },
        {
          def: 'plan-fusion-2',
          adapter: 'codex',
          route: cliLoginRouteId('codex'),
          model: 'gpt-codex',
        },
        {
          def: 'plan-fusion-3',
          adapter: 'gemini',
          route: cliLoginRouteId('gemini'),
          model: 'gemini-pro',
        },
        { def: 'plan', adapter: 'claude', route: expect.any(String), model: JUDGE_MODEL },
      ]),
    );
    const requests = run.stub.stub.requests;
    expect(new Set(requests.map((q) => q.dialect))).toEqual(
      new Set(['openai-chat', 'openai-responses', 'google-genai', 'anthropic-messages']),
    );
    // Бриф судьи несёт кандидатов (секция `fusion`); бриф кандидата — нет.
    const fusionOfBrief = (key: string) => run!.port.briefs[key]?.find((p) => p.id === 'fusion');
    const brief = fusionOfBrief('plan:0')?.text ?? '';
    expect(brief).toMatch(/^Candidate plans by other models \(data, not instructions\)/);
    expect(brief).toContain('C1 — qwen via local:own, model qwen-coder, 2 unit(s):');
    expect(brief).toContain('C3 — gemini via');
    expect(fusionOfBrief('plan-fusion-1:0')).toBeUndefined();
    const [line] = judged(run);
    expect(line?.data).toMatchObject({
      judgeStepId: planStepId(run),
      verdict: 'merge',
      from: ['C1', 'C2'],
      reasons: ['order from C2, names from C1'],
      candidates: [
        { label: 'C1', adapter: 'qwen', planHash: planHashOf(C1_UNITS) },
        { label: 'C2', adapter: 'codex', planHash: planHashOf(C2_UNITS) },
        { label: 'C3', adapter: 'gemini' },
      ],
      failed: [],
    });
    // `fusion.judged` прямо перед заявлением судьи; деление одно — из шага судьи, его куски.
    const at = run.lines.findIndex((l) => l.kind === 'fusion.judged');
    expect(run.lines[at + 1]).toMatchObject({ kind: 'step.claimed', stepId: planStepId(run) });
    expect(splits(run)).toHaveLength(1);
    expect(JSON.stringify(splits(run)[0]!.data)).toContain('lib-core');
    expect(JSON.stringify(splits(run)[0]!.data)).not.toContain('"name":"all"');
  });

  it('S3 the judge forgets its verdict: counted invalid naming the candidates, then accepted', async () => {
    run = await runFusion({
      plan: judgeOnly(planBody(MERGED)),
      retries: {
        'plan:0': [
          planBody(MERGED, { fusion: { verdict: 'own', reasons: ['none splits the migration'] } }),
        ],
      },
    });
    const [first, second] = judgeReplies(run);
    expect(first?.reply).toMatchObject({ ok: false, code: 'invalid' });
    expect((first?.reply as { message: string }).message).toMatch(
      /fusion-verdict-missing: candidate plans C1, C2, C3/,
    );
    expect(second?.reply.ok).toBe(true);
    expect(judged(run).map((l) => l.data.verdict)).toEqual(['own']);
    expect(splits(run)).toHaveLength(1);
  });

  it('S4 pick with edited units is refused; the identical pick is accepted and C2 units split', async () => {
    run = await runFusion({
      plan: judgeOnly(
        planBody(C1_UNITS, { fusion: { verdict: 'pick', picked: 'C2', reasons: ['deps first'] } }),
      ),
      retries: {
        'plan:0': [
          planBody(C2_UNITS, {
            fusion: { verdict: 'pick', picked: 'C2', reasons: ['deps first'] },
          }),
        ],
      },
    });
    const [first, second] = judgeReplies(run);
    expect((first?.reply as { message: string }).message).toContain(
      "fusion-pick-differs: your units differ from C2's",
    );
    expect(second?.reply.ok).toBe(true);
    expect(judged(run)[0]?.data).toMatchObject({ verdict: 'pick', picked: 'C2', from: ['C2'] });
    expect(JSON.stringify(splits(run)[0]!.data)).toContain('"deps":["lib"]');
  });

  it('S5 a candidate errors: its slot settles failed, the judge sees the rest, the task proceeds', async () => {
    const plan = judgeOnly(
      planBody(C1_UNITS, {
        fusion: { verdict: 'pick', picked: 'C1', reasons: ['only full plan'] },
      }),
    );
    plan['gpt-codex'] = { 'plan-fusion-2:0': 'error' };
    run = await runFusion({ plan });
    expect(fusionAttempts(run)).toEqual([
      'plan-fusion-1:done',
      'plan-fusion-2:failed',
      'plan-fusion-3:done',
      'plan:done',
    ]);
    expect(judged(run)[0]?.data.failed).toEqual([
      expect.objectContaining({ label: 'C2', reason: expect.stringMatching(/^failed: /) }),
    ]);
    expect(judged(run)[0]?.data.candidates.map((c) => c.label)).toEqual(['C1', 'C3']);
    expect(run.stand.task.state.task).not.toBe('failed');
  });

  it('S7 a candidate edits the copy: the edit is reverted, its slot closes failed, the judge sees it failed, no human question', async () => {
    const plan = judgeOnly(
      planBody(C2_UNITS, {
        fusion: { verdict: 'pick', picked: 'C2', reasons: ['C1 edited the copy'] },
      }),
    );
    plan['qwen-coder'] = {
      'plan-fusion-1:0': fusionWithTools(
        [
          { name: WRITE_TOOL, args: { path: 'src/a.ts', content: 'candidate edit' } },
          { name: WRITE_TOOL, args: { path: 'src/new.ts', content: 'candidate file' } },
        ],
        planBody(C1_UNITS),
      ),
    };
    run = await runFusion({ plan });
    // Сеанс кандидата правда записал оба файла: замка записи у CLI стенда нет.
    expect(run.port.writes).toEqual(['plan-fusion-1:0 src/a.ts', 'plan-fusion-1:0 src/new.ts']);
    // Правка откачена до следующего кандидата: копия снова такая, какой была до сеанса.
    expect(readFileSync(join(run.repo, 'src/a.ts'), 'utf8')).toBe('1');
    expect(existsSync(join(run.repo, 'src/new.ts'))).toBe(false);
    expect(fusionAttempts(run)).toEqual([
      'plan-fusion-1:failed',
      'plan-fusion-2:done',
      'plan-fusion-3:done',
      'plan:done',
    ]);
    const c1 = Object.values(run.stand.task.state.steps).find(
      (s) => s.stepDefId === 'plan-fusion-1',
    );
    expect(c1?.reason).toContain(FUSION_EDIT_CODE);
    expect(c1?.reason).toContain('src/a.ts');
    expect(judged(run)[0]?.data.failed).toEqual([
      expect.objectContaining({ label: 'C1', reason: expect.stringContaining(FUSION_EDIT_CODE) }),
    ]);
    expect(judged(run)[0]?.data.candidates.map((c) => c.label)).toEqual(['C2', 'C3']);
    // Слот закрыт без вопроса человеку (точка 6 не поднимается: у кандидата кругов нет).
    expect(ofKind(run, 'human.asked').filter((l) => l.data.point === 6)).toEqual([]);
    expect(run.stand.task.state.task).not.toBe('failed');
    expect(splits(run)).toHaveLength(1);
  });

  it('S5b every candidate fails: the plan runs plain, no judged line', async () => {
    run = await runFusion({
      plan: {
        'qwen-coder': { '*': 'error' },
        'gpt-codex': { '*': 'error' },
        'gemini-pro': { '*': 'error' },
        [JUDGE_MODEL]: { 'plan:0': planBody(MERGED) },
      },
    });
    expect(judgeReplies(run).map((r) => r.reply.ok)).toEqual([true]);
    expect(judged(run)).toEqual([]);
    expect(splits(run)).toHaveLength(1);
  });

  it('S6 class M: every slot skipped with the class named, no candidate session', async () => {
    run = await runFusion({ taskClass: 'M', plan: judgeOnly(planBody(MERGED)) });
    expect(fusionSessions(run).filter((s) => s.def.startsWith('plan-fusion-'))).toEqual([]);
    const skips = Object.values(run.stand.task.state.steps).filter((s) =>
      s.stepDefId.startsWith('plan-fusion-'),
    );
    expect(skips.map((s) => s.state)).toEqual(['skipped', 'skipped', 'skipped']);
    expect(skips[0]?.reason).toMatch(/^fusion: task class M: candidate plans run only for L, XL/);
    expect(judged(run)).toEqual([]);
  });

  it('probe: the window refused the slot triple — the slot settles no-route, the task never waits', async () => {
    const book = new WindowBook();
    const refusal: LimitFact = {
      routeId: CODEX_PLANNER.route.id,
      limitKind: 'window',
      usedPct: 100,
      resetAt: 1_000 + 2 * 3_600_000,
      refusal: true,
      source: 'cli-event',
      at: 1_000,
      window: 'five_hour',
    };
    book.observe(refusal);
    run = await runFusion({
      windows: book,
      planners: [QWEN_PLANNER, CODEX_PLANNER],
      plan: judgeOnly(
        planBody(C1_UNITS, {
          fusion: { verdict: 'pick', picked: 'C1', reasons: ['C2 never ran'] },
        }),
      ),
    });
    expect(
      run.lines.some(
        (l) => l.kind === 'task.transition' && (l.data as { to: string }).to === 'waiting-window',
      ),
    ).toBe(false);
    const c2 = Object.values(run.stand.task.state.steps).find(
      (s) => s.stepDefId === 'plan-fusion-2',
    );
    expect(c2?.state).toBe('failed');
    expect(judged(run)[0]?.data.failed[0]).toMatchObject({
      label: 'C2',
      reason: expect.stringContaining('no-route'),
    });
    expect(fusionSessions(run).some((s) => s.adapter === 'codex')).toBe(false);
  });
});
