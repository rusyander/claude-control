import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { StepDef } from '@agentdeck/contracts/core/scenario';
import { afterEach, describe, expect, it } from 'vitest';
import { decideRouting } from '../conductor/scenario/index.ts';
import {
  CREATED,
  MINI_SCENARIO,
  SOLO_UNIT,
  tempDir,
} from '../journal/__fixtures__/journal-harness.ts';
import type { LiveTask } from '../journal/resume.ts';
import { newId } from '../lib/ids/uuidv7.ts';
import { cliLoginRouteOf } from '../routes/cli-login/cli-login.ts';
import { createLiveRouteRegistry } from '../routes/registry.ts';
import { bootCore, type BootedCore } from './boot.ts';

/**
 * Реестр маршрутов ядра на НАСТОЯЩЕЙ загрузке доходит до суда `tier` (`bootCore` → `bootEconomy` →
 * `createRunEconomy` → `RoutingEnv.tier.registry`): реестр тот же, что у дороги сессии. Маршрут,
 * снятый с реестра посреди задачи (живой реестр, `replace`), суд не выбирает и называет причину;
 * свойства выбранного (`caps.offline`) доходят до чисел решения. Подменённого нет, кроме набора
 * маршрутов загрузки (вход CLI без процессов).
 */

const booted: BootedCore[] = [];
afterEach(async () => {
  for (const core of booted.splice(0)) await core.stop();
});

const CLAUDE = cliLoginRouteOf('claude');
const CODEX = cliLoginRouteOf('codex');

const WORK = { ...MINI_SCENARIO.steps[0]!, id: 'work', kind: 'work' } as StepDef;

function tierOf(core: BootedCore, task: LiveTask) {
  return decideRouting(
    task.state,
    { stepId: null, unitId: null, def: WORK },
    core.economy.routingEnv!(task),
  ).tier;
}

describe('boot: the core route registry reaches the tier judge', () => {
  it('a route removed from the live registry mid-task is not picked (named reason); none left — refused; caps.offline in the numbers', async () => {
    const live = createLiveRouteRegistry([CLAUDE, CODEX]);
    const core = await bootCore({
      home: join(tempDir('route-registry-core-'), 'core'),
      build: 'route-registry-test',
      loop: false,
      routes: live,
    });
    booted.push(core);
    const task = await core.registry.create({
      ...CREATED,
      allowedRoutes: [
        { adapter: 'claude', route: { kind: 'cli-login', id: CLAUDE.id }, modelPattern: '*' },
        { adapter: 'codex', route: { kind: 'cli-login', id: CODEX.id }, modelPattern: '*' },
      ],
    });
    try {
      const before = tierOf(core, task);
      expect(before.ok, before.reasons.join('; ')).toBe(true);
      expect(before).toMatchObject({ adapter: 'claude', route: { id: CLAUDE.id } });
      expect(before.numbers.offline).toBe(0);

      live.replace([CODEX]);
      const moved = tierOf(core, task);
      expect(moved).toMatchObject({ ok: true, adapter: 'codex', route: { id: CODEX.id } });
      expect(moved.reasons).toContain(
        'route claude/cli-login:claude/* is not in the route registry',
      );

      live.replace([]);
      const none = tierOf(core, task);
      expect(none.ok).toBe(false);
      expect(none.reasons).toContain('route codex/cli-login:codex/* is not in the route registry');
    } finally {
      task.close();
    }
  });
});

/** Команда человека через API ядра (`/v1/commands`, число страницы) — тот же путь, что у панели. */
async function command(
  core: BootedCore,
  taskId: string,
  kind: 'set-model' | 'set-cli',
  fields: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const token = readFileSync(core.layout.token, 'utf8').trim();
  const auth = { authorization: `Bearer ${token}` };
  const page = newId();
  const minted = await fetch(`${core.url}/v1/nonce?page=${page}`, { headers: auth });
  const { nonce } = (await minted.json()) as { nonce: string };
  const res = await fetch(`${core.url}/v1/commands`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({
      cmdId: newId(),
      kind,
      target: { taskId },
      fields,
      proof: { nonce, page },
    }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function bootWith(
  live: ReturnType<typeof createLiveRouteRegistry>,
  tag: string,
): Promise<BootedCore> {
  const core = await bootCore({
    home: join(tempDir(`${tag}-core-`), 'core'),
    build: `${tag}-test`,
    loop: false,
    routes: live,
  });
  booted.push(core);
  return core;
}

/**
 * Пара судится на маршруте и модели, которые суд шага возьмёт: claude снят — обе стороны на codex.
 * Потолок задачи opus — ступень лестницы claude, на codex он не переходит (W3-D): автор идёт моделью
 * CLI по умолчанию. Без реестра пара сравнила бы снятый claude/sonnet с claude/opus, без лестниц —
 * с codex/opus, которого шаг не запустит.
 */
const PAIR_WARNINGS = (review: string, author: string): string[] => [
  `review step ${review} (codex/sonnet) vs its author step ${author} (codex/cli-default): model rank unknown, cannot confirm the reviewer is not below the author`,
];

/** Единица задачи: шаг работы (автор), затем шаг ревью. */
function authorAndReview(task: LiveTask): { author: string; review: string } {
  const unitId = newId();
  task.append({
    kind: 'unit.created',
    actor: 'core',
    unitId,
    data: { unitId, repoKey: 'r1', branch: 'b', ownedPaths: [], ...SOLO_UNIT },
  });
  const step = (stepKind: 'work' | 'review'): string => {
    const stepId = newId();
    task.append({
      kind: 'step.started',
      actor: 'core',
      unitId,
      stepId,
      data: {
        stepId,
        unitId,
        stepKind,
        stepDefId: stepKind,
        round: 0,
        scenario: CREATED.scenario,
        budgetMs: 0,
      },
    });
    return stepId;
  };
  return { author: step('work'), review: step('review') };
}

describe('boot: the trial judges of human commands read the same live route registry', () => {
  it('set-model / set-cli trial: a route removed mid-task is refused at the command, not left to end the next step no-route', async () => {
    const live = createLiveRouteRegistry([CLAUDE, CODEX]);
    const core = await bootWith(live, 'trial-registry');
    const task = await core.registry.create({
      ...CREATED,
      allowedRoutes: [
        { adapter: 'claude', route: { kind: 'cli-login', id: CLAUDE.id }, modelPattern: '*' },
        { adapter: 'codex', route: { kind: 'cli-login', id: CODEX.id }, modelPattern: 'gpt-*' },
      ],
    });
    try {
      const fields = { scope: 'task', scopeId: task.taskId, timing: 'safe-point' };
      // Контроль: с claude в реестре модель claude принимается.
      const before = await command(core, task.taskId, 'set-model', {
        ...fields,
        model: 'claude-opus-5',
        effort: 'high',
      });
      expect(before.status, JSON.stringify(before.body)).toBe(200);
      live.replace([CODEX]);
      const model = await command(core, task.taskId, 'set-model', {
        ...fields,
        model: 'claude-opus-5',
        effort: 'high',
      });
      expect(model.body).toMatchObject({ status: 'rejected', code: 'outside-allowed-set' });
      expect(String(model.body.reason)).toContain(
        'route claude/cli-login:claude/* is not in the route registry',
      );
      const cli = await command(core, task.taskId, 'set-cli', { ...fields, adapter: 'claude' });
      expect(cli.body).toMatchObject({ status: 'rejected', code: 'outside-allowed-set' });
      expect(String(cli.body.reason)).toContain(
        'route claude/cli-login:claude/* is not in the route registry',
      );
    } finally {
      task.close();
    }
  });

  it('set-cli codex under a claude-rung task ceiling: the applied outcome names the model the step runs — the CLI default, not the foreign rung (W3-D)', async () => {
    const live = createLiveRouteRegistry([CLAUDE, CODEX]);
    const core = await bootWith(live, 'trial-ladders');
    const task = await core.registry.create({
      ...CREATED,
      modelCeiling: 'opus',
      allowedRoutes: [
        { adapter: 'claude', route: { kind: 'cli-login', id: CLAUDE.id }, modelPattern: '*' },
        { adapter: 'codex', route: { kind: 'cli-login', id: CODEX.id }, modelPattern: '*' },
      ],
    });
    try {
      const got = await command(core, task.taskId, 'set-cli', {
        scope: 'task',
        scopeId: task.taskId,
        timing: 'safe-point',
        adapter: 'codex',
      });
      expect(got.status, JSON.stringify(got.body)).toBe(200);
      const tier = tierOf(core, task);
      expect(tier.ok && [tier.adapter, tier.model]).toEqual(['codex', null]);
      expect(got.body.outcome).toMatchObject({ adapter: 'codex', model: 'cli-default' });
    } finally {
      task.close();
    }
  });

  it('set-model pair (reviewer below author): the author model comes from the live registry — a removed route is not the author pair', async () => {
    const live = createLiveRouteRegistry([CLAUDE, CODEX]);
    const core = await bootWith(live, 'pair-registry');
    const task = await core.registry.create({
      ...CREATED,
      modelCeiling: 'opus',
      allowedRoutes: [
        { adapter: 'claude', route: { kind: 'cli-login', id: CLAUDE.id }, modelPattern: '*' },
        { adapter: 'codex', route: { kind: 'cli-login', id: CODEX.id }, modelPattern: '*' },
      ],
    });
    try {
      const { author, review } = authorAndReview(task);
      live.replace([CODEX]);
      // Суд шага автора: codex моделью CLI по умолчанию — её же называет пара.
      const authorTier = decideRouting(
        task.state,
        { stepId: author, unitId: task.state.steps[author]!.unitId, def: WORK },
        core.economy.routingEnv!(task),
      ).tier;
      expect(authorTier.ok && [authorTier.adapter, authorTier.model]).toEqual(['codex', null]);
      const got = await command(core, task.taskId, 'set-model', {
        scope: 'step',
        scopeId: review,
        model: 'sonnet',
        effort: 'high',
        timing: 'safe-point',
      });
      expect(got.status, JSON.stringify(got.body)).toBe(200);
      const outcome = got.body.outcome as { adapter: string; warnings?: string[] };
      expect(outcome.adapter).toBe('codex');
      expect(outcome.warnings).toEqual(PAIR_WARNINGS(review, author));
    } finally {
      task.close();
    }
  });

  it('set-model pair judges the roles of the default provider like the step judge: a foreign CLI first in the set is not the author pair (stage 18)', async () => {
    const live = createLiveRouteRegistry([CLAUDE, CODEX]);
    const core = await bootWith(live, 'pair-default');
    // codex первым в наборе, без ролей: при D = claude он только второе ревью, ведущим не идёт.
    const task = await core.registry.create({
      ...CREATED,
      modelCeiling: 'opus',
      defaultAdapter: 'claude',
      allowedRoutes: [
        { adapter: 'codex', route: { kind: 'cli-login', id: CODEX.id }, modelPattern: '*' },
        { adapter: 'claude', route: { kind: 'cli-login', id: CLAUDE.id }, modelPattern: '*' },
      ],
    });
    try {
      const { author, review } = authorAndReview(task);
      // Суд шага автора: claude — тот, кого шаг возьмёт.
      const authorTier = decideRouting(
        task.state,
        { stepId: author, unitId: task.state.steps[author]!.unitId, def: WORK },
        core.economy.routingEnv!(task),
      ).tier;
      expect(authorTier.ok && authorTier.adapter).toBe('claude');
      const got = await command(core, task.taskId, 'set-model', {
        scope: 'step',
        scopeId: review,
        model: 'sonnet',
        effort: 'high',
        timing: 'safe-point',
      });
      expect(got.status, JSON.stringify(got.body)).toBe(200);
      const outcome = got.body.outcome as { adapter: string; warnings?: string[] };
      expect(outcome.adapter).toBe('claude');
      expect(outcome.warnings).toEqual([
        `review step ${review} (claude/sonnet) vs its author step ${author} (claude/opus): the reviewer model ranks below the author model`,
      ]);
    } finally {
      task.close();
    }
  });
});
