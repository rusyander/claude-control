import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setStoredKey } from '@agentdeck/keys/provider-keys';
import { claudeRunFacts } from '@agentdeck/providers/claude';
import { afterEach, describe, expect, it } from 'vitest';
import { decideRouting } from '../conductor/scenario/index.ts';
import { CREATED, MINI_SCENARIO, tempDir } from '../journal/__fixtures__/journal-harness.ts';
import { newId } from '../lib/ids/uuidv7.ts';
import { bootCore, type BootedCore } from './boot.ts';

/**
 * Активный контур панели как политика уровня 1 на НАСТОЯЩЕЙ загрузке (W2b, раунд 3): каталог
 * данных панели (временный, только чтение) называет `activePlatformId` и режим карточки. Правило
 * обязательного контура живо в обоих местах, где его судят: команда `set-route` через API ядра и
 * суд `tier` шага (`routingEnv` экономики загрузки). Нет ключа контура — шлюз `down`: отказ, не
 * облако вендора (P118). «По возможности» и «контур не выбран» набор не трогают.
 */

const booted: BootedCore[] = [];
afterEach(async () => {
  for (const core of booted.splice(0)) await core.stop();
});

const KEY = ['sk-', 'contour', '-policy-0123456789'].join('');
const OWN = 'api-key:endpoint:own';
const GATE = 'gateway:c1';

function panelData(
  mode: 'required' | 'best-effort' | null,
  withKey: boolean,
  defaultModel = '',
): string {
  const dir = tempDir('contour-policy-panel-');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'state.json'),
    JSON.stringify({
      settings: {
        dlp: { enabled: false },
        ...(mode ? { activePlatformId: 'c1' } : {}),
        endpointProfiles: [
          { id: 'own', name: 'Свой', baseUrl: 'http://127.0.0.1:9/v1', apiKind: 'openai-compat' },
        ],
        platforms: [
          {
            id: 'c1',
            title: 'Контур',
            driver: 'litellm',
            baseUrl: 'http://127.0.0.1:9',
            mode: mode ?? 'required',
            defaultModel,
          },
        ],
      },
    }),
  );
  setStoredKey(dir, 'endpoint:own', KEY);
  if (withKey) setStoredKey(dir, 'platform:c1', KEY);
  return dir;
}

async function boot(panelAppData: string): Promise<BootedCore> {
  const core = await bootCore({
    home: join(tempDir('contour-policy-core-'), 'core'),
    build: 'contour-policy-test',
    panelAppData,
    loop: false,
  });
  booted.push(core);
  return core;
}

const triple = (id: string) => ({
  adapter: claudeRunFacts.id,
  route: { kind: id.startsWith('gateway:') ? 'gateway' : 'api-key', id },
  modelPattern: '*',
});

async function setRoute(
  core: BootedCore,
  taskId: string,
  routes: string[],
): Promise<{ status: number; body: string }> {
  return command(core, taskId, 'set-route', {
    scope: 'task',
    scopeId: taskId,
    allowedRoutes: routes.map(triple),
  });
}

async function command(
  core: BootedCore,
  taskId: string,
  kind: 'set-route' | 'set-model' | 'set-cli',
  fields: Record<string, unknown>,
): Promise<{ status: number; body: string }> {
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
  return { status: res.status, body: await res.text() };
}

async function taskOn(core: BootedCore) {
  return core.registry.create({
    ...CREATED,
    modelCeiling: 'stub-model',
    allowedRoutes: [triple(OWN)] as never,
  });
}

function tierOf(core: BootedCore, task: Awaited<ReturnType<typeof taskOn>>) {
  const def = MINI_SCENARIO.steps[0]!;
  return decideRouting(
    task.state,
    { stepId: null, unitId: null, def },
    core.economy.routingEnv!(task),
  ).tier;
}

describe('boot: the panel active contour is the level-1 policy of set-route and the tier judge', () => {
  it('required + key: set-route past the gateway is refused naming the contour, the gateway alone is applied; the tier takes gateway:c1 for an api-key task', async () => {
    const core = await boot(panelData('required', true));
    const task = await taskOn(core);
    const past = await setRoute(core, task.taskId, [OWN]);
    expect(past.status).toBe(422);
    expect(past.body).toContain('outside-allowed-set');
    expect(past.body).toContain(`contour c1 is required, only ${GATE} is allowed`);
    const tier = tierOf(core, task);
    expect(tier.ok && tier.route).toEqual({ kind: 'gateway', id: GATE });
    expect(tier.reasons.join('\n')).toContain(`contour c1 is required: goes through ${GATE}`);
    expect((await setRoute(core, task.taskId, [GATE])).status).toBe(200);
  });

  it('required without the contour key: gateway down → set-route route_unavailable and the tier refuses, never the vendor route', async () => {
    const core = await boot(panelData('required', false));
    const task = await taskOn(core);
    const gate = await setRoute(core, task.taskId, [GATE]);
    expect(gate.status).toBe(422);
    expect(gate.body).toContain('route_unavailable');
    expect(gate.body).toContain('contour c1 is required and its gateway is down');
    const tier = tierOf(core, task);
    expect(tier.ok).toBe(false);
    expect(tier.reasons[0]).toContain('contour c1 is required and its gateway is down');
  });

  it('a mode switch on a RUNNING core reaches the next set-route and tier judge without a restart (s10 G7)', async () => {
    const dir = panelData('best-effort', true);
    const core = await boot(dir);
    const task = await taskOn(core);
    expect(tierOf(core, task)).toMatchObject({ ok: true, route: { kind: 'api-key', id: OWN } });
    // Человек переключил режим карточки на «обязательно» — панель переписала state.json.
    const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as {
      settings: { platforms: Array<{ mode: string }> };
    };
    state.settings.platforms[0]!.mode = 'required';
    writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
    const tier = tierOf(core, task);
    expect(tier.ok && tier.route).toEqual({ kind: 'gateway', id: GATE });
    const past = await setRoute(core, task.taskId, [OWN]);
    expect(past.status).toBe(422);
    expect(past.body).toContain(`contour c1 is required, only ${GATE} is allowed`);
    // И обратно: «по возможности» снова не трогает набор.
    state.settings.platforms[0]!.mode = 'best-effort';
    writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
    expect(tierOf(core, task)).toMatchObject({ ok: true, route: { kind: 'api-key', id: OWN } });
    expect((await setRoute(core, task.taskId, [OWN])).status).toBe(200);
  });

  it('a contour created on a RUNNING core is a live route after POST /v1/contours/apply, not a down gateway (s10 G7)', async () => {
    const dir = panelData(null, true);
    const core = await boot(dir);
    const task = await taskOn(core);
    // Человек завёл второй контур, ключ и сделал его обязательным — панель переписала state.json.
    const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as {
      settings: { activePlatformId?: string; platforms: Array<Record<string, unknown>> };
    };
    state.settings.platforms.push({
      id: 'c2',
      title: 'Новый контур',
      driver: 'litellm',
      baseUrl: 'http://127.0.0.1:9',
      mode: 'required',
    });
    state.settings.activePlatformId = 'c2';
    writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
    setStoredKey(dir, 'platform:c2', KEY);
    const NEW = 'gateway:c2';
    // До применения маршрута в реестре нет: шлюз `down`, отказ (не облако вендора).
    const before = await setRoute(core, task.taskId, [NEW]);
    expect(before.status).toBe(422);
    expect(before.body).toContain('gateway:c2 is not in the route registry');
    const downTier = tierOf(core, task);
    expect(downTier.ok).toBe(false);
    expect(downTier.reasons[0]).toContain('contour c2 is required and its gateway is down');
    const token = readFileSync(core.layout.token, 'utf8').trim();
    const applied = await fetch(`${core.url}/v1/contours/apply`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(applied.status).toBe(200);
    expect(core.routes.get(NEW)?.kind).toBe('gateway');
    const tier = tierOf(core, task);
    expect(tier.ok && tier.route).toEqual({ kind: 'gateway', id: NEW });
    expect((await setRoute(core, task.taskId, [NEW])).status).toBe(200);
    const log = readFileSync(join(core.layout.logs, 'core.jsonl'), 'utf8');
    expect(log).toContain('routes.refreshed');
    expect(log).toContain(NEW);
  });

  it('required with no model named: the tier fills the contour default model; a named ceiling stays (s10 G7)', async () => {
    const core = await boot(panelData('required', true, 'contour-default-1'));
    const bare = await core.registry.create({
      ...CREATED,
      modelCeiling: null,
      allowedRoutes: [triple(OWN)] as never,
    });
    const filled = tierOf(core, bare);
    expect(filled.ok && filled.route).toEqual({ kind: 'gateway', id: GATE });
    expect(filled.ok && filled.model).toBe('contour-default-1');
    expect(filled.ok && filled.sources.model).toBe('contour');
    expect(filled.reasons.join('\n')).toContain(
      'model contour-default-1 is the default of the required contour',
    );
    // Потолок задачи назван — модель контура его не заменяет.
    const named = tierOf(core, await taskOn(core));
    expect(named.ok && named.model).toBe('stub-model');
    expect(named.ok && named.sources.model).toBe('ceiling');
  });

  it('best-effort or no active contour: the task set is untouched — set-route takes the api-key route, the tier picks it', async () => {
    for (const mode of ['best-effort', null] as const) {
      const core = await boot(panelData(mode, true));
      const task = await taskOn(core);
      const tier = tierOf(core, task);
      expect(tier.ok && tier.route, String(mode)).toEqual({ kind: 'api-key', id: OWN });
      expect((await setRoute(core, task.taskId, [OWN])).status, String(mode)).toBe(200);
    }
  });
});

/**
 * Пробы правок человека (`set-model`, `set-cli`) судят набор той же общей частью, что суд шага
 * (`judgedSetOf` + `contourVerdict`): контур из портов маршрутов загрузки (`routePortsNow`). Проба
 * мимо контура приняла бы правку, а следующий шаг кончился бы `no-route` (или пошёл другим
 * маршрутом, чем назвал исход команды).
 */
describe('boot: the trials of set-model / set-cli judge the task set under the active contour, as the step judge does', () => {
  it('required without the contour key (gateway down): set-model and set-cli are refused with the contour reason first — the same first reason as the step tier', async () => {
    const core = await boot(panelData('required', false));
    const task = await taskOn(core);
    const fields = { scope: 'task', scopeId: task.taskId, timing: 'safe-point' };
    const tier = tierOf(core, task);
    expect(tier.ok).toBe(false);
    const down = 'contour c1 is required and its gateway is down';
    expect(tier.reasons[0]).toContain(down);
    for (const [kind, extra] of [
      ['set-model', { model: 'stub-model', effort: 'high' }],
      ['set-cli', { adapter: claudeRunFacts.id }],
    ] as const) {
      const got = await command(core, task.taskId, kind, { ...fields, ...extra });
      const body = JSON.parse(got.body) as { status: string; code: string; reason: string };
      expect(body, kind).toMatchObject({ status: 'rejected', code: 'outside-allowed-set' });
      expect(body.reason.startsWith(down), `${kind}: ${body.reason}`).toBe(true);
    }
  });

  it('required + key, no model named: set-cli applies on the gateway with the contour default model — the route and model the step tier takes', async () => {
    const core = await boot(panelData('required', true, 'contour-default-1'));
    const task = await core.registry.create({
      ...CREATED,
      modelCeiling: null,
      allowedRoutes: [triple(OWN)] as never,
    });
    const tier = tierOf(core, task);
    expect(tier.ok && tier.route).toEqual({ kind: 'gateway', id: GATE });
    expect(tier.ok && tier.model).toBe('contour-default-1');
    const got = await command(core, task.taskId, 'set-cli', {
      scope: 'task',
      scopeId: task.taskId,
      timing: 'safe-point',
      adapter: claudeRunFacts.id,
    });
    expect(got.status, got.body).toBe(200);
    const outcome = (JSON.parse(got.body) as { outcome: { route: string; model: string } }).outcome;
    expect(outcome.route).toContain(GATE);
    expect(outcome.model).toBe('contour-default-1');
  });

  it('required + key, a codex triple under a claude-rung task ceiling: set-cli names the contour default model the step runs, not the foreign rung (W3-D)', async () => {
    const core = await boot(panelData('required', true, 'contour-default-1'));
    const task = await core.registry.create({
      ...CREATED,
      modelCeiling: 'opus',
      allowedRoutes: [{ adapter: 'codex', route: { kind: 'api-key', id: OWN }, modelPattern: '*' }],
    });
    const got = await command(core, task.taskId, 'set-cli', {
      scope: 'task',
      scopeId: task.taskId,
      timing: 'safe-point',
      adapter: 'codex',
    });
    expect(got.status, got.body).toBe(200);
    const tier = tierOf(core, task);
    expect(tier.ok && tier.route).toEqual({ kind: 'gateway', id: GATE });
    expect(tier.ok && tier.model).toBe('contour-default-1');
    const outcome = (JSON.parse(got.body) as { outcome: { route: string; model: string } }).outcome;
    expect(outcome.route).toContain(GATE);
    expect(outcome.model).toBe('contour-default-1');
  });

  it('F-182: best-effort with the gateway down does not refuse set-model / set-cli with the contour reason (the contour only prefers there)', async () => {
    const core = await boot(panelData('best-effort', false));
    const task = await taskOn(core);
    const fields = { scope: 'task', scopeId: task.taskId, timing: 'safe-point' };
    for (const [kind, extra] of [
      ['set-model', { model: 'stub-model', effort: 'high' }],
      ['set-cli', { adapter: claudeRunFacts.id }],
    ] as const) {
      const got = await command(core, task.taskId, kind, { ...fields, ...extra });
      const body = JSON.parse(got.body) as { status: string; reason?: string };
      // Положительная сторона: команда дошла до суда и получила ответ по существу, а не пустой разбор.
      expect(got.status, `${kind}: ${got.body}`).toBe(200);
      expect(body.status, `${kind}: ${got.body}`).not.toBe('rejected');
      expect(body.reason ?? '', kind).not.toContain('is required and its gateway is down');
    }
    // Контроль: тот же набор команд под required с упавшим шлюзом отказывает именно этой причиной,
    // значит проверка выше может покраснеть.
    const strict = await boot(panelData('required', false));
    const strictTask = await taskOn(strict);
    const refused = await command(strict, strictTask.taskId, 'set-model', {
      scope: 'task',
      scopeId: strictTask.taskId,
      timing: 'safe-point',
      model: 'stub-model',
      effort: 'high',
    });
    expect(refused.body).toContain('is required and its gateway is down');
  });
});
