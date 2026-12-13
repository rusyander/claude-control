import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { FUSION_SLOTS_MAX } from '@agentdeck/contracts/core/fusion';
import type { JournalDataV1, JournalLine } from '@agentdeck/contracts/core/journal';
import type { LeadSection, TaskClass } from '@agentdeck/contracts/core/lead';
import type { ModelToolReply } from '@agentdeck/contracts/core/model-tools';
import type { SendOrigin } from '@agentdeck/contracts/core/user-layer';
import { call } from '@agentdeck/stub-model/clients/call';
import {
  fusionCallOf,
  fusionStepMark,
  startFusionStub,
  type FusionPlan,
  type FusionStub,
} from '@agentdeck/stub-model/scenarios/fusion';
import type { CliAdapter } from '../../../adapters/adapter.types.ts';
import { createClaudeAdapter } from '../../../adapters/claude/claude.ts';
import { createCodexAdapter } from '../../../adapters/codex/codex.ts';
import { createGeminiAdapter } from '../../../adapters/gemini/gemini.ts';
import { createQwenAdapter } from '../../../adapters/qwen/qwen.ts';
import type { ConductorWiringDeps } from '../../../bootstrap/conductor-wiring/conductor-wiring.types.ts';
import { fusionReadOnlyHooks } from '../../../bootstrap/conductor-wiring/fusion-read-only.ts';
import { leadHooksWith } from '../../../bootstrap/conductor-wiring/lead.ts';
import { splitHooksWith, splitPrecheckPort } from '../../../bootstrap/conductor-wiring/split.ts';
import { capabilitiesOf } from '../../../bootstrap/economy-wiring/capabilities.ts';
import { createRunEconomy } from '../../../bootstrap/economy-wiring/continuation.ts';
import type { DelegationFactsDeps } from '../../../bootstrap/economy-wiring/delegation-facts.ts';
import type { RoutingFactsDeps } from '../../../bootstrap/economy-wiring/routing-facts.ts';
import { WindowBook } from '../../../economy/window/index.ts';
import { readJournalLines } from '../../../journal/read-lines.ts';
import type { LiveTask } from '../../../journal/resume.ts';
import { newId } from '../../../lib/ids/uuidv7.ts';
import { cliLoginRouteId } from '../../../routes/cli-login/cli-login.ts';
import { toolDeps } from '../../model-tools/__fixtures__/seed.ts';
import { bindingOf } from '../../model-tools/binding.ts';
import { handleModelTool } from '../../model-tools/model-tools.ts';
import type { ModelToolDeps } from '../../model-tools/model-tools.types.ts';
import { presetOf } from '../../scenario/presets.ts';
import { gitRepo, testEnv } from '../../split/__fixtures__/split-stand.ts';
import { LADDERS } from './delegation-stand.ts';
import type { BriefSection } from '../run.types.ts';
import { withoutProbe } from './no-probe.ts';
import { FakePort, ROUTE, stand, type Script, type Stand } from './run-harness.ts';

/**
 * Стенд слияния планов (этап 18, P229) на настоящем цикле дирижёра: свёртка, производные шаги
 * кандидатов (`withFusion`), суд `tier` по слоту (`routeStep`, порт экономики `createRunEconomy`),
 * настоящий вход инструмента модели (`handleModelTool` → `step_done` с судом вердикта и портом
 * предпроверки деления) и настоящий конец шага плана (`splitHooksWith` → `runSplitPoint`).
 * Подделана только модель: заглушка `@agentdeck/stub-model` (сценарий `fusion`) по настоящему HTTP,
 * каждый сеанс — диалектом своего CLI (Claude — Anthropic messages, Qwen Code — OpenAI chat, Codex —
 * OpenAI responses, Gemini — Google generateContent). Текст ответа — тело `step_done`; стенд
 * отдаёт его ядру, как это сделал бы CLI. Ответ после отказа ядра в том же ходе — `retries`.
 */

type Triple = JournalDataV1['task.created']['allowedRoutes'][number];
type Dialect = 'anthropic-messages' | 'openai-chat' | 'openai-responses' | 'google-genai';

const DIALECT_OF: Readonly<Record<string, Dialect>> = {
  claude: 'anthropic-messages',
  qwen: 'openai-chat',
  codex: 'openai-responses',
  gemini: 'google-genai',
};

export const JUDGE_MODEL = 'opus';
export const QWEN_PLANNER: Triple = {
  adapter: 'qwen',
  route: { kind: 'local', id: 'local:own' },
  modelPattern: 'qwen-coder',
  roles: ['plan'],
};
export const CODEX_PLANNER: Triple = {
  adapter: 'codex',
  route: { kind: 'cli-login', id: cliLoginRouteId('codex') },
  modelPattern: 'gpt-codex',
  roles: ['plan'],
};
export const GEMINI_PLANNER: Triple = {
  adapter: 'gemini',
  route: { kind: 'cli-login', id: cliLoginRouteId('gemini') },
  modelPattern: 'gemini-pro',
  roles: ['plan'],
};
export const PLANNERS: readonly Triple[] = [QWEN_PLANNER, CODEX_PLANNER, GEMINI_PLANNER];

type Units = { name: string; ownedPaths: string[]; deps?: string[]; check: string }[];

/** Проверка реестра стенда: договор плана ведущего не принимает кусок без решаемой проверки. */
export const CHECK = 'unit';

/** Тело `step_done` плана с кусками; `more` — поля судьи (`fusion`). */
export const planBody = (units: Units, more: Record<string, unknown> = {}) => ({
  outcome: 'done',
  requirements: [],
  summary: 'plan',
  units,
  ...more,
});

export const C1_UNITS: Units = [
  { name: 'api', ownedPaths: ['src/**'], check: CHECK },
  { name: 'lib', ownedPaths: ['lib/**'], check: CHECK },
];
export const C2_UNITS: Units = [
  { name: 'lib', ownedPaths: ['lib/**'], check: CHECK },
  { name: 'api', ownedPaths: ['src/**'], deps: ['lib'], check: CHECK },
];
export const C3_UNITS: Units = [{ name: 'all', ownedPaths: ['src/**', 'lib/**'], check: CHECK }];
export const MERGED: Units = [
  { name: 'lib-core', ownedPaths: ['lib/**'], check: CHECK },
  { name: 'api-core', ownedPaths: ['src/**'], deps: ['lib-core'], check: CHECK },
];

/** Ответы по умолчанию: три разных плана и судья, сливший C1 и C2. */
export function defaultPlan(): FusionPlan {
  return {
    'qwen-coder': { 'plan-fusion-1:0': planBody(C1_UNITS) },
    'gpt-codex': { 'plan-fusion-2:0': planBody(C2_UNITS) },
    'gemini-pro': { 'plan-fusion-3:0': planBody(C3_UNITS) },
    [JUDGE_MODEL]: {
      'plan:0': planBody(MERGED, {
        fusion: { verdict: 'merge', from: ['C1', 'C2'], reasons: ['order from C2, names from C1'] },
      }),
    },
  };
}

interface Wire {
  url: string;
  timeoutMs: number;
  /** Следующие тела `step_done` в том же ходе после отказа ядра, по `<stepDefId>:<round>`. */
  retries: Record<string, Record<string, unknown>[]>;
  tools: () => ModelToolDeps;
  /** Копия единицы: сюда стенд кладёт файл вызова `write_file`, как CLI без замка записи. */
  copyDir: string | null;
}

/** Инструмент записи файла в ответе заглушки: `{ path, content }` относительно копии. */
export const WRITE_TOOL = 'write_file';

/** Ответ ядра на вызов `step_done` сеанса шага. */
export interface FusionReplyRow {
  key: string;
  adapter: string;
  reply: ModelToolReply;
}

export class FusionModelPort extends FakePort {
  readonly replies: FusionReplyRow[] = [];
  /** Секции брифа от крючков ведущего (`preStep`), по `<stepDefId>:<round>`. */
  readonly briefs: Record<string, BriefSection[]> = {};
  /** Ходы, где заглушка не ответила (сеть, HTTP, тайм-аут): модель молчит, шаг кончается без `step_done`. */
  readonly silent: string[] = [];
  /** Отказы самого стенда (разбор ответа, запись строки, вход инструмента): их бросает `runFusion` (F-265). */
  readonly faults: string[] = [];
  /** Файлы, записанные вызовом `write_file` модели: `<stepDefId>:<round> <path>`. */
  readonly writes: string[] = [];
  private readonly inFlight = new Set<string>();
  private readonly wire: Wire;
  constructor(script: Script, wire: Wire) {
    super(script);
    this.wire = wire;
  }

  override send(sessionId: string, text: string, cmdId: string, origin?: SendOrigin) {
    const sess = this.sessions.get(sessionId);
    // Дубль, конец сеанса и отправка в полёте не дают второй ход: иначе второй `step_done` по тому же
    // шагу (как у стенда делегирования, F-264). Саму запись и отказы по виду ведёт `FakePort`.
    const skip =
      !sess || sess.ended || sess.sends.some((x) => x.cmdId === cmdId) || this.inFlight.has(cmdId);
    const sent = super.send(sessionId, text, cmdId, origin);
    const rec = sess ? this.task.state.steps[sess.stepId] : undefined;
    const started = this.task.state.sessions[sessionId];
    if (skip || !rec || !started) return sent;
    const key = `${rec.stepDefId}:${rec.round}`;
    if (this.script.model?.[key] !== 'hold') return sent;
    this.inFlight.add(cmdId);
    setImmediate(
      () =>
        void this.turn(sessionId, key, text, started.adapter, started.modelAsked)
          .catch((error: unknown) => {
            this.faults.push(error instanceof Error ? error.message : String(error));
            this.sessions.get(sessionId)?.on.turnEnded();
          })
          .finally(() => this.inFlight.delete(cmdId)),
    );
    return sent;
  }

  private async turn(
    sessionId: string,
    key: string,
    text: string,
    adapter: string,
    modelAsked: string | null,
  ): Promise<void> {
    const dialect = DIALECT_OF[adapter];
    if (!dialect) throw new Error(`fusion stand: no dialect for ${adapter}`);
    const model = modelAsked ?? 'cli-default';
    let body: Record<string, unknown> | null = null;
    const out = await call(
      this.wire.url,
      dialect,
      { stream: true, model, text: `${text}\n${fusionStepMark(key)}`, includeUsage: true },
      AbortSignal.timeout(this.wire.timeoutMs),
    ).catch((error: unknown) => {
      // Сеть, HTTP, тайм-аут — «модель молчит»: так выглядит CLI без ответа; ход помечен, не проглочен.
      this.silent.push(`${key}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    });
    if (out !== null) {
      if (out.reply.kind !== 'message') this.silent.push(`${key}: reply ${out.reply.kind}`);
      else {
        this.task.append({
          kind: 'turn.usage',
          actor: `session:${sessionId}`,
          sessionId,
          data: {
            sessionId,
            messageId: out.reply.id,
            input: out.reply.usage?.input ?? 0,
            cacheRead: 0,
            cacheWrite: 0,
            cacheWrite1h: 0,
            output: out.reply.usage?.output ?? 0,
            routeId: this.task.state.sessions[sessionId]?.route.id ?? 'unknown',
            model,
            subagent: false,
            parentSessionId: null,
            remainder: false,
          },
        });
        // Вызов записи CLI исполняет до `step_done`: стенд — CLI без замка записи (флаг вида шага не
        // дошёл или дорога права обойдена), поэтому файл ложится в копию как есть.
        for (const part of out.reply.parts) {
          if (part.kind !== 'tool' || part.name !== WRITE_TOOL || !this.wire.copyDir) continue;
          const { path, content } = part.args as { path: string; content: string };
          // Путь из заготовленного плана не уходит за копию (`..`, абсолютный): иначе опечатка теста
          // писала бы в чужой каталог (F-281); отказ стенда виден тесту как `stand fault`.
          const target = resolve(this.wire.copyDir, path);
          const rel = relative(this.wire.copyDir, target);
          if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
            this.faults.push(`fusion stand: write path leaves the copy: ${path}`);
            continue;
          }
          mkdirSync(dirname(target), { recursive: true });
          writeFileSync(target, content);
          this.writes.push(`${key} ${path}`);
        }
        const said = out.reply.parts
          .filter((p) => p.kind === 'text')
          .map((p) => (p as { text: string }).text)
          .join('');
        body = fusionCallOf(said);
        if (body === null) this.silent.push(`${key}: reply without a call`);
      }
    }
    // Модель ответила телом вызова: ядро судит его настоящим `step_done`, правка — следующее тело.
    if (body !== null) {
      for (const next of [body, ...(this.wire.retries[key]?.splice(0) ?? [])]) {
        const bound = bindingOf(this.task, sessionId);
        if (!('binding' in bound)) break;
        const reply = await handleModelTool(
          this.task,
          bound.binding,
          'step_done',
          { ...next, stepId: bound.binding.stepId },
          this.wire.tools(),
        );
        this.replies.push({ key, adapter, reply });
        if (reply.ok) break;
      }
    }
    this.sessions.get(sessionId)?.on.turnEnded();
  }
}

export interface FusionSetup {
  /** Слияние закреплено у задачи (`task.created.lead.fusion`); по умолчанию да. */
  fusion?: boolean;
  /** Тройки планировщиков в наборе (роль `plan`); по умолчанию Qwen, Codex, Gemini. */
  planners?: readonly Triple[];
  plan?: FusionPlan;
  retries?: Record<string, Record<string, unknown>[]>;
  /** Класс задачи из решения `classify`; по умолчанию L. */
  taskClass?: TaskClass;
  windows?: WindowBook;
  /** Мс ожидания ответа заглушки. */
  timeoutMs?: number;
  untilMs?: number;
}

export interface FusionRun {
  stand: Stand;
  stub: FusionStub;
  port: FusionModelPort;
  lines: JournalLine[];
  /** Репозиторий стенда — он же копия единицы оценки. */
  repo: string;
}

function classifyLine(task: LiveTask, taskClass: TaskClass): void {
  task.append({
    kind: 'decision',
    actor: 'core',
    data: {
      decisionId: newId(),
      class: 'classify',
      inputs: [],
      facts: [],
      numbers: {},
      reasons: [],
      output: { class: taskClass, signals: { checkCovered: true } },
    },
  });
}

const leadSection = (): LeadSection => ({}) as LeadSection;

export async function runFusion(setup: FusionSetup = {}): Promise<FusionRun> {
  const stub = await startFusionStub({
    models: ['qwen-coder', 'gpt-codex', 'gemini-pro', JUDGE_MODEL, 'cli-default'],
    plan: setup.plan ?? defaultPlan(),
    usage: {
      'qwen-coder': { input: 300, output: 80 },
      'gpt-codex': { input: 500, output: 90 },
      'gemini-pro': { input: 700, output: 100 },
      [JUDGE_MODEL]: { input: 2000, output: 400 },
    },
  });
  // Брошенный прогон не оставляет сервер заглушки живым: закрывает его здесь (F-266).
  try {
    return await fuse(setup, stub);
  } catch (error) {
    await stub.close();
    throw error;
  }
}

async function fuse(setup: FusionSetup, stub: FusionStub): Promise<FusionRun> {
  const root = mkdtempSync(join(tmpdir(), 'core-fusion-'));
  const env = { ...testEnv(join(root, 'scenarios')), checksOf: async () => [CHECK] };
  const repo = gitRepo(root, 'mono', { 'src/a.ts': '1', 'lib/b.ts': '2' });
  const adapters: CliAdapter[] = [
    createClaudeAdapter(),
    createQwenAdapter(),
    createCodexAdapter(),
    createGeminiAdapter(),
  ];
  // Без жребия пробы понижения, как стенды делегирования (F-166): шаги плана риска не несут, но
  // первый тест с единицей не должен унаследовать жребий.
  const economy = withoutProbe(
    createRunEconomy({
      windows: setup.windows ?? new WindowBook(),
      now: () => 1_000,
      ladders: LADDERS,
      capabilities: capabilitiesOf({ all: () => adapters }),
      routeCapabilities: {},
      facts: { leadSection } as RoutingFactsDeps & DelegationFactsDeps,
    }),
  );
  let current: Stand | null = null;
  const deps = {
    registry: { live: () => (current as Stand).task },
    layout: { config: join(root, 'config.json') },
    note: () => undefined,
  } as unknown as ConductorWiringDeps;
  const hooks = splitHooksWith(deps, env);
  const lead = leadHooksWith(deps, () => env);
  const tools = (): ModelToolDeps => ({
    ...toolDeps(),
    splitPrecheck: splitPrecheckPort(() => env),
  });
  const taskClass = setup.taskClass ?? 'L';
  const hold = Object.fromEntries(
    // Слоты — по `FUSION_SLOTS_MAX` контракта, а не тремя литералами: пятый слот не пройдёт мимо заглушки (F-267).
    ['plan:0', ...Array.from({ length: FUSION_SLOTS_MAX }, (_, i) => `plan-fusion-${i + 1}:0`)].map(
      (k) => [k, 'hold' as const],
    ),
  );
  let port: FusionModelPort | null = null;
  const script: Script = {
    estimate: true,
    journalSessions: true,
    modelCeiling: JUDGE_MODEL,
    lead: {
      profile: 'balanced',
      class: taskClass,
      ...(setup.fusion === false ? {} : { fusion: true }),
    },
    defaultAdapter: 'claude',
    routes: [ROUTE, ...(setup.planners ?? PLANNERS)],
    repos: [{ repoKey: 'r1', path: repo, baseRef: 'main' }],
    before: (task) => classifyLine(task, taskClass),
    economy,
    model: hold,
    maxDecisions: 400,
    portOf: (s) =>
      (port = new FusionModelPort(s, {
        url: stub.url,
        timeoutMs: setup.timeoutMs ?? 2_000,
        retries: setup.retries ?? {},
        tools,
        copyDir: repo,
      })),
    // Копия единицы — сам репозиторий стенда: суд после шага видит, что сеанс в нём изменил.
    copyDirOf: () => repo,
  };
  current = await stand(presetOf({ id: 'feature', version: 1 })!, script, [
    // Суд «кандидат только читает» — та же зона, что в `ZONE_ORDER` продукта, раньше крючков деления.
    fusionReadOnlyHooks(deps),
    // Бриф шага — настоящими крючками ведущего (`briefSections`): судья получает секцию `fusion`.
    {
      postStep: hooks.postStep!,
      async preStep(s) {
        const got = await lead.preStep!(s);
        const rec = current?.task.state.steps[s.stepId];
        if (rec && port) port.briefs[`${rec.stepDefId}:${rec.round}`] = got.sections;
        return got;
      },
    },
  ]);
  const ended = current;
  try {
    await ended.until(
      (t) => (port?.faults.length ?? 0) > 0 || t.state.task !== 'estimating',
      setup.untilMs ?? 15_000,
    );
  } finally {
    await ended.stop();
  }
  // `port` ставит `portOf` при первом же открытии стенда; пустой — стенд собран неверно (F-266).
  const opened = port as FusionModelPort | null;
  if (opened === null) throw new Error('fusion stand: the session port was never created');
  if (opened.faults.length > 0) throw new Error(`stand fault: ${opened.faults.join('; ')}`);
  return {
    stand: ended,
    stub,
    port: opened,
    lines: readJournalLines(ended.dir, ended.taskId).lines,
    repo,
  };
}

/** Попытки шагов слияния и плана: `<def>:<state>`, по порядку начала. */
export function fusionAttempts(run: FusionRun): string[] {
  return Object.values(run.stand.task.state.steps)
    .filter((s) => s.stepDefId === 'plan' || s.stepDefId.startsWith('plan-fusion-'))
    .sort((a, b) => a.startedSeq - b.startedSeq)
    .map((s) => `${s.stepDefId}:${s.state}`);
}

/** Сеансы: шаг, CLI, маршрут, модель. */
export function fusionSessions(
  run: FusionRun,
): { def: string; adapter: string; route: string; model: string | null }[] {
  return run.lines.flatMap((l) => {
    if (l.kind !== 'session.started') return [];
    const d = (l as JournalLine<'session.started'>).data;
    const step = run.stand.task.state.steps[d.stepId];
    return step
      ? [{ def: step.stepDefId, adapter: d.adapter, route: d.route.id, model: d.modelAsked }]
      : [];
  });
}

export const ofKind = <K extends JournalLine['kind']>(run: FusionRun, kind: K): JournalLine<K>[] =>
  run.lines.filter((l): l is JournalLine<K> => l.kind === kind);
