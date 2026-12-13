import { randomBytes } from 'node:crypto';
import { delegationOf, fusionOf } from '@agentdeck/contracts/core/lead-resolve';
import { afterEach, describe, expect, it } from 'vitest';
import { createAdapterRegistry } from '../adapters/index.ts';
import { launchRouteSet } from '../bootstrap/conductor-wiring/launch-routes.ts';
import { laddersOf } from '../bootstrap/economy-wiring/ladders.ts';
import { createAskBridgeBook, createAskTask, replayAsk } from '../conductor/ask/index.ts';
import type { SetRoutePorts } from '../conductor/commands/commands.types.ts';
import { testEnv } from '../conductor/split/__fixtures__/split-stand.ts';
import { newId } from '../lib/ids/uuidv7.ts';
import type { ContourPolicy } from '../policy/resolve/resolve.types.ts';
import { cliLoginRouteOf } from '../routes/cli-login/cli-login.ts';
import { createLiveRouteRegistry } from '../routes/registry.ts';
import type { AskPort } from './ask.ts';
import { startStand, TOKENS, type Stand } from './__fixtures__/api-harness.ts';

/**
 * Переходник вопроса панели (`/v1/ask`, поле `adapter`) судится пробой `tier` на том же входе, что
 * суд шага (`judgedSetOf`): живой реестр маршрутов загрузки и активный контур из портов маршрутов
 * (`SetRoutePorts`, как `routePortsNow` загрузки). Набор запуска — НАСТОЯЩИЙ `launchRouteSet` над
 * тем же живым реестром, что у загрузки (`split.ts`), не набор, вписанный в тест.
 *
 * Окно перезагрузки: набор запуска прочитан, задача заводится (`await registry.create`), и в это
 * время перезагрузка настройки снимает маршрут claude с реестра. Набор задачи claude ещё несёт, а
 * шаг его уже не возьмёт: проба отвечает 422 с причиной, а не задача, чей первый шаг кончится
 * `no-route`. Настоящие HTTP, `createAskTask`, реестр задач и суд.
 */

let stand: Stand | undefined;
afterEach(async () => {
  await stand?.close();
  stand = undefined;
});

const CLAUDE = cliLoginRouteOf('claude');
const CODEX = cliLoginRouteOf('codex');
/** Лестницы переходников — как у загрузки (`bootEconomy.ladders` → `routePortsNow`). */
const LADDERS = laddersOf(createAdapterRegistry());

interface AskWorld {
  live: ReturnType<typeof createLiveRouteRegistry>;
  /** Перезагрузка, что придёт, пока задача вопроса заводится (после чтения набора запуска). */
  reload?: () => void;
  contour?: ContourPolicy;
}

async function askStand(world: AskWorld): Promise<Stand> {
  const book = createAskBridgeBook();
  const holder: { port?: AskPort } = {};
  const s = await startStand(undefined, { ask: () => holder.port });
  const env = testEnv(s.layout.scenarios);
  const { live } = world;
  // Набор запуска — как у загрузки (`splitEnvFor.allowedRoutes`: те же три настройки ведущего):
  // D со всеми ролями + входы других CLI для второго ревью, делегирование и слияние планов.
  env.allowedRoutes = () => {
    const lead = { section: undefined, repoKey: null };
    const set = launchRouteSet({
      adapters: createAdapterRegistry(),
      routes: live,
      delegation: delegationOf(lead).delegation,
      fusion: fusionOf(lead).fusion,
    });
    const reload = world.reload;
    world.reload = undefined;
    reload?.();
    return set;
  };
  // Порты маршрутов — как у загрузки (`routePortsNow`): `routeOf` и реестр — один живой реестр.
  const ports = (): SetRoutePorts => ({
    routeOf: (id) => {
      const route = live.get(id);
      return route ? { kind: route.kind } : undefined;
    },
    registry: live,
    ladders: LADDERS,
    ...(world.contour ? { contour: world.contour } : {}),
  });
  holder.port = {
    replay: (cmdId) => replayAsk(s.registry, cmdId),
    create: (body) => createAskTask(body, s.registry, env, book, ports),
    refused: () => undefined,
  };
  stand = s;
  return s;
}

const TOKEN = randomBytes(32).toString('base64url');

async function ask(
  s: Stand,
  adapter: string,
  extra: Record<string, unknown> = {},
): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`${s.url}/v1/ask`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKENS.core}` },
    body: JSON.stringify({
      cmdId: newId(),
      fields: {
        title: 'вопрос',
        prompt: 'да или нет?',
        tools: 'panel-bridge',
        panelBridge: { url: 'http://127.0.0.1:49999', token: TOKEN, conversation: 'c' },
        adapter,
        ...extra,
      },
      proof: await s.nonce(),
    }),
  });
  return { status: res.status, body: await res.json() };
}

describe('POST /v1/ask adapter trial judges like the step judge', () => {
  it('a reload removes claude from the live registry while the ask task is being created: 422 named «not in the route registry»; no reload — the same ask is taken (202)', async () => {
    const live = createLiveRouteRegistry([CLAUDE, CODEX]);
    const world: AskWorld = { live };
    const s = await askStand(world);
    // Контроль: без перезагрузки набор запуска и реестр согласны — вопрос принят.
    expect((await ask(s, 'claude')).status).toBe(202);
    world.reload = () => live.replace([CODEX]);
    const refused = await ask(s, 'claude');
    expect(refused.status).toBe(422);
    expect(JSON.stringify(refused.body)).toContain(
      'route claude/cli-login:claude/* is not in the route registry',
    );
  });

  it('a required contour whose gateway is down: 422 with the contour reason first, as the step judge refuses; best-effort — taken (202)', async () => {
    const live = createLiveRouteRegistry([CLAUDE, CODEX]);
    const world: AskWorld = {
      live,
      contour: { contourId: 'c1', mode: 'best-effort', gateway: 'up' },
    };
    const s = await askStand(world);
    expect((await ask(s, 'claude')).status).toBe(202);
    world.contour = { contourId: 'c1', mode: 'required', gateway: 'down' };
    const refused = await ask(s, 'claude');
    expect(refused.status).toBe(422);
    expect((refused.body as { problems: string[] }).problems).toEqual([
      expect.stringMatching(
        /^adapter claude: contour c1 is required and its gateway is down; the vendor cloud is never taken instead/,
      ),
    ]);
  });

  it('a claude-rung model on a codex triple whose pattern matches it (o*): 422 «no model named», as the step judge refuses — the rung is not carried over to codex (W3-D)', async () => {
    const live = createLiveRouteRegistry([CLAUDE, CODEX]);
    const s = await askStand({ live });
    // Тройку выбрал человек в панели; `opus` подходит под `o*` по имени, но это ступень claude:
    // суд шага с лестницами её на codex не переносит, и шаблон не `*` — модели нет, шаг откажет.
    const refused = await ask(s, 'codex', {
      model: 'opus',
      routes: [
        { adapter: 'codex', route: { kind: 'cli-login', id: CODEX.id }, modelPattern: 'o*' },
      ],
    });
    expect(refused.status, JSON.stringify(refused.body)).toBe(422);
    expect((refused.body as { problems: string[] }).problems).toEqual([
      expect.stringMatching(/^adapter codex: .*no model named/),
    ]);
  });
});
