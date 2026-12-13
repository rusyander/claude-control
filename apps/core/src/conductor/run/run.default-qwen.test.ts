import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DelegationDecision } from '@agentdeck/contracts/core/capability';
import { qwenRunFacts } from '@agentdeck/providers/qwen';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DELEGATE_MODEL,
  PIECE,
  delegateRows,
  leadOn,
  runDelegation,
  sessionsOf,
  spentByRoute,
  tierRows,
  type DelegationRun,
  type DelegationSetup,
} from './__fixtures__/delegation-stand.ts';

/**
 * Провайдер по умолчанию не Claude (этап 18, §3.9, P230): задача запущена на Qwen Code. Роли
 * ведущего идут на нём (вход Qwen OAuth, модель — своя по умолчанию у CLI), механика уходит на
 * свою модель, поднятую тем же CLI на маршруте `local:own`, а возврат при провале — снова на
 * модель Qwen по умолчанию, единственную «ступень» без лестницы. Верх `top` — класс модели Qwen по
 * умолчанию (`defaultCapability` фактов поставщика), и полы ролей не выше него. Цикл дирижёра,
 * суды `delegate` и `tier`, экономия и крючки проводки — настоящие; подделана только модель:
 * заглушка `@agentdeck/stub-model` в диалекте OpenAI chat. Процесс `qwen` не запускается, вход
 * владельца в Qwen проверяет только живой прогон.
 */

let run: DelegationRun | null = null;
afterEach(async () => {
  await run?.stub.close();
  run = null;
});

const LOCAL_ID = 'local:own';
const Q_ID = 'cli-login:qwen';
/** Модели Qwen по умолчанию имени нет: стенд называет её заглушке так (`modelAsked` пуст). */
const Q_DEFAULT = 'cli-default';
const usage = {
  [DELEGATE_MODEL]: { input: 400, output: 100 },
  [Q_DEFAULT]: { input: 2000, output: 500 },
};

/** Задача на Qwen: D — его вход, делегат — тот же CLI на своей модели. */
function onQwen(more: DelegationSetup = {}): Promise<DelegationRun> {
  return runDelegation({
    defaultCli: 'qwen',
    delegateCli: 'qwen',
    modelCeiling: null,
    usage,
    ...more,
  });
}

/** Решения `delegate` как записаны: вердикт, пол и верх. */
function delegateDecisions(r: DelegationRun): DelegationDecision[] {
  return r.lines().flatMap((l) => {
    if (l.kind !== 'decision') return [];
    const d = (l as { data: { class: string; output: unknown } }).data;
    return d.class === 'delegate' ? [d.output as DelegationDecision] : [];
  });
}

describe('stage 18 P230: a non-Claude default provider (Qwen Code) end to end', () => {
  it('the provider facts give Qwen no ladder and one class: that is its top', () => {
    expect(qwenRunFacts.modelRungs).toBeUndefined();
    expect(qwenRunFacts.defaultCapability).toBe('standard');
  });

  it('S1 lead roles run on Qwen, mechanical goes to the own model, top is the Qwen default class', async () => {
    run = await onQwen();
    expect(run.stand.task.state.task).toBe('done');
    const [work, review] = tierRows(run);
    expect(work?.out).toMatchObject({
      adapter: 'qwen',
      route: LOCAL_ID,
      model: DELEGATE_MODEL,
      delegated: true,
    });
    // Ревью — роль ведущего: на D, вход Qwen, модель по умолчанию CLI (имени у неё нет).
    expect(review?.out).toMatchObject({
      adapter: 'qwen',
      route: Q_ID,
      model: null,
    });
    expect(review?.out.delegated).toBeUndefined();
    // Верх — класс Qwen по умолчанию: ревьюер D (standard) не ниже автора (standard).
    expect(review?.reasons.join('\n')).toMatch(
      /reviewer of delegated work: capability standard vs author standard \(qwen\//,
    );
    const [decision] = delegateDecisions(run);
    expect(decision).toMatchObject({ verdict: 'delegate', signals: { top: 'standard' } });
    expect(spentByRoute(run)).toEqual({ [LOCAL_ID]: 500, [Q_ID]: 2500 });
    // Диалект один на всё: ведущий и делегат говорят с Qwen по OpenAI chat.
    const asked = run.stub.stub.requests.map((q) => [q.dialect, q.model]);
    expect(asked).toEqual([
      ['openai-chat', DELEGATE_MODEL],
      ['openai-chat', Q_DEFAULT],
    ]);
    expect(readFileSync(join(run.repo, PIECE), 'utf8')).toBe('export const a = 2;\n');
  });

  it('S2 a red check on the own model escalates back to the Qwen default model in a fresh session', async () => {
    run = await onQwen({ post: { 'work:0': 'red' } });
    expect(run.stand.task.state.task).toBe('done');
    const works = tierRows(run).filter((t) => t.stepDefId === 'work');
    expect(
      works.map((t) => [
        t.round,
        t.out.adapter,
        t.out.route,
        t.out.model,
        t.out.delegated ?? false,
      ]),
    ).toEqual([
      [0, 'qwen', LOCAL_ID, DELEGATE_MODEL, true],
      [1, 'qwen', Q_ID, null, false],
    ]);
    expect(works[1]?.out.cause).toMatchObject({ why: 'delegated-failure' });
    expect(delegateRows(run)[1]).toEqual({
      verdict: 'keep',
      reasons: ['unit already had a delegated-failure: it stays on the default provider'],
    });
    // Возврат — свежий сеанс на модели по умолчанию, а не продолжение сеанса делегата.
    const sessions = sessionsOf(run).filter((s) => s.stepDefId === 'work');
    expect(sessions.map((s) => [s.round, s.route, s.modelAsked, s.resumeOf])).toEqual([
      [0, LOCAL_ID, DELEGATE_MODEL, null],
      [1, Q_ID, null, null],
    ]);
    expect(readFileSync(join(run.repo, PIECE), 'utf8')).toBe('export const a = 1;\n');
  });

  it('S3 a floor above the Qwen top is clamped to it: a standard delegate is accepted under floor frontier', async () => {
    run = await onQwen({ lead: leadOn({ floors: { mechanical: 'frontier' } }) });
    const [decision] = delegateDecisions(run);
    expect(decision).toMatchObject({ verdict: 'delegate', floor: 'standard' });
    expect(tierRows(run)[0]?.out).toMatchObject({
      adapter: 'qwen',
      route: LOCAL_ID,
      delegated: true,
    });
  });

  it('S3b the same floor on a Claude default is clamped to the Claude top (strong) and keeps the standard delegate off the piece', async () => {
    run = await runDelegation({ lead: leadOn({ floors: { mechanical: 'frontier' } }) });
    const [decision] = delegateDecisions(run);
    expect(decision).toMatchObject({
      verdict: 'keep',
      floor: 'strong',
      signals: { top: 'strong' },
    });
    expect(tierRows(run)[0]?.out).toMatchObject({ adapter: 'claude', delegated: false });
  });
});
