import { delegationSchema, type LeadSection } from '@agentdeck/contracts/core/lead';
import type { Scenario } from '@agentdeck/contracts/core/scenario';
import {
  startDelegationStub,
  type DelegationPlan,
  type DelegationStub,
} from '@agentdeck/stub-model/scenarios/delegation';
import { createAdapterRegistry } from '../../../adapters/index.ts';
import type { CliAdapter, EndpointBinding } from '../../../adapters/adapter.types.ts';
import { createClaudeAdapter } from '../../../adapters/claude/claude.ts';
import { createQwenAdapter } from '../../../adapters/qwen/qwen.ts';
import { launchRouteResolution } from '../../../bootstrap/conductor-wiring/launch-routes.ts';
import { capabilitiesOf } from '../../../bootstrap/economy-wiring/capabilities.ts';
import { createContextWiring } from '../../../bootstrap/economy-wiring/context.ts';
import type { DelegationFactsDeps } from '../../../bootstrap/economy-wiring/delegation-facts.ts';
import type { RoutingFactsDeps } from '../../../bootstrap/economy-wiring/routing-facts.ts';
import { createRunEconomy } from '../../../bootstrap/economy-wiring/continuation.ts';
import type {
  AllowedSetResolution,
  RouteNarrowing,
} from '../../../policy/resolve/resolve.types.ts';
import { cliLoginRouteId, createCliLoginRoute } from '../../../routes/cli-login/cli-login.ts';
import { createRouteRegistry } from '../../../routes/registry.ts';
import { WindowBook } from '../../../economy/window/index.ts';
import { tempDir } from '../../../journal/__fixtures__/journal-harness.ts';
import type { LiveTask } from '../../../journal/resume.ts';
import { readJournalLines } from '../../../journal/read-lines.ts';
import type { ConductorHooks } from '../run.types.ts';
import {
  DELEGATE_MODEL,
  LADDERS,
  PIECE,
  STAND_REGISTRY,
  StubModelPort,
  awaitEnd,
  runThenStop,
  classifyLine,
  delegationScenario,
  leadOn,
  pieceRepo,
  planLines,
  wiringHooks,
  type DelegationRun,
} from './delegation-stand.ts';
import { withoutProbe } from './no-probe.ts';
import { FakePort, stand, type Script, type Stand } from './run-harness.ts';

/**
 * Стенд делегирования с набором, собранным НАСТОЯЩИМ судом уровней (`launchRouteResolution` →
 * `resolveAllowedRoutes`, этап 18, P199): D — Claude через вход CLI, Qwen Code — второй CLI с
 * входом, делегат — только по записи `lead.delegation.allow`. Остальное — те же настоящие суды
 * `delegate`/`tier`, порт экономики загрузки, суд владения L2 и сброс черновика, что у
 * `runDelegation`; подделана лишь внешняя граница (модель — заглушка по HTTP). Над ним — свои
 * крючки теста (`hooks`) и книга окон, которую тест трогает между шагами.
 */

/** Вход CLI Claude и Qwen Code в реестре маршрутов набора запуска. */
export const LAUNCH_ROUTES = createRouteRegistry([
  createCliLoginRoute({ id: 'claude' }),
  createCliLoginRoute({ id: 'qwen' }),
]);
/** Id маршрута D и делегата-Qwen в наборе запуска (как у реестра). */
export const D_ROUTE_ID = cliLoginRouteId('claude');
export const Q_ROUTE_ID = cliLoginRouteId('qwen');

/**
 * Разрешение делегата: Qwen Code на своём входе, любая модель, роль «механика»; делегат идёт на
 * модель по умолчанию CLI. Запись с закреплённой моделью — `QWEN_MECHANICAL_PINNED`.
 */
export const QWEN_MECHANICAL = { adapter: 'qwen', roles: ['mechanical'] } as const;
/** Запись с закреплённой моделью: набор запуска держит её своей тройкой с ролью (P199). */
export const QWEN_MECHANICAL_PINNED = {
  adapter: 'qwen',
  model: DELEGATE_MODEL,
  roles: ['mechanical'],
} as const;
/** Имя модели в запросе заглушки, когда запись делегата модель не закрепляет. */
export const DELEGATE_WIRE_MODEL = 'cli-default';

/** Набор запуска настоящим судом уровней: `delegation` как его записал человек (уровень 2). */
export function launchSet(
  delegation: unknown,
  narrowings: readonly RouteNarrowing[] = [],
): AllowedSetResolution {
  const got = launchRouteResolution({
    adapters: createAdapterRegistry(),
    routes: LAUNCH_ROUTES,
    delegation: delegationSchema.parse(delegation),
    narrowings,
  });
  if (got === null) throw new Error('lanes: no CLI login in the launch registry');
  return got;
}

/** Тройки набора запуска; отказ суда — ошибка стенда. */
export function launchTriples(
  delegation: unknown,
  narrowings: readonly RouteNarrowing[] = [],
): NonNullable<Script['routes']> {
  const got = launchSet(delegation, narrowings);
  if (got.kind !== 'set') throw new Error(`lanes: launch set refused: ${got.reasons.join('; ')}`);
  return got.allowedRoutes;
}

/** Раздел ведущего уровня 2: машина (`defaults`) и проект (`projects.r1`). */
export { leadOn };

export interface LaneSetup {
  routes: NonNullable<Script['routes']>;
  lead?: LeadSection;
  windows?: WindowBook;
  plan?: DelegationPlan;
  post?: Script['post'];
  scenario?: Scenario;
  /** Текст задачи (`request.md`). */
  request?: string;
  /** Секреты окружения сеанса: бриф прячет их по значению (проводка контекста включается). */
  known?: readonly string[];
  /** Секция брифа шага, которую даёт крючок теста (вместо зоны A стенда); по умолчанию нет. */
  briefTask?: string;
  hooks?: ConductorHooks[];
  /** Условие конца ожидания (по умолчанию — задача кончена); не наступило к `untilMs` — `until` бросает. */
  until?: (t: LiveTask) => boolean;
  untilMs?: number;
  /** Мс покоя после условия: лишний запрос к заглушке успеет прийти. */
  settleMs?: number;
  checkCovered?: boolean;
  unitPaths?: string[];
  timeoutMs?: number;
  /** Роль единицы: по умолчанию механика (путь договора); `implement` — единица идёт под жребий пробы. */
  unitRole?: 'mechanical' | 'implement';
  /** Настоящий жребий пробы понижения; по умолчанию дорожки держат единицу на потолке (`no-probe.ts`). */
  probe?: boolean;
}

export interface LaneRun extends DelegationRun {
  book: WindowBook;
}

export async function runLane(setup: LaneSetup): Promise<LaneRun> {
  const stub = await startDelegationStub({
    models: [DELEGATE_MODEL, DELEGATE_WIRE_MODEL, 'opus'],
    ...(setup.plan ? { plan: setup.plan } : {}),
    usage: {
      [DELEGATE_MODEL]: { input: 400, output: 100 },
      [DELEGATE_WIRE_MODEL]: { input: 400, output: 100 },
      opus: { input: 2000, output: 500 },
    },
  });
  // Брошенный прогон не оставляет сервер заглушки живым (F-259).
  try {
    return await runLaneOnStub(setup, stub);
  } catch (error) {
    await stub.close();
    throw error;
  }
}

async function runLaneOnStub(setup: LaneSetup, stub: DelegationStub): Promise<LaneRun> {
  const repo = pieceRepo(false);
  const faults: string[] = [];
  const adapters: Record<string, CliAdapter> = {
    claude: createClaudeAdapter(),
    qwen: createQwenAdapter(),
  };
  const kinds: Record<string, string> = {};
  // Один объект порту и ответу: что порт запишет, тест увидит (F-141).
  const bindings: Record<string, EndpointBinding> = {};
  const book = setup.windows ?? new WindowBook();
  const known = setup.known ?? [];
  const built = createRunEconomy({
    windows: book,
    now: () => 1_000,
    ladders: LADDERS,
    capabilities: capabilitiesOf({ all: () => Object.values(adapters) }),
    routeCapabilities: {},
    facts: {
      leadSection: () => setup.lead ?? leadOn(),
      checkRegistry: () => ({ value: STAND_REGISTRY }),
    } as RoutingFactsDeps & DelegationFactsDeps,
    ...(known.length > 0
      ? { context: createContextWiring({ homeRoot: tempDir('lane-ctx-') }), known: () => known }
      : {}),
  });
  // Без жребия пробы понижения, как у `runDelegation` (F-166): рука единицы — потолок, пока тест о
  // самой пробе не просит `probe: true`.
  const economy = setup.probe ? built : withoutProbe(built);
  let current: Stand | null = null;
  const script: Script = {
    journalSessions: true,
    modelCeiling: 'opus',
    lead: { profile: 'balanced', class: 'S' },
    defaultAdapter: 'claude',
    routes: setup.routes,
    unitRole: setup.unitRole ?? 'mechanical',
    unitPaths: setup.unitPaths ?? [PIECE],
    repos: [{ repoKey: 'r1', path: repo, baseRef: 'main' }],
    copyDirOf: () => repo,
    before: (task) => {
      classifyLine(task, setup.checkCovered ?? true, 'S');
      planLines(task, setup.unitPaths ?? [PIECE], 'unit-tests');
    },
    economy,
    ...(setup.request === undefined ? {} : { request: setup.request }),
    ...(setup.post ? { post: setup.post } : {}),
    portOf: (s): FakePort =>
      new StubModelPort(s, {
        url: stub.url,
        adapters,
        bindings,
        kinds,
        copyDir: repo,
        edits: { 'work:0': { [PIECE]: 'export const a = 2;\n' } },
        timeoutMs: setup.timeoutMs ?? 2_000,
        faults,
      }),
  };
  const taskSection: ConductorHooks[] =
    setup.briefTask === undefined
      ? []
      : [
          {
            preStep: async (s) => ({
              verdict: { ok: true },
              sections: [{ id: 'task', text: setup.briefTask as string, from: `lane:${s.def.id}` }],
            }),
          },
        ];
  const s = await stand(setup.scenario ?? delegationScenario(), script, [
    ...wiringHooks(() => (current as Stand).task, tempDir('lane-home-'), null),
    ...taskSection,
    ...(setup.hooks ?? []),
  ]);
  current = s;
  await runThenStop(s, faults, async () => {
    await awaitEnd(
      s,
      faults,
      setup.until ?? ((t) => t.state.task === 'done' || t.state.task === 'failed'),
      setup.untilMs ?? 15_000,
    );
    if (setup.settleMs) await new Promise((r) => setTimeout(r, setup.settleMs));
  });
  return {
    stand: s,
    stub,
    repo,
    bindings,
    kinds,
    book,
    lines: () => readJournalLines(s.dir, s.taskId).lines,
  };
}
