import { claudeRunFacts } from '@agentdeck/providers/claude';
import { tierLadderOf } from '@agentdeck/providers/ladder';
import type { LimitFact } from '@agentdeck/contracts/core/economy';
import type { JournalDataV1, JournalLine } from '@agentdeck/contracts/core/journal';
import type { Scenario } from '@agentdeck/contracts/core/scenario';
import { afterEach, describe, expect, it } from 'vitest';
import { createClaudeAdapter } from '../../adapters/claude/claude.ts';
import { createQwenAdapter } from '../../adapters/qwen/qwen.ts';
import { capabilitiesOf } from '../../bootstrap/economy-wiring/capabilities.ts';
import { createRunEconomy } from '../../bootstrap/economy-wiring/continuation.ts';
import type { TierLadder } from '../../economy/tier.types.ts';
import { WindowBook } from '../../economy/window/index.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import { processCommand } from '../commands.ts';
import { commandEnv } from '../commands/__fixtures__/command-env.ts';
import { CONDUCTOR_ANSWERS } from '../next/answers.ts';
import { presetStep } from '../scenario/presets.ts';
import { envelope, HUMAN_PROOF } from '../scenario/__fixtures__/scenario-harness.ts';
import { attempts, openAsk, stand, type Stand } from './__fixtures__/run-harness.ts';

/**
 * Клик ждущего ревью не ломает пол ревьюера (этап 18, P196 над P214) на настоящем цикле дирижёра:
 * работа автора Claude идёт, затем долгое окно Claude на 99,5 % — шаг ревью ждёт окна (у opus ступень
 * ниже сделала бы ревьюера слабее автора, у haiku ступени ниже нет). Варианты ждущего экрана — то,
 * что человек может кликнуть; клик (`set-cli now`) пишет правку задачи, и первое ревью судится с ней.
 * Qwen Code по фактам поставщика — standard: под автором opus (frontier) клик кончил бы ревью
 * `no-route`, его нет среди вариантов; под автором haiku (standard) он вариант и ревьюирует. Задача без
 * провайдера по умолчанию: у задачи этапа 18 первое ревью на чужой тройке не идёт вовсе (роли).
 * Подделаны только сессия модели и вердикт крючков — стенд `run-harness`.
 */

type Route = JournalDataV1['task.created']['allowedRoutes'][number];

const CLAUDE: Route = {
  adapter: 'claude',
  route: { kind: 'cli-login', id: 'claude-login' },
  modelPattern: '*',
};
const QWEN: Route = {
  adapter: 'qwen',
  route: { kind: 'cli-login', id: 'qwen-login' },
  modelPattern: '*',
};
const LADDERS: Readonly<Record<string, TierLadder>> = {
  claude: tierLadderOf(claudeRunFacts) as TierLadder,
};

const T = 1_000_000;
const H = 3_600_000;

const SCENARIO: Scenario = {
  id: 'review-floor-offers',
  version: 1,
  title: 't',
  steps: [
    presetStep('work', 'work', 'Работа', []),
    presetStep('review', 'review', 'Ревью', ['work']),
  ],
};

const SEVEN: LimitFact = {
  routeId: CLAUDE.route.id,
  limitKind: 'window',
  usedPct: 99.5,
  resetAt: T + 72 * H,
  refusal: false,
  source: 'cli-event',
  at: T,
  window: 'seven_day',
};

const lines = (s: Stand): JournalLine[] => readJournalLines(s.dir, s.taskId).lines;

// Стенд, который тест не успел остановить (красное утверждение до `s.stop()`), гасится после теста (F-278).
const live = new Set<Stand>();
function track(s: Stand): Stand {
  live.add(s);
  const stop = s.stop.bind(s);
  s.stop = async () => {
    live.delete(s);
    await stop();
  };
  return s;
}
afterEach(async () => {
  for (const s of [...live]) await s.stop();
});
const LOGIN = CONDUCTOR_ANSWERS.login.ru;

const stepOf = (s: Stand, defId: string): string | undefined =>
  Object.entries(s.task.state.steps).find(([, r]) => r.stepDefId === defId)?.[0];

/** Работа идёт на Claude под потолком, окно Claude становится долгим на 99,5 %, работа — готово. */
async function reviewWaits(
  ceiling: 'opus' | 'haiku' = 'opus',
  routes: readonly Route[] = [CLAUDE, QWEN],
): Promise<Stand> {
  const book = new WindowBook();
  const s = await stand(SCENARIO, {
    model: { 'work:0': 'hold' },
    journalSessions: true,
    modelCeiling: ceiling,
    lead: { profile: 'max-quality' },
    routes: [...routes],
    economy: createRunEconomy({
      windows: book,
      now: () => T,
      ladders: LADDERS,
      capabilities: capabilitiesOf({ all: () => [createClaudeAdapter(), createQwenAdapter()] }),
      recheckMs: 10,
    }),
  });
  track(s);
  await s.until(() => s.port.sessions.size === 1);
  book.observe(SEVEN);
  s.port.act(stepOf(s, 'work')!, 'claim');
  await s.until((t) => t.state.task === 'waiting-window', 5_000);
  return s;
}

async function click(s: Stand, adapter: string): Promise<void> {
  const got = await processCommand(
    s.task,
    envelope(s.task, 'set-cli', { scope: 'task', scopeId: s.taskId, adapter, timing: 'now' }),
    HUMAN_PROOF,
    commandEnv(),
  );
  expect(got).toMatchObject({ status: 'applied' });
}

/** Строка отказа `tier` ждущего шага (`journalWaitTier`): варианты клика экрана ожидания. */
function waitTier(s: Stand): { offers?: string[]; waits?: string; stepId?: string } {
  const tier = lines(s)
    .filter((l) => l.kind === 'decision' && (l.data as { class: string }).class === 'tier')
    .at(-1);
  return (tier?.data as { output: { offers?: string[]; waits?: string; stepId?: string } }).output;
}

describe('stage 18: a waiting review offers only clicks that keep the reviewer floor (P196 over P214)', () => {
  it('frontier Claude author, standard Qwen Code: the waiting review offers no cli:qwen', async () => {
    const s = await reviewWaits();
    const wait = waitTier(s);
    expect(wait.stepId).toBe(stepOf(s, 'review'));
    expect(wait.waits).toBe('claude/cli-login:claude-login');
    expect(wait.offers).toEqual([]);
    expect(s.port.opened).toHaveLength(1);
    await s.stop();
  });

  it('the click that offer would have carried ends the first review no-route by class: why it is not offered', async () => {
    const s = await reviewWaits();
    await click(s, 'qwen');
    await s.until((t) => t.state.task === 'done' || t.state.task === 'failed', 5_000);
    const review = s.task.state.steps[stepOf(s, 'review')!]!;
    expect(review.state).toBe('failed');
    expect(
      review.reason?.startsWith(
        "no-route: reviewer cannot reach the author's capability frontier on qwen/cli-login:qwen-login/* (reviewer standard)",
      ),
    ).toBe(true);
    expect(s.port.opened).toHaveLength(1);
    await s.stop();
  });

  it('standard Claude author (haiku, no rung below): cli:qwen is offered, and its click runs the first review on qwen', async () => {
    const s = await reviewWaits('haiku');
    expect(waitTier(s).waits).toBe('claude/cli-login:claude-login');
    expect(waitTier(s).offers).toEqual(['cli:qwen']);
    await click(s, 'qwen');
    await s.until((t) => t.state.task === 'done' || t.state.task === 'failed', 5_000);
    expect(s.task.state.task).toBe('done');
    expect(s.port.opened.map((o) => o.routing?.tier.ok && o.routing.tier.adapter)).toEqual([
      'claude',
      'qwen',
    ]);
    expect(attempts(s.task).some((a) => a.includes('failed'))).toBe(false);
    await s.stop();
  });
});

/**
 * Вторая ветка предложений — `model:<id>` (модель, которую несёт только другой маршрут того же CLI):
 * вариант судится тем же полом ревьюера, что и `cli:<id>` (F-277). Плановый маршрут держит окно; тот
 * же CLI на другом входе несёт закреплённую модель. Клик по такому варианту — правка модели человеком
 * на том же CLI: пол пропускает её с предупреждением `reviewer below author by user override`, поэтому
 * вариант ниже автора ПРЕДЛАГАЕТСЯ (в отличие от `cli:<id>` другого CLI, где пол класса отказывает).
 * Тесты ниже держат именно это: предложен, клик проходит и называет предупреждение в строке решения, а
 * вариант, который клик не пропустил бы, не предлагается.
 */
const PLANNED = (model: string): Route => ({ ...CLAUDE, modelPattern: model });
const OTHER_LOGIN = (model: string): Route => ({
  ...CLAUDE,
  route: { kind: 'cli-login', id: 'claude-alt' },
  modelPattern: model,
});

describe('stage 18: the model:<id> branch of the waiting-review offers keeps the reviewer floor too (F-277)', () => {
  it('frontier author (opus): a lower pinned model (haiku) on another login stays offered — on one CLI the model click is the human edit, which the floor lets through with a warning (reviewerFloor, overridden), unlike cli:<id> across CLIs', async () => {
    const s = await reviewWaits('opus', [PLANNED('opus'), OTHER_LOGIN('haiku')]);
    const wait = waitTier(s);
    expect(wait.waits).toBe('claude/cli-login:claude-login');
    expect(wait.offers).toEqual(['model:haiku']);
    await s.stop();
  });

  it('the click on that variant (set-model now) runs the review on haiku and the decision line names the user override', async () => {
    const s = await reviewWaits('opus', [PLANNED('opus'), OTHER_LOGIN('haiku')]);
    expect(waitTier(s).offers).toEqual(['model:haiku']);
    const got = await processCommand(
      s.task,
      envelope(s.task, 'set-model', {
        scope: 'task',
        scopeId: s.taskId,
        model: 'haiku',
        effort: null,
        timing: 'now',
      }),
      HUMAN_PROOF,
      commandEnv(),
    );
    expect(got).toMatchObject({ status: 'applied' });
    await s.until(() => s.port.opened.length === 2, 5_000);
    const review = s.port.opened.at(-1)!;
    expect(review.def.id).toBe('review');
    expect(review.routing?.tier.ok && review.routing.tier.model).toBe('haiku');
    expect(review.routing?.tier.ok && review.routing.tier.warnings).toEqual([
      expect.stringContaining('reviewer below author by user override'),
    ]);
    await s.stop();
  });

  it('standard author (haiku): a pinned model of the same class on another login is offered (the branch exists)', async () => {
    const s = await reviewWaits('haiku', [PLANNED('haiku'), OTHER_LOGIN('claude-haiku-4-5')]);
    const wait = waitTier(s);
    expect(wait.waits).toBe('claude/cli-login:claude-login');
    expect(wait.offers).toEqual(['model:claude-haiku-4-5']);
    await s.stop();
  });
});

/**
 * Работа автора идёт на Claude, ревью открывается на том же входе, и его ход кончается ошибкой
 * «войдите заново»; перечитанный вход — «нет» (хранилище входа CLI — внешняя граница). Вопрос
 * пункта 4 предлагает перевод `cli:`/`model:` — тот же клик, что у ждущего ревью, и тот же пол.
 */
async function reviewLosesLogin(ceiling: 'opus' | 'haiku'): Promise<Stand> {
  const s = await stand(SCENARIO, {
    model: { 'work:0': 'hold', 'review:0': 'hold' },
    journalSessions: true,
    modelCeiling: ceiling,
    lead: { profile: 'max-quality' },
    routes: [CLAUDE, QWEN],
    loginState: async () => 'absent',
    economy: createRunEconomy({
      windows: new WindowBook(),
      now: () => T,
      ladders: LADDERS,
      capabilities: capabilitiesOf({ all: () => [createClaudeAdapter(), createQwenAdapter()] }),
      recheckMs: 10,
    }),
  });
  track(s);
  await s.until(() => s.port.sessions.size === 1);
  s.port.act(stepOf(s, 'work')!, 'claim');
  await s.until(() => s.port.opened.some((o) => o.def.id === 'review'), 5_000);
  const review = stepOf(s, 'review')!;
  await s.until(() => [...s.port.sessions.values()].some((x) => x.stepId === review && !x.ended));
  const sess = [...s.port.sessions.values()].find((x) => x.stepId === review && !x.ended)!;
  sess.on.loginLost?.('Not logged in · Please run /login');
  sess.on.turnEnded();
  await s.until(() => openAsk(s.task, 'login:') !== undefined, 5_000);
  return s;
}

function loginOptions(s: Stand): string[] {
  const askId = openAsk(s.task, 'login:')!;
  const asked = lines(s).find(
    (l) => l.kind === 'human.asked' && (l.data as { askId: string }).askId === askId,
  )!.data as { options: string[] };
  return asked.options;
}

describe('stage 18: a review that lost its CLI login offers only clicks that keep the reviewer floor (P170 under P196)', () => {
  it('frontier Claude author, standard Qwen Code: the login question of the review offers no cli:qwen', async () => {
    const s = await reviewLosesLogin('opus');
    expect(s.task.state.loginLost?.[stepOf(s, 'review')!]?.routeId).toBe('claude-login');
    expect(loginOptions(s)).toEqual([LOGIN.relogin, LOGIN.stop]);
    await s.stop();
  });

  it('standard Claude author (haiku): cli:qwen is offered, and answering it runs the review on qwen', async () => {
    const s = await reviewLosesLogin('haiku');
    expect(loginOptions(s)).toEqual([LOGIN.relogin, LOGIN.stop, 'cli:qwen']);
    await s.answer(openAsk(s.task, 'login:')!, 'cli:qwen');
    await s.until(() => s.port.opened.length === 3, 5_000);
    expect(s.port.opened.map((o) => o.routing?.tier.ok && o.routing.tier.adapter)).toEqual([
      'claude',
      'claude',
      'qwen',
    ]);
    await s.stop();
  });
});
