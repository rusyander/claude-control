import { describe, expect, it } from 'vitest';
import type { CheckEntry } from '@agentdeck/contracts/core/records';
import { commandOfRegistry, fixBriefText } from '../../bootstrap/conductor-wiring/fix-brief.ts';
import { ROUND_CAP_ANSWERS, type GateUnmet } from '../next/next.types.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { attempts, openAsk, stand, type Stand } from './__fixtures__/run-harness.ts';
import { withOwnWrite } from './hooks.ts';
import type { ConductorHooks, HookVerdict, PublishOutcome, StepCtx, UnitCtx } from './run.types.ts';

/**
 * Красная финальная проверка на настоящем исполнителе (журнал на диске, `decideNext`, точка 6 и
 * команда ответа — настоящие; подделаны сессия модели и крючки зон). Настоящий прогон этапа 13
 * ts-s-01d: ревью чистое → правка пропущена → состав отказал `red-unchanged` → ядро гнало ту же
 * проверку по кругу (шаг без модели код не меняет) → предел кругов → единица закрыта, задача
 * провалена. Теперь отказ, который лечит код, ведёт в правку, затем проверка идёт снова.
 */

const FEATURE = { id: 'feature', version: 1 };
/** Сценарий без шага правки: разбор → финальная проверка → публикация → ответы. */
const NO_FIX = { id: 'answer-reviewers', version: 1 };

const LINT: GateUnmet = {
  code: 'red-unchanged',
  subject: 'js:lint:. (defect: красный в изменённом замыкании на финальном дереве)',
};
const ENV: GateUnmet = { code: 'service-env', subject: 'js:test:. (env: нет вердикта: env)' };

const refused = (...unmet: GateUnmet[]): HookVerdict => ({
  ok: false,
  stop: 'step',
  code: 'compose-refused',
  reason: `${unmet.map((u) => `${u.code} ${u.subject}`).join('; ')} — шаг исправления`,
  unmet,
});

/** Крючок состава: вердикты по порядку вызовов, после списка — зелёный. */
function gate(verdicts: HookVerdict[]): ConductorHooks & { calls: number } {
  const hook = {
    calls: 0,
    async onFinalGate() {
      const verdict = verdicts[hook.calls] ?? { ok: true as const };
      hook.calls += 1;
      return { verdict, compositionId: verdict.ok ? 'c1' : null };
    },
  };
  return hook;
}

const of = (s: Stand, prefix: string) => attempts(s.task).filter((a) => a.startsWith(prefix));
const stepOf = (s: Stand, defId: string, round: number) =>
  Object.entries(s.task.state.steps).find(
    ([, r]) => r.stepDefId === defId && r.round === round && r.state !== 'skipped',
  )!;

describe('a red final gate that code can remedy goes to the fix step (stage 13 ts-s-01d)', () => {
  it('review clean, fix skipped, final gate red on a defect: the gate ends gate-red, the fix runs, the gate runs again green and the unit publishes', async () => {
    const hook = gate([refused(LINT)]);
    // Бриф правки по настоящей свёртке прогона в миг начала шага (как его строит `lead.ts`):
    // правка после отказа знает, что отказало; сданная правка повод закрыла — дальше он не едет.
    // Запись реестра: поиск команды читает только id, argv и каталог.
    const lint = {
      id: 'js:lint',
      class: 'static',
      argv: ['pnpm', 'lint', '{units}'],
      cwd: '',
    } as CheckEntry;
    const commandOf = commandOfRegistry([lint]);
    const held: { task?: LiveTask } = {};
    const briefs: (string | null)[] = [];
    const seen: ConductorHooks = {
      async preStep(c) {
        if (c.def.kind === 'fix' && held.task)
          briefs.push(fixBriefText(held.task.state, c.unitId, c.stepId, commandOf));
        return { verdict: { ok: true }, sections: [] };
      },
    };
    const s = await stand(FEATURE, {}, [hook, seen]);
    held.task = s.task;
    await s.run.idle();
    expect(of(s, 'final-gate:')).toEqual(['final-gate:0:failed:core', 'final-gate:1:done:core']);
    expect(of(s, 'fix:')).toEqual([
      'fix:0:skipped:core',
      'fix:1:done:claimed',
      'fix:1:skipped:core',
    ]);
    expect(of(s, 'publish:')).toEqual(['publish:0:done:core']);
    expect(s.task.state.ended).toBe('done');
    const [gateId, gate0] = stepOf(s, 'final-gate', 0);
    expect(gate0.reason).toBe(
      'gate-red: compose-refused: red-unchanged js:lint:. (defect: красный в изменённом замыкании на финальном дереве)',
    );
    // Пропущенная правка брифа не строит: один бриф — правки после отказа.
    expect(briefs).toHaveLength(1);
    expect(briefs[0]).toContain(
      `The final check refused (step ${gateId}): fix every unmet condition, then it runs again:`,
    );
    expect(briefs[0]).toContain(
      '- red-unchanged js:lint:. (defect: красный в изменённом замыкании на финальном дереве) — reproduce: check {"checkId":"js:lint"}; command: pnpm lint',
    );
    await s.stop();
  });

  it('red again after every fix: the gate round climbs to the cap, point 6 asks once, «stop» closes the unit and fails the task', async () => {
    const hook = gate(Array.from({ length: 10 }, () => refused(LINT)));
    const s = await stand(FEATURE, {}, [hook]);
    await s.run.idle();
    const askId = openAsk(s.task, 'round-cap:');
    expect(askId).toBeDefined();
    expect(s.task.state.asks[askId!]?.dedupe).toMatch(/:final-gate:3$/);
    // Предел 2: круги проверки 0..2, правка после каждого красного, кроме того, чей круг за пределом.
    expect(of(s, 'final-gate:')).toEqual([
      'final-gate:0:failed:core',
      'final-gate:1:failed:core',
      'final-gate:2:failed:core',
    ]);
    expect(of(s, 'fix:').filter((a) => a.endsWith(':done:claimed'))).toEqual([
      'fix:1:done:claimed',
      'fix:2:done:claimed',
    ]);
    expect(hook.calls).toBe(3);
    await s.answer(askId!, ROUND_CAP_ANSWERS.stop);
    await s.run.idle();
    expect(hook.calls).toBe(3);
    expect(s.task.state.ended).toBe('failed');
    expect(Object.values(s.task.state.units).map((u) => u.state)).toEqual(['closed']);
    await s.stop();
  });

  it('«one more round» at the cap: the fix runs, then the gate gets its extra round', async () => {
    const hook = gate([refused(LINT), refused(LINT), refused(LINT)]);
    const s = await stand(FEATURE, {}, [hook]);
    await s.run.idle();
    const askId = openAsk(s.task, 'round-cap:')!;
    expect(s.task.state.asks[askId]?.dedupe).toMatch(/:final-gate:3$/);
    await s.answer(askId, ROUND_CAP_ANSWERS.more);
    await s.run.idle();
    // Правка устаревает ревью (шаг сценария после правки), а круги ревью шли вместе с кругами
    // проверки: круг 3 ревью — свой предел и свой вопрос (сегодняшнее поведение сценария).
    expect(attempts(s.task).at(-1)).toBe('fix:3:done:claimed');
    const reviewAsk = openAsk(s.task, 'round-cap:')!;
    expect(s.task.state.asks[reviewAsk]?.dedupe).toMatch(/:review:3$/);
    await s.answer(reviewAsk, ROUND_CAP_ANSWERS.more);
    await s.run.idle();
    expect(of(s, 'final-gate:')).toEqual([
      'final-gate:0:failed:core',
      'final-gate:1:failed:core',
      'final-gate:2:failed:core',
      'final-gate:3:done:core',
    ]);
    expect(of(s, 'fix:').filter((a) => a.endsWith(':done:claimed'))).toHaveLength(3);
    expect(s.task.state.ended).toBe('done');
    await s.stop();
  });

  it('environment-only red: unchanged — the gate re-enters itself, no fix, the cap asks', async () => {
    const hook = gate(Array.from({ length: 10 }, () => refused(ENV)));
    const s = await stand(FEATURE, {}, [hook]);
    await s.run.idle();
    expect(openAsk(s.task, 'round-cap:')).toBeDefined();
    expect(of(s, 'fix:')).toEqual(['fix:0:skipped:core']);
    const gates = Object.values(s.task.state.steps).filter((r) => r.stepDefId === 'final-gate');
    expect(gates.map((r) => r.reason ?? '').some((r) => r.startsWith('gate-red'))).toBe(false);
    expect(gates[0]?.reason).toBe('superseded: red, round 1');
    await s.stop();
  });

  it('a scenario without a fix step: unchanged — a defect red re-enters the gate until the cap', async () => {
    const hook = gate(Array.from({ length: 10 }, () => refused(LINT)));
    const s = await stand(NO_FIX, {}, [hook]);
    await s.run.idle();
    expect(openAsk(s.task, 'round-cap:')).toBeDefined();
    const gates = Object.values(s.task.state.steps).filter((r) => r.stepDefId === 'final-gate');
    expect(gates.map((r) => r.reason ?? '').some((r) => r.startsWith('gate-red'))).toBe(false);
    expect(gates[0]?.reason).toBe('superseded: red, round 1');
    await s.stop();
  });
});

/**
 * Скобка своей записи ядра (rr-l-01 #4953, ревью real6 🟡1): исполнитель даёт шагу ядра `ownWrite`;
 * `postStep` шага без модели целиком внутри неё, запись зоны в `onFinalGate`/`onPublish` — внутри
 * своей. Долгий сбор проверок и ожидание форжа вне скобки: правка человека там остаётся правкой.
 */
describe('core step hook order', () => {
  /**
   * Шпион: порядок вызовов по шагам ядра (`вид шага:крючок`); зона-писатель пишет через `ownWrite`
   * в `onFinalGate` и `onPublish`, крючки края скобки отмечены как `before`/`after`.
   */
  function order(publish: PublishOutcome | null = null): ConductorHooks & { calls: string[] } {
    const kind = (c: UnitCtx) => (c as { def?: { kind: string } }).def?.kind ?? '?';
    const spy = {
      calls: [] as string[],
      async postStep(c: StepCtx) {
        spy.calls.push(`${c.def.kind}:postStep`);
        return { verdict: { ok: true as const }, facts: {} };
      },
      async onFinalGate(u: UnitCtx) {
        spy.calls.push('final-gate:onFinalGate');
        await u.ownWrite!(async () => spy.calls.push('final-gate:write'));
        return { verdict: { ok: true as const }, compositionId: null };
      },
      async onPublish(s: StepCtx) {
        await s.ownWrite!(async () => spy.calls.push('publish:write'));
        return publish;
      },
      async beforeCoreWrite(u: UnitCtx) {
        spy.calls.push(`${kind(u)}:before`);
      },
      async afterCoreWrite(u: UnitCtx) {
        spy.calls.push(`${kind(u)}:after`);
      },
    };
    return spy;
  }

  it('final-gate runs postStep inside one own-write bracket, then brackets only the write made through ownWrite in onFinalGate', async () => {
    const spy = order();
    const s = await stand(FEATURE, {}, [spy]);
    await s.run.idle();
    expect(spy.calls.filter((c) => c.startsWith('final-gate:'))).toEqual([
      'final-gate:before',
      'final-gate:postStep',
      'final-gate:after',
      'final-gate:onFinalGate',
      'final-gate:before',
      'final-gate:write',
      'final-gate:after',
    ]);
    await s.stop();
  });

  it('publish hands ownWrite to the publish hook: its write is bracketed, nothing else is', async () => {
    // Сценарный публикатор молчит (`null`): отвечает шпион, как настоящий публикатор.
    const spy = order({ kind: 'published', mrIid: 1 });
    const s = await stand(FEATURE, { publish: { 'publish:0': null } }, [spy]);
    await s.run.idle();
    expect(s.task.state.ended).toBe('done');
    expect(spy.calls.filter((c) => c.startsWith('publish:'))).toEqual([
      'publish:before',
      'publish:write',
      'publish:after',
    ]);
    await s.stop();
  });

  it('a write that throws still closes its bracket', async () => {
    const calls: string[] = [];
    const edge: ConductorHooks = {
      async beforeCoreWrite() {
        calls.push('before');
      },
      async afterCoreWrite() {
        calls.push('after');
      },
    };
    const u = withOwnWrite([edge], { taskId: 't', unitId: 'u', repoKey: 'r', copyDir: null });
    await expect(
      u.ownWrite(async () => {
        throw new Error('update-ref race');
      }),
    ).rejects.toThrow('update-ref race');
    expect(calls).toEqual(['before', 'after']);
  });
});

/**
 * Настоящий прогон этапа 13 be-m-01e: публикация отказала «fix-step» → правка сдана → ревью →
 * правка пропущена «review-clean» → публикация шла снова мимо финальной проверки (пропуск правки
 * заслонял сданную правку от `staleBy`) → отказ `regate: composition-mismatch` → проверка →
 * публикация. Лишняя публикация и сверка состава на каждый такой случай.
 */
describe('a publish refusal remedied by a tree-changing step re-runs the final gate first (stage 13 be-m-01e)', () => {
  it('publish refused fix-step → fix done → review → fix skipped clean → final gate round 1 → publish round 1 published, no regate refusal', async () => {
    const s = await stand(FEATURE, {
      publish: {
        'publish:0': {
          kind: 'refused',
          next: 'fix-step',
          unmet: ['requirements R7 — the requirement has no proven change'],
        },
      },
    });
    await s.run.idle();
    const flow = attempts(s.task).filter((a) => /^(fix|review|final-gate|publish):/.test(a));
    expect(flow).toEqual([
      'review:0:done:claimed',
      'fix:0:skipped:core',
      'final-gate:0:done:core',
      'publish:0:failed:core',
      'fix:1:done:claimed',
      'review:1:done:claimed',
      'fix:1:skipped:core',
      'final-gate:1:done:core',
      'publish:1:done:core',
    ]);
    expect(s.calls.filter((c) => c.startsWith('publish:'))).toEqual([
      'publish:publish:0:none',
      'publish:publish:1:none',
    ]);
    expect(s.task.state.ended).toBe('done');
    await s.stop();
  });
});
