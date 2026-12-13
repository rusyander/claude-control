import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DELEGATE_MODEL,
  PIECE,
  delegateRows,
  runDelegation,
  spentByRoute,
  tierRows,
  type DelegationRun,
} from './__fixtures__/delegation-stand.ts';

/**
 * Qwen Code делегатом на своей модели (этап 18, P2, S1/S2/S7) на настоящем цикле дирижёра — тот же
 * стенд, что у пилота P1, но тройка своей модели в наборе — на CLI `qwen`. Сеанс делегата идёт
 * настоящим судом `compat` по каналам настоящего переходника Qwen (`QWEN_CHANNELS`, канал OpenAI
 * chat на сеанс) и его привязкой адреса (`bindQwenEndpoint`); заглушка `@agentdeck/stub-model`
 * отвечает в диалекте OpenAI chat. Сам процесс `qwen` не запускается — граница стенда: его разговор
 * с моделью проверяют живые тесты переходника над той же заглушкой.
 */

let run: DelegationRun | null = null;
afterEach(async () => {
  await run?.stub.close();
  run = null;
});

const LOCAL_ID = 'local:own';
const D_ID = 'claude-login';
const D_LABEL = 'cli-login:claude-login';
/** Вход Qwen Code — id маршрута реестра (`cliLoginRouteId('qwen')`) и его метка в строке `tier`. */
const Q_ID = 'cli-login:qwen';
const Q_LABEL = Q_ID;

/** Привязка единственного сеанса своей модели. */
function delegateBinding(r: DelegationRun) {
  const all = Object.values(r.bindings);
  expect(all).toHaveLength(1);
  return all[0]!;
}

describe('stage 18 P2: Qwen Code as the delegate on the own model over OpenAI chat (S1/S2/S7)', () => {
  it('S1 a Qwen Code delegate that passes every rung is accepted; the session is bound to the openai-chat channel', async () => {
    run = await runDelegation({ delegateCli: 'qwen' });
    expect(run.stand.task.state.task).toBe('done');
    const [work, review] = tierRows(run);
    expect(delegateRows(run)[0]?.verdict).toBe('delegate');
    expect(work?.out).toMatchObject({
      adapter: 'qwen',
      route: LOCAL_ID,
      model: DELEGATE_MODEL,
      delegated: true,
    });
    // Привязка переходника Qwen: адрес маршрута с версией, модель делегата, вход OpenAI.
    const binding = delegateBinding(run);
    expect(binding.env).toEqual({
      OPENAI_BASE_URL: `${run.stub.url}/v1`,
      OPENAI_API_KEY: 'stub-key',
      OPENAI_MODEL: DELEGATE_MODEL,
    });
    expect(binding.argv).toEqual(['--auth-type', 'openai']);
    // Ключ маршрута уходит только в окружение сеанса: ни в журнал, ни в снимок задачи. Контроль —
    // id маршрута в тех же файлах: поиск читает журнал, а не пустую папку.
    const files = readdirSync(run.stand.task.dir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => readFileSync(join(e.parentPath, e.name), 'utf8'));
    expect(files.some((body) => body.includes(LOCAL_ID))).toBe(true);
    expect(files.filter((body) => body.includes('stub-key'))).toEqual([]);
    // Пределы своей модели сказаны CLI файлом системных настроек (`limitsToTell`).
    expect(Object.values(binding.files).join('\n')).toContain('"contextWindowSize":96000');
    // Заглушка видела запрос делегата в диалекте OpenAI chat.
    const asked = run.stub.stub.requests.filter((q) => q.model === DELEGATE_MODEL);
    expect(asked.map((q) => [q.dialect, q.path])).toEqual([
      ['openai-chat', '/v1/chat/completions'],
    ]);
    // L5: ревью на D, класс ревьюера сравнён с классом делегата на чужом CLI.
    expect(review?.out).toMatchObject({ adapter: 'claude', route: D_LABEL });
    expect(review?.reasons.join('\n')).toMatch(
      /reviewer of delegated work: capability frontier vs author standard \(qwen\//,
    );
    expect(spentByRoute(run)).toEqual({ [LOCAL_ID]: 500, [D_ID]: 2500 });
    expect(readFileSync(join(run.repo, PIECE), 'utf8')).toBe('export const a = 2;\n');
  });

  it('S2 a red check on the Qwen Code delegate returns the piece to Claude top in a fresh session; never re-delegated', async () => {
    run = await runDelegation({ delegateCli: 'qwen', post: { 'work:0': 'red' } });
    expect(run.stand.task.state.task).toBe('done');
    const works = tierRows(run).filter((t) => t.stepDefId === 'work');
    expect(
      works.map((t) => [t.round, t.out.adapter, t.out.route, t.out.delegated ?? false]),
    ).toEqual([
      [0, 'qwen', LOCAL_ID, true],
      [1, 'claude', D_LABEL, false],
    ]);
    expect(works[1]?.out).toMatchObject({ model: 'opus', cause: { why: 'delegated-failure' } });
    expect(delegateRows(run)[1]).toEqual({
      verdict: 'keep',
      reasons: ['unit already had a delegated-failure: it stays on the default provider'],
    });
    // Повтор — не разговор делегата: заглушка видела ровно один запрос OpenAI chat.
    const dialects = run.stub.stub.requests.map((q) => `${q.dialect}:${q.model}`);
    expect(dialects.filter((d) => d.startsWith('openai-chat'))).toEqual([
      `openai-chat:${DELEGATE_MODEL}`,
    ]);
    expect(readFileSync(join(run.repo, PIECE), 'utf8')).toBe('export const a = 1;\n');
  });

  it('S7 the Claude reviewer below the Qwen Code delegate class is raised by class', async () => {
    run = await runDelegation({
      delegateCli: 'qwen',
      modelCeiling: 'sonnet',
      routeCapabilities: { [LOCAL_ID]: { [DELEGATE_MODEL]: 'frontier' } },
    });
    const review = tierRows(run).find((t) => t.stepDefId === 'review');
    expect(tierRows(run)[0]?.out).toMatchObject({ adapter: 'qwen', delegated: true });
    expect(review?.out).toMatchObject({ adapter: 'claude', route: D_LABEL, model: 'opus' });
    expect(review?.reasons.join('\n')).toMatch(
      /reviewer of delegated work: capability strong vs author frontier \(qwen\/.*; reviewer raised sonnet → opus/,
    );
  });
});

/**
 * Qwen Code делегатом на собственном входе (вход Qwen OAuth, маршрут реестра `cli-login:qwen`) — код
 * и заглушка: адрес не привязывается (CLI входит своим способом), класс — факт поставщика
 * (`defaultCapability` standard), запрос идёт в API вендора (совместимое с OpenAI). Сам вход
 * владельца в Qwen здесь не проверяется — его доказывает только живой прогон.
 */
describe('stage 18 P2: Qwen Code as the delegate on its own login (code path + stub, login itself unverified)', () => {
  it('S1 a Qwen Code login delegate is accepted: no endpoint binding, openai-chat at the vendor, reviewer above its class', async () => {
    run = await runDelegation({ delegateCli: 'qwen', delegateRoute: 'cli-login' });
    expect(run.stand.task.state.task).toBe('done');
    const [work, review] = tierRows(run);
    expect(delegateRows(run)[0]?.verdict).toBe('delegate');
    expect(work?.out).toMatchObject({
      adapter: 'qwen',
      route: Q_LABEL,
      model: DELEGATE_MODEL,
      delegated: true,
    });
    // Вход CLI: стенд не привязывал адрес ни одному сеансу.
    expect(run.bindings).toEqual({});
    const asked = run.stub.stub.requests.filter((q) => q.model === DELEGATE_MODEL);
    expect(asked.map((q) => q.dialect)).toEqual(['openai-chat']);
    expect(review?.out).toMatchObject({ adapter: 'claude', route: D_LABEL });
    expect(review?.reasons.join('\n')).toMatch(
      /reviewer of delegated work: capability frontier vs author standard \(qwen\/cli-login:qwen\//,
    );
    expect(spentByRoute(run)).toEqual({ [Q_ID]: 500, [D_ID]: 2500 });
  });

  it('S2 a red check on the Qwen Code login delegate returns the piece to Claude top; never re-delegated', async () => {
    run = await runDelegation({
      delegateCli: 'qwen',
      delegateRoute: 'cli-login',
      post: { 'work:0': 'red' },
    });
    expect(run.stand.task.state.task).toBe('done');
    const works = tierRows(run).filter((t) => t.stepDefId === 'work');
    expect(works.map((t) => [t.round, t.out.route, t.out.delegated ?? false])).toEqual([
      [0, Q_LABEL, true],
      [1, D_LABEL, false],
    ]);
    expect(works[1]?.out).toMatchObject({ model: 'opus', cause: { why: 'delegated-failure' } });
  });
});
