import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LimitFact } from '@agentdeck/contracts/core/economy';
import type { JournalDataV1, JournalLine } from '@agentdeck/contracts/core/journal';
import type { Scenario } from '@agentdeck/contracts/core/scenario';
import { claudeRunFacts } from '@agentdeck/providers/claude';
import { afterEach, expect, it } from 'vitest';
import { MINI_SCENARIO } from '../journal/__fixtures__/journal-harness.ts';
import { jsonLines } from './__fixtures__/e2e/stand.ts';
import { decisionsOf, stepDefs, waitJournal } from './__fixtures__/proof/interventions/checks.ts';
import type { ChildTask } from './__fixtures__/proof/interventions/interventions.types.ts';
import { planStep } from './__fixtures__/proof/interventions/scenario.ts';
import {
  command,
  makeStand,
  ROUTE_ID,
  startCore,
  sweepStand,
  tail,
  type Stand,
} from './__fixtures__/proof/interventions/stand.ts';
import { describeLive, liveSkipReason } from './__fixtures__/proof/suites/live.ts';
import { briefValues } from './__fixtures__/script.ts';

/**
 * Пол модели шага плана (P213) и шаг вниз длинного окна (P214) живьём: настоящее ядро отдельным
 * процессом с исполнителем продукта (`loops.ts`), настоящий `claude` с одноразовым домом против
 * сценария общей заглушки — подменена только модель. Модель шага выбирает суд `tier` ядра на
 * старте шага; доказательство судит его строку, модель, которую CLI попросил у маршрута (след
 * заглушки), и `--effort` в argv сеанса. Нет `claude` в PATH — пропуск с причиной.
 *
 * Окно длинного предела положено фактом в хранилище окна машины стенда до старта ядра: CLI пишет
 * `rate_limit_event` только под входом подписки (OAuth), а маршрут-заглушка привязан ключом, так
 * что заголовки окна заглушки до ядра не доходят. Подменена граница «заголовок → факт»; книга окна,
 * суд `tier` и сеанс CLI — настоящие.
 */

const skip = liveSkipReason();
const stands: Stand[] = [];
afterEach(async () => {
  for (const s of stands.splice(0)) await sweepStand(s);
}, 120_000);

const SCENARIO_ID = 'proof-floor';
/** Ступени лестницы claude — маршрут-заглушка их и отдаёт (как настоящий вход CLI). */
const RUNGS = claudeRunFacts.modelRungs ?? [];
const ROUTE_MODELS = RUNGS.map((r) => r.model);

type Kind = 'work' | 'plan';

function scenarioOf(kinds: readonly Kind[]): Scenario {
  const step = MINI_SCENARIO.steps[0]!;
  const ids = kinds.map((_, i) => String.fromCharCode(97 + i));
  return {
    id: SCENARIO_ID,
    version: 1,
    title: `proof plan floor ${kinds.join('→')}`,
    steps: kinds.map((kind, i) => ({
      ...step,
      id: ids[i]!,
      kind,
      title: `step ${ids[i]!}`,
      after: i === 0 ? [] : [ids[i - 1]!],
    })),
  };
}

interface RunOver {
  kinds: Kind[];
  planFloor?: ChildTask['planFloor'];
  modelPattern?: string;
  ceiling?: string | null;
  /** Факт окна, положенный в хранилище машины стенда до старта ядра. */
  window?: Omit<LimitFact, 'routeId' | 'at'>;
}

/** Факт окна в `<machine>/queue/window/` — тем же именем файла, что пишет `windowFactStore`. */
function seedWindow(s: Stand, routeId: string, fact: Omit<LimitFact, 'routeId' | 'at'>): void {
  const dir = join(s.machine, 'queue', 'window');
  mkdirSync(dir, { recursive: true });
  const name = `${Buffer.from(`${routeId}|${fact.limitKind}`).toString('base64url')}.json`;
  writeFileSync(join(dir, name), JSON.stringify({ ...fact, routeId, at: Date.now() }));
}

/** Строка `tier` шага сценария `def` (последняя — на старте его сессии). */
function tierOf(lines: readonly JournalLine[], def: string) {
  const defs = stepDefs(lines);
  const all = decisionsOf(lines, 'tier').filter((d) => d.stepId && defs.get(d.stepId) === def);
  return all.at(-1)?.output as
    | (Record<string, unknown> & {
        model: string | null;
        effort: string | null;
        sources: { model: string };
        planFloor?: { lifted: boolean; unavailable?: string };
        stepDown?: { window: string; from: string | null; to: string };
      })
    | undefined;
}

async function run(name: string, over: RunOver) {
  const steps = over.kinds.map((_, i) => planStep(String.fromCharCode(97 + i)));
  const s = makeStand(`floor-${name}-`, steps);
  stands.push(s);
  // Маршрут стенда отдаёт ступени лестницы claude (как настоящий вход CLI).
  const file = join(s.home, 'config.json');
  const config = JSON.parse(readFileSync(file, 'utf8')) as {
    routes: { stub: { models: string[] }[] };
  };
  for (const route of config.routes.stub) route.models = [...ROUTE_MODELS];
  writeFileSync(file, JSON.stringify(config));
  if (over.window) seedWindow(s, ROUTE_ID, over.window);

  const last = String.fromCharCode(96 + over.kinds.length);
  const core = await startCore(s, {
    scenario: scenarioOf(over.kinds),
    task: {
      title: `proof plan floor ${name}`,
      repo: s.repo,
      scenario: { id: SCENARIO_ID, version: 1 },
      ceiling: over.ceiling ?? null,
      adapters: ['claude'],
      ...(over.modelPattern ? { modelPattern: over.modelPattern } : {}),
      ...(over.planFloor ? { planFloor: over.planFloor } : {}),
    },
  });
  const taskId = core.taskId!;
  const launch = await command(s, core.url, taskId, 'launch', {});
  expect(launch.status, JSON.stringify(launch.body)).toBe(200);
  // Последний шаг начал сессию и его первый запрос дошёл до заглушки — модель выбрана и спрошена.
  const lines = await waitJournal(
    s,
    taskId,
    (ls) => {
      const defs = stepDefs(ls);
      const started = ls.find(
        (l) => l.kind === 'session.started' && l.stepId && defs.get(l.stepId) === last,
      );
      if (!started) return undefined;
      const asked = jsonLines(s.trace).some(
        (t) =>
          t.kind === 'model' &&
          briefValues((t.body ?? {}) as Record<string, unknown>).stepId === started.stepId,
      );
      return asked ? ls : undefined;
    },
    `session of step ${last} asked the model`,
    300_000,
  );
  const defs = stepDefs(lines);
  const sessions = lines
    .filter((l) => l.kind === 'session.started')
    .map((l) => ({
      def: defs.get(l.stepId!) ?? '?',
      stepId: l.stepId!,
      data: l.data as JournalDataV1['session.started'],
    }));
  const served = (def: string): string[] => {
    const stepId = sessions.find((x) => x.def === def)?.stepId;
    return [
      ...new Set(
        jsonLines(s.trace)
          .filter(
            (t) =>
              t.kind === 'model' &&
              briefValues((t.body ?? {}) as Record<string, unknown>).stepId === stepId,
          )
          .map((t) => String(t.model)),
      ),
    ];
  };
  const created = lines.find((l) => l.kind === 'task.created')!
    .data as JournalDataV1['task.created'];
  const report = over.kinds
    .map((k, i) => {
      const def = String.fromCharCode(97 + i);
      const t = tierOf(lines, def);
      return `${def}(${k}) tier ${t?.model ?? 'cli default'}·${t?.effort ?? '-'} [${t?.sources.model ?? '?'}] served ${JSON.stringify(served(def))}`;
    })
    .join('; ');
  process.stdout.write(`P213 ${name}: ${report}\n`);
  return { lines, sessions, served, created, tail: tail(lines, 50) };
}

/** id ступени `model` лестницы claude: запрос CLI к маршруту начинается с него. */
const rungIds = (model: string): readonly string[] =>
  RUNGS.find((r) => r.model === model)?.ids ?? [];

/** Литералом, не из кода ядра: что суд `tier` ставит шагу плана при каждом выборе. */
const PLAN_EXPECTED = {
  standard: { model: 'opus', effort: 'xhigh', source: 'plan-floor' },
  strongest: { model: 'fable', effort: 'xhigh', source: 'plan-floor' },
} as const;

type Run = Awaited<ReturnType<typeof run>>;

function expectPlanSession(got: Run, def: string, model: string, effort: string): void {
  const session = got.sessions.find((x) => x.def === def);
  expect(session, got.tail).toBeDefined();
  // (e) усилие дошло до CLI: поле строки сеанса и `--effort` в argv, как его исполнила ОС.
  expect(session!.data.effort).toBe(effort);
  const argv = session!.data.argv;
  expect(argv[argv.indexOf('--effort') + 1]).toBe(effort);
  // (b) модель, которую CLI попросил у маршрута, — ступень `model` лестницы.
  const served = got.served(def);
  expect(served.length, got.tail).toBeGreaterThan(0);
  for (const m of served)
    expect(
      rungIds(model).some((id) => m.startsWith(id)),
      `${m} is not a ${model} rung`,
    ).toBe(true);
}

describeLive(
  'plan floor and long-window step-down on the real claude CLI (live, P213/P214)',
  skip,
  () => {
    it('standard pin under a sonnet ceiling → the plan step runs opus·xhigh from the floor; the work step stays at the ceiling', async () => {
      // Потолок `sonnet`: маршрут-заглушка не берёт сеанс без явной модели, и пол поднимается над ним.
      const got = await run('standard', {
        kinds: ['work', 'plan'],
        ceiling: 'sonnet',
        planFloor: { choice: 'standard', source: 'profile' },
      });
      // (d) закрепление задачи.
      expect(got.created.planFloor).toEqual({ choice: 'standard', source: 'profile' });
      // (a) суд шага плана.
      const plan = tierOf(got.lines, 'b');
      expect(
        { model: plan?.model, effort: plan?.effort, source: plan?.sources.model },
        got.tail,
      ).toEqual(PLAN_EXPECTED.standard);
      expect(plan?.planFloor?.lifted).toBe(true);
      // (c) шаг работы пола не получает.
      const work = tierOf(got.lines, 'a');
      expect(work?.model, got.tail).toBe('sonnet');
      expect(work?.sources.model, got.tail).not.toBe('plan-floor');
      expect(work?.planFloor).toBeUndefined();
      expectPlanSession(got, 'b', 'opus', 'xhigh');
    }, 420_000);

    it('strongest pin → the plan step runs fable·xhigh', async () => {
      const got = await run('strongest', {
        kinds: ['work', 'plan'],
        ceiling: 'sonnet',
        planFloor: { choice: 'strongest', source: 'project' },
      });
      expect(got.created.planFloor).toEqual({ choice: 'strongest', source: 'project' });
      const plan = tierOf(got.lines, 'b');
      expect(
        { model: plan?.model, effort: plan?.effort, source: plan?.sources.model },
        got.tail,
      ).toEqual(PLAN_EXPECTED.strongest);
      expectPlanSession(got, 'b', 'fable', 'xhigh');
    }, 420_000);

    it('allowed routes admit only sonnet → the plan step runs sonnet and names the floor unavailable', async () => {
      const got = await run('sonnet-only', {
        kinds: ['work', 'plan'],
        planFloor: { choice: 'standard', source: 'profile' },
        modelPattern: 'sonnet',
      });
      const plan = tierOf(got.lines, 'b');
      expect(plan?.model, got.tail).toBe('sonnet');
      expect(plan?.effort).toBe('xhigh');
      expect(plan?.planFloor?.unavailable, got.tail).toEqual(expect.any(String));
      expectPlanSession(got, 'b', 'sonnet', 'xhigh');
    }, 420_000);

    it('seven_day at 99.5 % with a reset in 3 days → the step under an opus ceiling runs one rung lower with the step-down reason', async () => {
      const got = await run('step-down', {
        kinds: ['work'],
        ceiling: 'opus',
        window: {
          limitKind: 'window',
          usedPct: 99.5,
          resetAt: Date.now() + 3 * 24 * 3600 * 1000,
          refusal: false,
          source: 'cli-event',
          window: 'seven_day',
        },
      });
      const step = tierOf(got.lines, 'a');
      process.stdout.write(`P214 tier a: ${JSON.stringify(step)}\n`);
      expect(step?.model, got.tail).toBe('sonnet');
      expect(step?.sources.model, got.tail).toBe('window-step-down');
      expect(step?.stepDown, got.tail).toMatchObject({
        window: 'seven_day',
        from: 'opus',
        to: 'sonnet',
      });
      const reasons = decisionsOf(got.lines, 'tier').at(-1)?.reasons.join(' ') ?? '';
      expect(reasons).toMatch(/seven_day/);
      const served = got.served('a');
      expect(served.length, got.tail).toBeGreaterThan(0);
      for (const m of served)
        expect(
          rungIds('sonnet').some((id) => m.startsWith(id)),
          m,
        ).toBe(true);
    }, 420_000);
  },
);
