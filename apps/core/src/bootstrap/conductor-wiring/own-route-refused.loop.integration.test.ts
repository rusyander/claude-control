import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { RouteLease, RouteRecorder } from '@agentdeck/contracts/core/routes';
import { claudeRunFacts } from '@agentdeck/providers/claude';
import { liveRoot, livePin, type LiveRoot } from '../../adapters/conformance/__fixtures__/live.ts';
import { SESSION_REFUSALS_CAP, SESSION_REFUSED_SIGNAL } from '../../conductor/run/perform.ts';
import { writeLibraryScenario } from '../../conductor/scenario/index.ts';
import { CREATED, MINI_SCENARIO, tempDir } from '../../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { GIB, liveRunnerFiles } from '../../routes/local/own/__fixtures__/fake-gpu.ts';
import { stopLeaseServers } from '../../routes/local/own/__fixtures__/lease-sweep.ts';
import { ownDir, ownOptions } from '../../routes/local/own/__fixtures__/own-options.ts';
import { createOwnRoute } from '../../routes/local/own/own.ts';
import { createSlotQueue } from '../../routes/local/own/slot.ts';
import { createRouteRegistry } from '../../routes/registry.ts';
import { bootCore, type BootedCore } from '../boot.ts';

/**
 * Маршрут своей модели отказывает на ПОЛНОСТЬЮ загруженном цикле. 1) Отказ среды `route_unavailable`
 * (модель не влезает в память — тот же код, что у упавшей и не загрузившейся модели, прогон P11 13.11):
 * брошенный из `acquire`, он ронял действие исполнителя, и шаг стоял `running` без строки; теперь три
 * отказа — три строки `session-refused`, шаг кончается `no-route` (сбой среды), а не `no-outcome`:
 * без свежей попытки и без точки 6. 2) Задача отменена, пока её шаг ждёт слот своей модели:
 * подготовка снимается, отказ не считается, аренда после конца задачи не берётся. CLI не запускается
 * ни разу (отказ и снятие — до процесса), `claude` в PATH не нужен.
 */

const ROUTE = 'local:own';
const HUGE = 'huge-model';
const TINY = 'tiny-model';

const root = tempDir('own-refused-loop-');
const layout = ownDir(join(root, 'own'));
let core: BootedCore;
let live: LiveRoot;

const route = (() => {
  const base = ownOptions(layout);
  return createOwnRoute({
    ...base,
    models: [
      // Не влезает ни в какую память стенда: `decideFit` — `short`, отказ `route_unavailable`.
      { id: HUGE, path: layout.modelPath, sizeBytes: 4096 * GIB, contextTokens: 200_000 },
      { id: TINY, path: layout.modelPath, sizeBytes: 1 * GIB, contextTokens: 200_000 },
    ],
    slots: createSlotQueue(),
  });
})();

function git(cwd: string, args: string[]): void {
  const run = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr}`);
}

function sourceRepo(): string {
  const repo = join(tempDir('own-refused-repo-'), 'src');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '--quiet', '--initial-branch', 'main']);
  git(repo, ['config', 'user.name', 'own-refused-test']);
  git(repo, ['config', 'user.email', 'own-refused@example.invalid']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(repo, 'README.md'), 'own refused loop\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '--quiet', '-m', 'init']);
  return repo;
}

beforeAll(async () => {
  live = liveRoot('own-refused-live-');
  core = await bootCore({
    home: join(root, 'core'),
    build: 'own-refused-loop',
    panelAppData: null,
    loginPath: async () => ({
      path: process.env.PATH ?? '',
      source: 'known-dirs',
      reason: 'test login path',
    }),
    loop: { pin: () => livePin(live), sweepMs: 100 },
    routes: createRouteRegistry([route]),
  });
  await writeLibraryScenario(core.layout.scenarios, MINI_SCENARIO);
}, 60_000);

afterAll(async () => {
  await core?.stop().catch(() => undefined);
  await stopLeaseServers(root);
  for (const r of await liveRunnerFiles(layout.vramDir)) process.kill(r.pid);
}, 120_000);

/** Команда через API ядра — тот же вход, что у панели. */
async function command(taskId: string, kind: string, fields: Record<string, unknown> = {}) {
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
  if (res.status !== 200) throw new Error(`${kind} → ${res.status}: ${await res.text()}`);
}

const lines = (t: LiveTask): JournalLine[] => readJournalLines(t.dir, t.taskId).lines;
const signals = (t: LiveTask, id: string) =>
  lines(t).filter((l) => l.kind === 'signal' && (l.data as { signal: string }).signal === id);

async function until<T>(probe: () => T | undefined, what: () => string, ms = 60_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(what());
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function ownTask(model: string): Promise<LiveTask> {
  return core.registry.create({
    ...CREATED,
    repos: [{ repoKey: 'r1', path: sourceRepo(), baseRef: 'main' }],
    allowedRoutes: [
      { adapter: claudeRunFacts.id, route: { kind: 'local', id: ROUTE }, modelPattern: model },
    ],
  });
}

const tail = (t: LiveTask) => (): string =>
  lines(t)
    .slice(-30)
    .map((l) => `${l.kind} ${JSON.stringify(l.data).slice(0, 300)}`)
    .join('\n');

const quiet: RouteRecorder = {
  decision: () => undefined,
  created: () => undefined,
  verified: () => undefined,
  leak: () => undefined,
};

describe('local:own refusals on the booted loop: route_unavailable ends the step no-route; a cancelled task aborts its route wait', () => {
  it('route_unavailable three times → three session-refused signals, the step ends failed no-route (environment), no fresh attempt, no point 6', async () => {
    const task = await ownTask(HUGE);
    await command(task.taskId, 'launch');
    const ended = await until(
      () => lines(task).find((l) => l.kind === 'step.ended'),
      () => `no step.ended\n${tail(task)()}`,
    );
    expect(ended.data).toMatchObject({ outcome: 'failed' });
    expect((ended.data as { reason: string }).reason).toMatch(
      new RegExp(
        `^no-route: session refused ${SESSION_REFUSALS_CAP} times: session road refused: route_unavailable: `,
      ),
    );
    const refusals = signals(task, SESSION_REFUSED_SIGNAL).filter((l) => l.stepId === ended.stepId);
    expect(refusals.map((l) => (l.data as { detail: string }).detail.split(':')[0])).toEqual([
      '1/3',
      '2/3',
      '3/3',
    ]);
    // Сбой среды — не «модель не дала исхода»: свежей попытки и вопроса точки 6 нет.
    await until(
      () => lines(task).find((l) => l.kind === 'task.ended'),
      () => `no task.ended\n${tail(task)()}`,
    );
    const all = lines(task);
    expect(all.filter((l) => l.kind === 'step.started')).toHaveLength(1);
    expect(all.some((l) => l.kind === 'human.asked')).toBe(false);
    expect(all.some((l) => l.kind === 'session.started')).toBe(false);
  }, 120_000);

  it('the task is cancelled while its step waits for the own slot: the wait is aborted, no refusal counted, no lease taken after the task ended', async () => {
    // Слот держит чужая аренда — шаг задачи ждёт его в `acquire`.
    const holder: RouteLease = await route.acquire({ taskId: 'holder', model: TINY }, quiet);
    let released = false;
    try {
      const task = await ownTask(TINY);
      await command(task.taskId, 'launch');
      // Совместимость решена — дальше аренда: шаг стоит в ожидании слота, аренды у задачи нет.
      await until(
        () =>
          lines(task).find(
            (l) => l.kind === 'decision' && (l.data as { class: string }).class === 'compat',
          ),
        () => `no compat decision\n${tail(task)()}`,
      );
      await new Promise((r) => setTimeout(r, 2_000));
      expect(signals(task, 'route-lease')).toEqual([]);
      await command(task.taskId, 'cancel', { reason: 'test cancel' });
      await until(
        () => lines(task).find((l) => l.kind === 'task.ended'),
        () => `no task.ended\n${tail(task)()}`,
      );
      await new Promise((r) => setTimeout(r, 1_000));
      // Слот свободен: ждущий, которого не сняли, взял бы его и поднял сервер уже после конца задачи.
      await route.release(holder, quiet);
      released = true;
      await new Promise((r) => setTimeout(r, 3_000));
      expect(signals(task, 'route-lease')).toEqual([]);
      expect(signals(task, SESSION_REFUSED_SIGNAL)).toEqual([]);
      expect(lines(task).some((l) => l.kind === 'session.started')).toBe(false);
    } finally {
      if (!released) await route.release(holder, quiet);
    }
  }, 120_000);
});
