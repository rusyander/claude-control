import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { UserLayerInventory } from '@agentdeck/contracts/core/user-layer';
import { describe, expect, it } from 'vitest';
import { claudeRunFacts } from '@agentdeck/providers/claude';
import { tierLadderOf } from '@agentdeck/providers/ladder';
import type { CliAdapter, PermissionAsk } from '../../adapters/adapter.types.ts';
import { mapClaudePermission } from '../../adapters/claude/permission.ts';
import { createClaudeAdapter } from '../../adapters/claude/claude.ts';
import { SdkNormaliser } from '../../adapters/sdk-stream/normalise.ts';
import { seedSession } from '../../conductor/model-tools/__fixtures__/seed.ts';
import { createEconomyWiring } from '../economy-wiring/index.ts';
import { CREATED, openFresh, tempDir } from '../../journal/__fixtures__/journal-harness.ts';
import { layoutOf } from '../../platform/core-home.ts';
import { decidePermit } from '../../policy/permit/permit.ts';
import { createSessionRoad } from './road.ts';
import type { RoadStart } from './road.types.ts';

/**
 * Факты слоя в контексте права настоящей дорогой сессии (06:115, 06:124, G5): режим навыков —
 * из запуска шага, подагенты — из `caps.subagentHooks` переходника, модель определения — из описи
 * слоя сеанса. До этапа 7 дорога этих полей не ставила, и навык с подагентом отказывались всегда.
 */

const INVENTORY: UserLayerInventory = {
  cli: 'claude',
  hash: 'h1',
  sources: [],
  hooks: [],
  skills: [],
  agents: [
    { name: 'big', model: 'opus', path: '/a/big.md' },
    { name: 'plain', model: null, path: '/a/plain.md' },
    // Определение человека с именем встроенного `Plan` (у того `inherit`) — строки модели нет.
    { name: 'Plan', model: null, path: '/a/Plan.md' },
    // Агент набора панели: закреплён на ступени (`model: sonnet`), не на `inherit` (F-36).
    { name: 'lane-high', model: 'sonnet', path: '/a/lane-high.md' },
  ],
  unread: [],
};

const skill: PermissionAsk = {
  action: 'skill',
  target: 'review',
  tool: 'Skill',
  display: 'Skill review',
};
const agent = (target: string, model: string | null = null): PermissionAsk => ({
  action: 'subagent',
  target,
  model,
  tool: 'Agent',
  display: `Agent ${target}`,
});

async function stand(opts: {
  skills: 'on' | 'off';
  subagentHooks: boolean | null;
  /** Задача под ведением (`task.created.lead`, этап 11) и вид шага сеанса; по умолчанию — нет и work. */
  lead?: boolean;
  stepKind?: string;
  /** Лестница настоящего переходника Claude (факты запуска); нет — лестницы нет. */
  ladder?: boolean;
  /** Модель сеанса (`start.model`); нет — модель CLI по умолчанию. */
  model?: string;
  /** Пин сеанса (дом CLI) и настоящее чтение окружения модели подагента Claude (D1). */
  pin?: Record<string, string>;
  subagentEnv?: boolean;
  /** Вид маршрута сеанса в реестре дороги (F-36); нет — маршрута в реестре нет. */
  routeKind?: 'local' | 'gateway' | 'api-key';
  /** Потолок задачи (`task.created.modelCeiling`); нет — не назван. */
  ceiling?: string;
}) {
  const home = tempDir('core-home-');
  const { task } = await openFresh();
  const stepKind = opts.stepKind ?? 'work';
  task.append({
    kind: 'task.created',
    actor: 'core',
    data: {
      ...CREATED,
      repos: [{ repoKey: 'r1', path: tempDir('src-'), baseRef: 'main' }],
      ...(opts.lead ? { lead: { profile: 'balanced' as const } } : {}),
      ...(opts.ceiling ? { modelCeiling: opts.ceiling } : {}),
    },
  });
  const seeded = seedSession(task, { stepKind });
  const reads: boolean[] = [];
  const ladder = opts.ladder ? tierLadderOf(claudeRunFacts) : undefined;
  // Окружение модели подагента и встроенные агенты — поля настоящего переходника Claude.
  const claude = createClaudeAdapter();
  const adapter = {
    id: 'claude',
    ...(ladder ? { ladder } : {}),
    caps: { subagentHooks: opts.subagentHooks },
    readLayer: () => ({ dirs: [], credentials: [] }),
    ...(opts.subagentEnv
      ? {
          subagentModelEnv: claude.subagentModelEnv,
          builtInAgentModels: claude.builtInAgentModels,
        }
      : {}),
    aliasedRungs: claude.aliasedRungs,
    inventory: (_pin: Record<string, string>, _cwd: string, repoLayer: boolean) => {
      reads.push(repoLayer);
      return INVENTORY;
    },
  } as unknown as CliAdapter;
  const routeId = `${opts.routeKind ?? 'none'}:r`;
  const road = createSessionRoad({
    layout: layoutOf(home),
    adapters: { get: (id: string) => (id === 'claude' ? adapter : undefined) },
    routes: {
      get: (id: string) =>
        opts.routeKind && id === routeId ? { id, kind: opts.routeKind } : undefined,
    },
  } as never);
  const start = {
    task,
    stepId: seeded.stepId,
    stepKind,
    sessionId: seeded.sessionId,
    adapterId: 'claude',
    routeId,
    model: opts.model ?? null,
    cwd: tempDir('copy-'),
    dir: tempDir('session-'),
    deny: { paths: [], commands: [], mcpTools: [], tools: [] },
    layer: { hooks: 'on', skills: opts.skills },
    pin: opts.pin ?? {},
  } as unknown as RoadStart;
  const binding = {
    taskId: task.taskId,
    sessionId: seeded.sessionId,
    stepId: seeded.stepId,
    unitId: seeded.unitId,
    stepKind,
  };
  return { road, start, reads, sessionId: seeded.sessionId, task, binding };
}

/**
 * Первое сообщение сеанса, как его пишет Claude Code (`--include-partial-messages`): `system/init`
 * с моделью, `message_start` с именем модели, `message_stop` — через НАСТОЯЩИЙ разбор потока в кран
 * экономики, который пишет `modelServed` в журнал (P119). Никакой подстановки имени в свёртку.
 */
function cliReports(s: Awaited<ReturnType<typeof stand>>, model: string): void {
  const n = new SdkNormaliser({ echo: false, mapPermission: mapClaudePermission });
  n.expect('c1', 'u1');
  const lines = [
    { type: 'system', subtype: 'init', session_id: 'conv-1', model, tools: [], mcp_servers: [] },
    {
      type: 'stream_event',
      event: { type: 'message_start', message: { id: 'm1', model, usage: { input_tokens: 5 } } },
    },
    { type: 'stream_event', api_message_id: 'm1', event: { type: 'message_stop' } },
  ];
  const tap = createEconomyWiring();
  for (const event of lines.flatMap((o) => n.push(JSON.stringify(o))))
    tap.onEvent(s.task, s.binding, event);
}

describe('session road: user layer facts in the permit context', () => {
  it('skills follow the step launch mode: on allows a Skill call, off denies it as skills-off', async () => {
    const on = await stand({ skills: 'on', subagentHooks: true });
    expect(decidePermit(skill, on.road.contextFor(on.start), 'work')).toMatchObject({
      allow: true,
    });
    const off = await stand({ skills: 'off', subagentHooks: true });
    expect(decidePermit(skill, off.road.contextFor(off.start), 'work')).toMatchObject({
      allow: false,
      code: 'skills-off',
    });
  });

  it('subagents run only where the adapter proved core hooks hold inside them', async () => {
    const proven = await stand({ skills: 'on', subagentHooks: true });
    expect(
      decidePermit(agent('plain'), proven.road.contextFor(proven.start), 'work'),
    ).toMatchObject({
      allow: true,
    });
    const unproven = await stand({ skills: 'on', subagentHooks: null });
    expect(
      decidePermit(agent('plain'), unproven.road.contextFor(unproven.start), 'work'),
    ).toMatchObject({ allow: false, code: 'subagent-unproven' });
  });

  it('a definition model from the session inventory is judged, not waved through as the session model', async () => {
    const s = await stand({ skills: 'on', subagentHooks: true });
    const ctx = s.road.contextFor(s.start);
    const big = decidePermit(agent('big'), ctx, 'work');
    expect(big).toMatchObject({ allow: false, code: 'subagent-model-unknown' });
    expect(big.reason).toContain('definition big');
    // Опись прочитана лениво, один раз, со слоем репозитория: строки старта со слоем у сеанса нет.
    decidePermit(agent('big'), ctx, 'work');
    expect(s.reads).toEqual([true]);
    expect(s.road.layerInventory(s.sessionId)?.hash).toBe('h1');
  });

  it('a unit session of a lead-routed task calls no subagent (lead-worker); its chat and a task without lead still may', async () => {
    const worker = await stand({ skills: 'on', subagentHooks: true, lead: true });
    const denied = decidePermit(agent('plain'), worker.road.contextFor(worker.start), 'work');
    expect(denied).toMatchObject({ allow: false, code: 'lead-worker' });
    expect(denied.reason).toContain('subagent plain');
    // Суд по типизированному действию: у другого CLI инструмент зовётся иначе — отказ тот же.
    const renamed = { ...agent('plain'), tool: 'spawn_agent', display: 'spawn_agent plain' };
    expect(decidePermit(renamed, worker.road.contextFor(worker.start), 'work')).toMatchObject({
      allow: false,
      code: 'lead-worker',
    });
    // Навык — не подагент: правило его не трогает.
    expect(decidePermit(skill, worker.road.contextFor(worker.start), 'work')).toMatchObject({
      allow: true,
    });
    const chat = await stand({
      skills: 'on',
      subagentHooks: true,
      lead: true,
      stepKind: 'chat',
    });
    expect(decidePermit(agent('plain'), chat.road.contextFor(chat.start), 'chat')).toMatchObject({
      allow: true,
    });
    // Шаг ревью задачи под ведением зовёт дорожки режима ревью: он не исполнитель ведущего.
    const review = await stand({
      skills: 'on',
      subagentHooks: true,
      lead: true,
      stepKind: 'review',
    });
    expect(
      decidePermit(agent('plain'), review.road.contextFor(review.start), 'review'),
    ).toMatchObject({ allow: true });
    const plain = await stand({ skills: 'on', subagentHooks: true });
    expect(decidePermit(agent('plain'), plain.road.contextFor(plain.start), 'work')).toMatchObject({
      allow: true,
    });
  });
});

describe('session road: the session env model of a subagent without a model (D1)', () => {
  it('CLAUDE_CODE_SUBAGENT_MODEL from the user settings is ranked against the ceiling, read at each judgement', async () => {
    const cfg = tempDir('cfg-');
    const settings = (env: Record<string, string>) =>
      writeFileSync(join(cfg, 'settings.json'), JSON.stringify({ env }));
    settings({ CLAUDE_CODE_SUBAGENT_MODEL: 'opus' });
    const s = await stand({
      skills: 'on',
      subagentHooks: true,
      ladder: true,
      model: 'sonnet',
      pin: { CLAUDE_CONFIG_DIR: cfg },
      subagentEnv: true,
    });
    const ctx = s.road.contextFor(s.start);
    const source = `CLAUDE_CODE_SUBAGENT_MODEL from user settings ${join(cfg, 'settings.json')}`;
    expect(decidePermit(agent('plain'), ctx, 'work')).toEqual({
      allow: false,
      code: 'model-above-ceiling',
      reason: `subagent plain: env ${source} model opus is above the task ceiling`,
      humanPoint: null,
    });
    settings({ CLAUDE_CODE_SUBAGENT_MODEL: 'haiku' });
    expect(decidePermit(agent('general-purpose'), ctx, 'work')).toEqual({
      allow: true,
      signal: null,
      reason: `subagent general-purpose: env ${source} model haiku within the ceiling`,
    });
    settings({});
    expect(decidePermit(agent('plain'), ctx, 'work')).toMatchObject({
      allow: true,
      reason: 'subagent plain: inherits the session model',
    });
  });

  it('a built-in agent is judged by its own model line: inherit beats the env, a named model is ranked, a user definition of that name wins', async () => {
    const cfg = tempDir('cfg-');
    const file = join(cfg, 'settings.json');
    const settings = (env: Record<string, string>) => writeFileSync(file, JSON.stringify({ env }));
    const source = `CLAUDE_CODE_SUBAGENT_MODEL from user settings ${file}`;
    const at = (model: string) =>
      stand({
        skills: 'on',
        subagentHooks: true,
        ladder: true,
        model,
        pin: { CLAUDE_CONFIG_DIR: cfg },
        subagentEnv: true,
      });
    // Ceiling = session model sonnet, env opus: built-in Explore says inherit — it runs at sonnet.
    settings({ CLAUDE_CODE_SUBAGENT_MODEL: 'opus' });
    const sonnet = await at('sonnet');
    const ctx = sonnet.road.contextFor(sonnet.start);
    expect(decidePermit(agent('Explore'), ctx, 'work')).toEqual({
      allow: true,
      signal: null,
      reason: 'subagent Explore: definition Explore says inherit: the session model',
    });
    // The user's own Plan (no model line) replaces the built-in Plan (inherit): the env decides.
    expect(decidePermit(agent('Plan'), ctx, 'work')).toEqual({
      allow: false,
      code: 'model-above-ceiling',
      reason: `subagent Plan: env ${source} model opus is above the task ceiling`,
      humanPoint: null,
    });
    // A built-in with no model line follows the env like a user definition.
    expect(decidePermit(agent('general-purpose'), ctx, 'work')).toMatchObject({
      allow: false,
      code: 'model-above-ceiling',
    });
    // Ceiling = session model haiku, env haiku: built-in statusline-setup runs at sonnet.
    settings({ CLAUDE_CODE_SUBAGENT_MODEL: 'haiku' });
    const haiku = await at('haiku');
    expect(
      decidePermit(agent('statusline-setup'), haiku.road.contextFor(haiku.start), 'work'),
    ).toEqual({
      allow: false,
      code: 'model-above-ceiling',
      reason:
        'subagent statusline-setup: definition statusline-setup model sonnet is above the task ceiling',
      humanPoint: null,
    });
  });
});

describe('session road: subagent ceiling of a session on the CLI default model (03:147)', () => {
  it('a chat on the default model takes the model the CLI reported for this session as its ceiling', async () => {
    const chat = await stand({ skills: 'on', subagentHooks: true, ladder: true, stepKind: 'chat' });
    // Контекст судьи ставится при прикреплении сеанса — до первой строки потока, как в `loop.ts`.
    const ctx = chat.road.contextFor(chat.start);
    cliReports(chat, 'claude-sonnet-4-5-20250929');
    expect(chat.task.state.sessions[chat.sessionId]!.modelServed).toBe(
      'claude-sonnet-4-5-20250929',
    );
    expect(decidePermit(agent('plain', 'sonnet'), ctx, 'chat')).toEqual({
      allow: true,
      signal: null,
      reason:
        'subagent plain: requested model sonnet within the session ceiling claude-sonnet-4-5-20250929 (reported by the CLI)',
    });
    expect(decidePermit(agent('plain', 'haiku'), ctx, 'chat')).toMatchObject({ allow: true });
    expect(decidePermit(agent('plain', 'opus'), ctx, 'chat')).toMatchObject({
      allow: false,
      code: 'model-above-ceiling',
      reason:
        'subagent plain: requested model opus is above the session ceiling claude-sonnet-4-5-20250929 (reported by the CLI)',
    });
  });

  it('nothing reported yet: a chat allows an explicit ranked model, says no ceiling is known; unranked still denied', async () => {
    const chat = await stand({ skills: 'on', subagentHooks: true, ladder: true, stepKind: 'chat' });
    const ctx = chat.road.contextFor(chat.start);
    expect(decidePermit(agent('plain', 'opus'), ctx, 'chat')).toEqual({
      allow: true,
      signal: null,
      reason:
        'subagent plain: requested model opus, no ceiling is known for this chat (the session runs the CLI default model, none reported yet)',
    });
    expect(decidePermit(agent('plain', 'mystery-model'), ctx, 'chat')).toMatchObject({
      allow: false,
      code: 'subagent-model-unknown',
    });
  });

  it('a task unit on the default model: the reported model is its ceiling; nothing reported — denied', async () => {
    const unit = await stand({ skills: 'on', subagentHooks: true, ladder: true });
    const ctx = unit.road.contextFor(unit.start);
    expect(decidePermit(agent('plain', 'sonnet'), ctx, 'work')).toEqual({
      allow: false,
      code: 'subagent-model-unknown',
      reason: 'subagent plain: requested model sonnet, but the ceiling rank is unknown',
      humanPoint: null,
    });
    cliReports(unit, 'claude-opus-4-1-20250805');
    expect(decidePermit(agent('plain', 'sonnet'), ctx, 'work')).toMatchObject({ allow: true });
    expect(decidePermit(agent('plain', 'fable'), ctx, 'work')).toMatchObject({
      allow: false,
      code: 'model-above-ceiling',
    });
  });

  it('a named session model stays the ceiling: a reported model never widens it', async () => {
    const chat = await stand({
      skills: 'on',
      subagentHooks: true,
      ladder: true,
      stepKind: 'chat',
      model: 'sonnet',
    });
    const ctx = chat.road.contextFor(chat.start);
    cliReports(chat, 'claude-opus-4-1-20250805');
    expect(decidePermit(agent('plain', 'opus'), ctx, 'chat')).toMatchObject({
      allow: false,
      code: 'model-above-ceiling',
      reason: 'subagent plain: requested model opus is above the task ceiling',
    });
  });
});

describe('session road: kit agents pinned to a rung on a route that knows only the lease model (F-36)', () => {
  const at = (over: Partial<Parameters<typeof stand>[0]>) =>
    stand({ skills: 'on', subagentHooks: true, ladder: true, subagentEnv: true, ...over });

  it('local route: the kit sonnet agent, an env alias and a requested alias run on the session model', async () => {
    const cfg = tempDir('cfg-');
    writeFileSync(
      join(cfg, 'settings.json'),
      JSON.stringify({ env: { CLAUDE_CODE_SUBAGENT_MODEL: 'haiku' } }),
    );
    const s = await at({ routeKind: 'local', model: 'local-q', pin: { CLAUDE_CONFIG_DIR: cfg } });
    const ctx = s.road.contextFor(s.start);
    expect(decidePermit(agent('lane-high'), ctx, 'work')).toEqual({
      allow: true,
      signal: null,
      reason:
        'subagent lane-high: definition lane-high model sonnet — the route maps it to the session model',
    });
    expect(decidePermit(agent('plain'), ctx, 'work')).toMatchObject({
      allow: true,
      reason: expect.stringContaining('model haiku — the route maps it to the session model'),
    });
    expect(decidePermit(agent('plain', 'fable'), ctx, 'work')).toMatchObject({ allow: true });
  });

  it('local route under a Claude task ceiling: a rung is the session model; a full Claude id the server does not know is refused, not sent', async () => {
    const s = await at({ routeKind: 'local', model: 'local-q', ceiling: 'opus' });
    const ctx = s.road.contextFor(s.start);
    expect(decidePermit(agent('lane-high'), ctx, 'work')).toMatchObject({
      allow: true,
      reason: expect.stringContaining('the route maps it to the session model'),
    });
    expect(decidePermit(agent('plain', 'claude-sonnet-5-5'), ctx, 'work')).toEqual({
      allow: false,
      code: 'subagent-model-unknown',
      reason:
        'subagent plain: requested model claude-sonnet-5-5 is unknown to the route — it serves only the session model',
      humanPoint: null,
    });
  });

  it('gateway and api-key routes judge the rung by rank as before: sonnet within a sonnet ceiling, opus above it', async () => {
    for (const routeKind of ['gateway', 'api-key'] as const) {
      const s = await at({ routeKind, model: 'sonnet' });
      const ctx = s.road.contextFor(s.start);
      expect(decidePermit(agent('lane-high'), ctx, 'work')).toEqual({
        allow: true,
        signal: null,
        reason: 'subagent lane-high: definition lane-high model sonnet within the ceiling',
      });
      expect(decidePermit(agent('big'), ctx, 'work')).toMatchObject({
        allow: false,
        code: 'model-above-ceiling',
      });
    }
    // Потолок задачи ниже ступени агента на шлюзе — отказ рангом, ступень не считается сеансом.
    const g = await at({ routeKind: 'gateway', model: 'sonnet', ceiling: 'haiku' });
    expect(decidePermit(agent('lane-high'), g.road.contextFor(g.start), 'work')).toMatchObject({
      allow: false,
      code: 'model-above-ceiling',
    });
  });
});
