import { describe, expect, it } from 'vitest';
import type { JournalDataV1, JournalLine } from '@agentdeck/contracts/core/journal';
import type { Scenario } from '@agentdeck/contracts/core/scenario';
import { createRunEconomy } from '../../bootstrap/economy-wiring/continuation.ts';
import { WindowBook } from '../../economy/window/index.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import { processCommand } from '../commands.ts';
import { commandEnv } from '../commands/__fixtures__/command-env.ts';
import { loginKey } from '../human/login-ask.ts';
import { CONDUCTOR_ANSWERS } from '../next/answers.ts';
import { presetOf, presetStep } from '../scenario/presets.ts';
import { envelope, HUMAN_PROOF } from '../scenario/__fixtures__/scenario-harness.ts';
import { openAsk, ROUTE, stand, type Stand } from './__fixtures__/run-harness.ts';
import type { LoginState } from './run.types.ts';

/**
 * Потерянный вход CLI посреди шага (этап 12, P170) на настоящем цикле, журнале, подъёме вопроса и
 * команде `answer`; подделаны только сессия модели и чтение входа (хранилище входа CLI — внешняя
 * граница). Ошибка хода с текстом «войдите заново» — подозрение; решает перечитанный вход:
 * «нет» → `route.login-lost` + вопрос пункта 4 (relogin | stop | перевод), сессия снята; «есть» или
 * «неизвестно» — обычный конец хода, без факта и вопроса.
 */

const CODEX: JournalDataV1['task.created']['allowedRoutes'][number] = {
  adapter: 'codex',
  route: { kind: 'stub', id: 'stub-codex' },
  modelPattern: '*',
};

const WORK: Scenario = {
  id: 'login-lost',
  version: 1,
  title: 't',
  steps: [presetStep('work', 'work', 'Работа', [])],
};

const TEXT = 'Not logged in · Please run /login';
const LOGIN = CONDUCTOR_ANSWERS.login.ru;
const lines = (s: Stand): JournalLine[] => readJournalLines(s.dir, s.taskId).lines;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Шаг на входе claude, ход кончается ошибкой «войдите заново»; `reads` — что вернуло чтение. */
async function lostTurn(
  state: LoginState | null,
  over: Pick<
    NonNullable<Parameters<typeof stand>[1]>,
    'routes' | 'modelCeiling' | 'endRejects' | 'note' | 'defaultAdapter' | 'economy'
  > = {},
  scenario: Scenario = WORK,
): Promise<{ s: Stand; stepId: string; reads: string[] }> {
  const reads: string[] = [];
  const s = await stand(scenario, {
    model: { 'work:0': 'hold' },
    routes: [ROUTE, CODEX],
    ...over,
    journalSessions: true,
    ...(state === null
      ? {}
      : {
          loginState: async (adapter: string, routeId: string) => {
            reads.push(`${adapter}/${routeId}`);
            return state;
          },
        }),
  });
  await s.until(() => s.port.sessions.size === 1);
  const stepId = Object.keys(s.task.state.steps)[0]!;
  const [sess] = [...s.port.sessions.values()];
  sess!.on.loginLost?.(TEXT);
  sess!.on.turnEnded();
  return { s, stepId, reads };
}

describe('login lost mid-step (stage 12, P170)', () => {
  it('re-read absent: route.login-lost fact, ONE point-4 ask (source login) with relogin|stop|cli:codex, session ended', async () => {
    const { s, stepId, reads } = await lostTurn('absent');
    await s.until(() => openAsk(s.task, 'login:') !== undefined);
    expect(reads).toEqual(['claude/claude-login']);
    const fact = lines(s).filter((l) => l.kind === 'route.login-lost');
    expect(fact.map((l) => l.data)).toEqual([{ routeId: 'claude-login', stepId }]);
    expect(s.task.state.loginLost?.[stepId]?.routeId).toBe('claude-login');
    const askId = openAsk(s.task, 'login:')!;
    const ask = s.task.state.asks[askId]!;
    expect(ask).toMatchObject({
      point: 4,
      source: 'login',
      dedupe: loginKey('claude-login', stepId),
    });
    const asked = lines(s).find(
      (l) => l.kind === 'human.asked' && (l.data as { askId: string }).askId === askId,
    )!.data as { options: string[]; question: string; defaultAction: string | null };
    expect(asked.options).toEqual([LOGIN.relogin, LOGIN.stop, 'cli:codex']);
    expect(asked.defaultAction).toBeNull();
    expect(asked.question).toMatch(/потерял вход/);
    await s.until(() => s.port.ends.length === 1);
    expect(s.port.ends[0]!.mode).toBe('tree');
    expect(s.task.state.steps[stepId]?.state).toBe('waiting-human');
    await pause(60);
    expect(Object.values(s.task.state.asks)).toHaveLength(1);
    expect(s.task.state.overrides).toEqual([]);
    await s.stop();
  });

  it('re-read absent, the tree stop rejects: the ask is still raised, the failed stop is only noted — no unhandled rejection out of the unawaited login settle (F-19)', async () => {
    const stray: unknown[] = [];
    const onStray = (err: unknown) => stray.push(err);
    process.on('unhandledRejection', onStray);
    const notes: string[] = [];
    try {
      const { s, stepId } = await lostTurn('absent', {
        endRejects: new Error('tree stop failed'),
        note: (event) => notes.push(event),
      });
      await s.until(() => openAsk(s.task, 'login:') !== undefined);
      await s.until(() => notes.includes('session.end-failed'));
      expect(s.port.ends.map((e) => e.mode)).toEqual(['tree']);
      expect(s.task.state.steps[stepId]?.state).toBe('waiting-human');
      expect(notes).not.toContain('loop.failed');
      await s.stop();
      // Слушатель живёт до конца прогона и ещё такт после остановки: поздний отказ (после `pause`)
      // тоже был бы пойман, а не ушёл мимо окна проверки (F-55 r3).
      await pause(20);
      expect(stray).toEqual([]);
    } finally {
      process.off('unhandledRejection', onStray);
    }
  });

  it('a model only another route of the same CLI carries (no login needed) is offered as model:<id> (review stage 12)', async () => {
    const sonnetLogin = { ...ROUTE, modelPattern: 'claude-sonnet*' };
    const opusLocal = {
      adapter: 'claude',
      route: { kind: 'local' as const, id: 'opus-box' },
      modelPattern: 'claude-opus-5-5',
    };
    const { s } = await lostTurn('absent', {
      routes: [sonnetLogin, opusLocal, CODEX],
      modelCeiling: 'claude-sonnet-5-5',
    });
    await s.until(() => openAsk(s.task, 'login:') !== undefined);
    const askId = openAsk(s.task, 'login:')!;
    const asked = lines(s).find(
      (l) => l.kind === 'human.asked' && (l.data as { askId: string }).askId === askId,
    )!.data as { options: string[] };
    expect(asked.options).toEqual([
      LOGIN.relogin,
      LOGIN.stop,
      'model:claude-opus-5-5',
      'cli:codex',
    ]);
    await s.stop();
  });

  it('re-read up: the normal turn-end path — no fact, no ask, the step keeps its session', async () => {
    const { s, stepId, reads } = await lostTurn('up');
    await s.until(() => reads.length === 1);
    await pause(80);
    expect(lines(s).filter((l) => l.kind === 'route.login-lost')).toEqual([]);
    expect(openAsk(s.task, 'login:')).toBeUndefined();
    expect(s.task.state.loginLost?.[stepId]).toBeUndefined();
    expect(s.port.ends).toEqual([]);
    await s.stop();
  });

  it('no re-read port (unknown): the normal path, nothing raised', async () => {
    const { s, stepId } = await lostTurn(null);
    await pause(100);
    expect(lines(s).filter((l) => l.kind === 'route.login-lost')).toEqual([]);
    expect(openAsk(s.task, 'login:')).toBeUndefined();
    expect(s.task.state.loginLost?.[stepId]).toBeUndefined();
    await s.stop();
  });

  it('answer «cli:codex»: an override citing the ask, the next session runs on codex', async () => {
    const { s } = await lostTurn('absent');
    await s.until(() => openAsk(s.task, 'login:') !== undefined);
    const askId = openAsk(s.task, 'login:')!;
    await s.answer(askId, 'cli:codex');
    await s.until(() => s.port.opened.length === 2);
    expect(Object.values(s.task.state.sessions).map((x) => `${x.adapter}/${x.route.id}`)).toEqual([
      'claude/claude-login',
      'codex/stub-codex',
    ]);
    const set = lines(s).filter((l) => l.kind === 'override.set');
    expect(set.map((l) => (l.data as { cmdId: string; value: string }).cmdId)).toEqual([askId]);
    await s.stop();
  });

  it('answer «relogin»: a new session on the same route, no override', async () => {
    const { s } = await lostTurn('absent');
    await s.until(() => openAsk(s.task, 'login:') !== undefined);
    const askId = openAsk(s.task, 'login:')!;
    await s.answer(askId, LOGIN.relogin);
    await s.until(() => s.port.opened.length === 2);
    expect(s.port.opened[1]!.routing?.tier.ok && s.port.opened[1]!.routing.tier.adapter).toBe(
      'claude',
    );
    expect(s.task.state.overrides).toEqual([]);
    await s.stop();
  });

  it('answer «stop»: the step ends, no new session', async () => {
    const { s, stepId } = await lostTurn('absent');
    await s.until(() => openAsk(s.task, 'login:') !== undefined);
    await s.answer(openAsk(s.task, 'login:')!, LOGIN.stop);
    await s.until(() => s.task.state.steps[stepId]?.outcome !== undefined);
    expect(s.port.opened).toHaveLength(1);
    await s.stop();
  });

  it('an offer the ask never made is refused; the ask stays open', async () => {
    const { s } = await lostTurn('absent');
    await s.until(() => openAsk(s.task, 'login:') !== undefined);
    const askId = openAsk(s.task, 'login:')!;
    await s.answer(askId, 'cli:gemini');
    const refused = lines(s).filter((l) => l.kind === 'command.rejected');
    expect(refused.map((l) => (l.data as { code: string }).code)).toEqual(['unknown-option']);
    expect(s.task.state.asks[askId]?.state).toBe('open');
    await s.stop();
  });
});

/**
 * Варианты перевода — из маршрутов, из которых суд шага выбирает (P118, этап 18), а не из всего
 * набора задачи: маршрут вне них клик бы не взял, шаг кончился бы `no-route`.
 */
describe('login lost: the offers come from the routes the step judge picks from (P118, stage 18)', () => {
  /** Шаг приколот к входу claude: Codex в наборе задачи, но не в маршрутах шага. */
  const PINNED: Scenario = {
    ...WORK,
    steps: WORK.steps.map((st) => ({ ...st, model: { ...st.model, routes: [ROUTE] } })),
  };

  it('a route outside the step routes is not offered: no cli:codex for a step pinned to claude', async () => {
    const { s } = await lostTurn('absent', {}, PINNED);
    await s.until(() => openAsk(s.task, 'login:') !== undefined);
    const askId = openAsk(s.task, 'login:')!;
    const asked = lines(s).find(
      (l) => l.kind === 'human.asked' && (l.data as { askId: string }).askId === askId,
    )!.data as { options: string[] };
    expect(asked.options).toEqual([LOGIN.relogin, LOGIN.stop]);
    await s.stop();
  });

  it('why: the move to codex on that pinned step ends it no-route (the step routes hold no codex)', async () => {
    const { s, stepId } = await lostTurn('absent', {}, PINNED);
    await s.until(() => openAsk(s.task, 'login:') !== undefined);
    await processCommand(
      s.task,
      envelope(s.task, 'set-cli', {
        scope: 'task',
        scopeId: s.taskId,
        adapter: 'codex',
        timing: 'now',
      }),
      HUMAN_PROOF,
      commandEnv(),
    );
    await s.answer(openAsk(s.task, 'login:')!, LOGIN.relogin);
    await s.until(() => s.task.state.steps[stepId]?.outcome !== undefined, 5_000);
    expect(s.task.state.steps[stepId]?.reason).toMatch(
      /^no-route: adapter codex .* is not in the allowed set/,
    );
    expect(s.port.opened).toHaveLength(1);
    await s.stop();
  });

  it('a foreign triple without the step role is not offered (stage 18): default claude, role-less codex', async () => {
    const { s } = await lostTurn('absent', { defaultAdapter: 'claude' });
    await s.until(() => openAsk(s.task, 'login:') !== undefined);
    const askId = openAsk(s.task, 'login:')!;
    const asked = lines(s).find(
      (l) => l.kind === 'human.asked' && (l.data as { askId: string }).askId === askId,
    )!.data as { options: string[] };
    expect(asked.options).toEqual([LOGIN.relogin, LOGIN.stop]);
    await s.stop();
  });

  it('a codex granted only implement is a delegate, not a click; a model of the default CLI on its own other route stays offered', async () => {
    // Тройка с ограниченными ролями — делегат: её берёт только вердикт `delegate`, суд шага её не
    // выбирает. Модель, которую несёт другой маршрут провайдера по умолчанию, — вариант, как раньше.
    const { s } = await lostTurn('absent', {
      defaultAdapter: 'claude',
      modelCeiling: 'claude-sonnet-5',
      routes: [
        { ...ROUTE, modelPattern: 'claude-sonnet*' },
        {
          adapter: 'claude',
          route: { kind: 'local', id: 'opus-box' },
          modelPattern: 'claude-opus-5',
        },
        { ...CODEX, roles: ['implement'] },
      ],
    });
    await s.until(() => openAsk(s.task, 'login:') !== undefined);
    const askId = openAsk(s.task, 'login:')!;
    const asked = lines(s).find(
      (l) => l.kind === 'human.asked' && (l.data as { askId: string }).askId === askId,
    )!.data as { options: string[] };
    expect(asked.options).toEqual([LOGIN.relogin, LOGIN.stop, 'model:claude-opus-5']);
    await s.stop();
  });

  it('a route outside the route registry is not offered: unregistered stub-codex gives no cli:codex', async () => {
    // Реестр маршрутов — вход суда `tier` (`RoutingEnv.tier.registry`): маршрута нет в реестре — суд
    // шага его не выбирает, и клик на него кончил бы шаг `no-route`.
    const registered = (ids: readonly string[]) => {
      const eco = createRunEconomy({ windows: new WindowBook(), now: () => 1_000 });
      const registry = {
        ofKind: (kind: string) =>
          [ROUTE, CODEX]
            .filter((r) => r.route.kind === kind && ids.includes(r.route.id))
            .map((r) => ({ id: r.route.id, kind: r.route.kind })) as never,
        require: (id: string) => ({ id, caps: {} }) as never,
      };
      return {
        ...eco,
        routingEnv: (t: Parameters<NonNullable<typeof eco.routingEnv>>[0]) => {
          const env = eco.routingEnv!(t);
          return { ...env, tier: { ...env.tier, registry } };
        },
      };
    };
    const optionsWith = async (ids: readonly string[]): Promise<string[]> => {
      const { s } = await lostTurn('absent', { economy: registered(ids) });
      await s.until(() => openAsk(s.task, 'login:') !== undefined);
      const askId = openAsk(s.task, 'login:')!;
      const asked = lines(s).find(
        (l) => l.kind === 'human.asked' && (l.data as { askId: string }).askId === askId,
      )!.data as { options: string[] };
      await s.stop();
      return asked.options;
    };
    expect(await optionsWith(['claude-login'])).toEqual([LOGIN.relogin, LOGIN.stop]);
    expect(await optionsWith(['claude-login', 'stub-codex'])).toEqual([
      LOGIN.relogin,
      LOGIN.stop,
      'cli:codex',
    ]);
  });

  it("the first reviewer's CLI is not offered on a cross review: review-cross on codex loses its login, no cli:claude", async () => {
    // Второе ревью идёт на другом CLI, чем первое (`avoidAdapter`): клик на CLI первого ревьюера
    // суд шага не взял бы — второе ревью кончилось бы `no-route`.
    const cross = presetOf({ id: 'lead', version: 2 })!.steps.find(
      (st) => st.id === 'review-cross',
    )!;
    const CROSS: Scenario = {
      id: 'login-lost-cross',
      version: 1,
      title: 't',
      steps: [
        presetStep('work', 'work', 'Работа', []),
        presetStep('review', 'review', 'Ревью', ['work']),
        cross,
      ],
    };
    const CODEX_LOGIN = {
      adapter: 'codex',
      route: { kind: 'cli-login' as const, id: 'codex-login' },
      modelPattern: '*',
    };
    const s = await stand(CROSS, {
      model: { 'review-cross:0': 'hold' },
      routes: [ROUTE, CODEX_LOGIN],
      lead: { profile: 'max-quality' },
      journalSessions: true,
      loginState: async () => 'absent',
      economy: createRunEconomy({ windows: new WindowBook(), now: () => 1_000 }),
    });
    const crossStep = () =>
      Object.entries(s.task.state.steps).find(([, r]) => r.stepDefId === 'review-cross')?.[0];
    await s.until(
      () => [...s.port.sessions.values()].some((x) => x.stepId === crossStep() && !x.ended),
      5_000,
    );
    expect(s.task.state.sessions[[...s.port.sessions.keys()].at(-1)!]?.adapter).toBe('codex');
    const sess = [...s.port.sessions.values()].find((x) => x.stepId === crossStep() && !x.ended)!;
    sess.on.loginLost?.(TEXT);
    sess.on.turnEnded();
    await s.until(() => openAsk(s.task, 'login:') !== undefined, 5_000);
    const askId = openAsk(s.task, 'login:')!;
    const asked = lines(s).find(
      (l) => l.kind === 'human.asked' && (l.data as { askId: string }).askId === askId,
    )!.data as { options: string[] };
    expect(asked.options).toEqual([LOGIN.relogin, LOGIN.stop]);
    await s.stop();
  });
});
