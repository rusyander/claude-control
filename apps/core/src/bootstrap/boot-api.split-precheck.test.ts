import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createTaskRegistry, type TaskRegistry } from '../conductor/tasks.ts';
import {
  FakePort,
  stand,
  type Script,
  type Stand,
} from '../conductor/run/__fixtures__/run-harness.ts';
import { presetOf } from '../conductor/scenario/presets.ts';
import { gitRepo, testEnv, type TestEnv } from '../conductor/split/__fixtures__/split-stand.ts';
import { deps } from '../journal/__fixtures__/journal-harness.ts';
import { newId } from '../lib/ids/uuidv7.ts';
import { WindowBook } from '../economy/window/book.ts';
import { ensureCoreHome } from '../platform/core-home.ts';
import { createSessionTokens } from '../policy/session-tokens/session-tokens.ts';
import { buildCoreApi, type BootApiDeps } from './boot-api.ts';
import type { SessionRuntime } from './session-runtime.ts';
import { buildVerifierWiring } from './verifier-wiring/index.ts';

/**
 * Сухая проверка деления доходит до дороги модели ядра: `POST /v1/session/tools/step_done` через
 * настоящую сборку API (`buildCoreApi`), настоящий суд токена сессии, настоящую привязку
 * (`bindingOf`) и настоящий порт предпроверки (`splitPrecheckPort`). Без строки
 * `splitPrecheck` в `registerSessionTools` предпроверка вне тестов не запускалась бы никогда.
 * Подделана только модель: сессия плана удержана стендом, вызов `step_done` шлёт сам тест.
 */

const SCENARIO = presetOf({ id: 'feature', version: 1 })!;

let root: string;
let env: TestEnv;
let repo: string;
const apps: FastifyInstance[] = [];
const stands: Stand[] = [];

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'core-boot-split-precheck-'));
  env = testEnv(join(root, 'scenarios'));
  repo = gitRepo(root, 'mono', { 'src/a.ts': '1', 'lib/b.ts': '2' });
});
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const s of stands.splice(0)) await s.stop();
});
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

/** Задача в оценке с удержанной сессией плана; ответ — её живая задача и id сессии. */
async function heldPlan(): Promise<{ stand: Stand; sessionId: string; stepId: string }> {
  const script: Script = {
    estimate: true,
    journalSessions: true,
    repos: [{ repoKey: 'r1', path: repo, baseRef: 'main' }],
    model: { 'plan:0': 'hold' },
    maxDecisions: 200,
    portOf: (s) => new FakePort(s),
  };
  const held = await stand(SCENARIO, script);
  stands.push(held);
  const planSession = () =>
    Object.entries(held.task.state.sessions).find(
      ([, s]) => held.task.state.steps[s.stepId]?.stepDefId === 'plan' && s.state !== 'ended',
    );
  await held.until(() => planSession() !== undefined, 10_000);
  const [sessionId, session] = planSession()!;
  return { stand: held, sessionId, stepId: session.stepId };
}

async function stepDone(
  split: BootApiDeps['split'],
  units: unknown,
  repeats = 1,
  note: BootApiDeps['note'] = () => undefined,
) {
  const { stand: held, sessionId, stepId } = await heldPlan();
  const home = ensureCoreHome(join(root, `home-${newId()}`));
  const real = createTaskRegistry(home.tasks, deps());
  // Реестр отдаёт задачу стенда: она уже живая, с шагом плана и сессией в журнале.
  const registry = {
    ...real,
    live: () => held.task,
    open: async () => ({ task: held.task }),
  } as unknown as TaskRegistry;
  const coreToken = randomBytes(24).toString('base64url');
  const sessionTokens = createSessionTokens(coreToken);
  const app = buildCoreApi({
    registry,
    layout: home,
    coreToken,
    sessionTokens,
    sessions: { permitDeps: () => undefined } as unknown as SessionRuntime,
    health: { build: 'test', bootId: newId(), pid: process.pid, startedAt: 1, home: home.root },
    windows: new WindowBook(),
    note,
    verifier: buildVerifierWiring({ registry, layout: home, note }),
    split,
  });
  apps.push(app);
  const token = sessionTokens.mint({ taskId: held.taskId, sessionId });
  const send = () =>
    app.inject({
      method: 'POST',
      url: '/v1/session/tools/step_done',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        input: { stepId, outcome: 'done', requirements: [], summary: 'plan', units },
      },
    });
  type Reply = { ok: boolean; code?: string; message?: string };
  const res = await send();
  const first = { status: res.statusCode, reply: res.json() as Reply };
  // Повторные отправки того же предложения: ответы по порядку (F-179).
  const replies: Reply[] = [first.reply];
  for (let i = 1; i < repeats; i += 1) replies.push((await send()).json() as Reply);
  return { ...first, replies };
}

/** Два куска на одном файле: P39 shared-path — суд деления отказывает. */
const SHARED = [
  { name: 'api', ownedPaths: ['src/**'] },
  { name: 'web', ownedPaths: ['src/a.ts'] },
];

describe('buildCoreApi: the dry split precheck reaches step_done on the model road', () => {
  it('step_done with units sharing a path is refused split-refused over HTTP, the message names shared', async () => {
    const got = await stepDone(() => env, SHARED);
    expect(got.status).toBe(200);
    expect(got.reply.ok).toBe(false);
    expect(got.reply.code).toBe('split-refused');
    expect(got.reply.message).toMatch(/shared/);
  });

  it('F-179: the same refused proposal sent again is split-identical without a new judgement, then after the limit the old road', async () => {
    // Предел отказов шага — три; повтор того же предложения не тратит отказ, но и его число ограничено.
    // Суд деления читает каталог сценариев при каждом суждении: чтение каталога = одно суждение.
    let judgements = 0;
    const counted = {
      ...env,
      get libraryDir(): string {
        judgements += 1;
        return env.libraryDir;
      },
    } as TestEnv;
    const got = await stepDone(() => counted, SHARED, 8);
    const codes = got.replies.map((r) => r.code);
    // Отказ судится один раз; повторы того же предложения суда не вызывают совсем.
    expect(judgements).toBe(codes.filter((c) => c === 'split-refused').length);
    expect(judgements).toBe(1);
    expect(codes[0]).toBe('split-refused');
    expect(codes[1]).toBe('split-identical');
    expect(codes.filter((c) => c === 'split-identical').length).toBeLessThanOrEqual(3);
    expect(codes.at(-1)).not.toBe('split-identical');
  });

  it('F-207: a precheck that throws leaves the old road (accepted) but is named in the core log, not swallowed', async () => {
    const notes: { event: string; data: Record<string, unknown> }[] = [];
    const broken = {
      get libraryDir(): string {
        throw new Error('scenario library unreadable');
      },
    } as unknown as ReturnType<BootApiDeps['split']>;
    const got = await stepDone(
      () => broken,
      SHARED,
      1,
      (event, data) => void notes.push({ event, data }),
    );
    expect(got.reply.ok).toBe(true);
    expect(notes.find((n) => n.event === 'split-precheck-failed')?.data).toEqual({
      error: 'scenario library unreadable',
    });
  });

  it('no split environment: no precheck runs, the step_done is accepted (not any other error)', async () => {
    const got = await stepDone(() => undefined, SHARED);
    expect(got.status).toBe(200);
    // Не только «не split-refused»: схема или 500 тоже дали бы не тот код (F-180).
    expect(got.reply.code).toBeUndefined();
    expect(got.reply.ok).toBe(true);
  });
});
