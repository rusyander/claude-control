import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { bindingOf } from '../conductor/model-tools/binding.ts';
import type { Stand } from '../conductor/run/__fixtures__/run-harness.ts';
import {
  PIECE,
  runDelegation,
  STAND_REGISTRY,
  type DelegationRun,
} from '../conductor/run/__fixtures__/delegation-stand.ts';
import { createTaskRegistry, type TaskRegistry } from '../conductor/tasks.ts';
import { deps } from '../journal/__fixtures__/journal-harness.ts';
import { newId } from '../lib/ids/uuidv7.ts';
import { WindowBook } from '../economy/window/book.ts';
import { ensureCoreHome } from '../platform/core-home.ts';
import { createSessionTokens } from '../policy/session-tokens/session-tokens.ts';
import { buildCoreApi, type BootApiDeps } from './boot-api.ts';
import type { SessionRuntime } from './session-runtime.ts';
import { buildVerifierWiring } from './verifier-wiring/index.ts';

/**
 * `hand_off.check` сверяется с реестром проверок на дороге модели ядра (этап 18, P228): вызов
 * `POST /v1/session/tools/hand_off` через настоящую сборку API (`buildCoreApi`), настоящий суд
 * токена сессии и настоящий вход инструментов. Реестр приходит строкой `checkRegistry` сборки; без
 * неё передача идёт, а ответ называет, что проверка не сверена. Подделана только модель: сессия
 * шага работы удержана стендом (цикл дирижёра настоящий), вызовы шлёт сам тест.
 */

let root: string;
const apps: FastifyInstance[] = [];
let run: DelegationRun | null = null;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'core-boot-hand-off-check-'));
});
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  await run?.stub.close();
  run = null;
});
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

type Reply = { ok: boolean; code?: string; result?: { checkValidated?: unknown } };

async function handOffOverHttp(
  checkRegistry: BootApiDeps['checkRegistry'],
  check: string,
  /** Правка свёртки задачи перед вызовом (стенд не создаёт задачу без репозитория). */
  beforeCall?: (state: Stand['task']['state']) => void,
): Promise<Reply> {
  let reply: Reply | null = null;
  run = await runDelegation({
    unitRole: 'implement',
    unitPaths: [PIECE],
    untilMs: 30_000,
    timeoutMs: 10_000,
    model: { 'work:0': 'hold' },
    drive: async (s: Stand) => {
      const live = () =>
        Object.entries(s.task.state.sessions).find(
          ([, sess]) =>
            s.task.state.steps[sess.stepId]?.stepDefId === 'work' && sess.state !== 'ended',
        );
      await s.until(() => live() !== undefined, 10_000);
      const [sessionId, sess] = live()!;
      const home = ensureCoreHome(join(root, `home-${newId()}`));
      const real = createTaskRegistry(home.tasks, deps());
      const registry = {
        ...real,
        live: () => s.task,
        open: async () => ({ task: s.task }),
      } as unknown as TaskRegistry;
      const coreToken = randomBytes(24).toString('base64url');
      const sessionTokens = createSessionTokens(coreToken);
      const note = () => undefined;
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
        split: () => undefined,
        ...(checkRegistry ? { checkRegistry } : {}),
      });
      apps.push(app);
      beforeCall?.(s.task.state);
      const token = sessionTokens.mint({ taskId: s.taskId, sessionId });
      const res = await app.inject({
        method: 'POST',
        url: '/v1/session/tools/hand_off',
        headers: { authorization: `Bearer ${token}` },
        payload: { input: { what: 'set a to 3', paths: [PIECE], check } },
      });
      reply = res.json() as Reply;
      expect(bindingOf(s.task, sessionId)).toHaveProperty('binding');
      s.port.act(sess.stepId, 'claim');
    },
  });
  return reply!;
}

describe('buildCoreApi: hand_off check against the registry on the model road', () => {
  it('a registry in the build refuses a check it does not know with hand-off-check', async () => {
    const got = await handOffOverHttp(() => ({ value: STAND_REGISTRY }), 'no-such-check');
    expect(got).toMatchObject({ ok: false, code: 'hand-off-check' });
    expect(Object.keys(run!.stand.task.state.handOffs ?? {})).toHaveLength(0);
  }, 60_000);

  it('a registry in the build lets a known check through and says it was validated', async () => {
    const got = await handOffOverHttp(() => ({ value: STAND_REGISTRY }), 'unit-tests');
    expect(got).toMatchObject({ ok: true, result: { checkValidated: true } });
  }, 60_000);

  it('F-178: a registry with no checks refuses any check and says the registry has none', async () => {
    const got = await handOffOverHttp(
      () => ({ value: { ...STAND_REGISTRY, checks: [] } }),
      'unit-tests',
    );
    expect(got).toMatchObject({ ok: false, code: 'hand-off-check' });
    expect(JSON.stringify(got)).toContain('the registry has no checks');
  }, 60_000);

  it('F-178: a registry that is not read yet (unknown) opens the hand-off, the reply names why it is not validated', async () => {
    const got = await handOffOverHttp(() => ({ unknown: 'not read yet' }), 'no-such-check');
    expect(got).toMatchObject({
      ok: true,
      result: { checkValidated: 'not validated: not read yet' },
    });
  }, 60_000);

  it('F-189: a registry whose read answers absent opens the hand-off, the reply names the registry as absent', async () => {
    const got = await handOffOverHttp(() => ({ absent: true }), 'unit-tests');
    expect(got).toMatchObject({
      ok: true,
      result: { checkValidated: 'not validated: check registry is absent' },
    });
  }, 60_000);

  it('F-189: a unit whose repository is not a repository of the task opens the hand-off, the reply names that', async () => {
    const got = await handOffOverHttp(
      () => ({ value: STAND_REGISTRY }),
      'unit-tests',
      (state) => {
        state.created = { ...state.created!, repos: [] };
      },
    );
    expect(got).toMatchObject({ ok: true });
    expect(String((got.result as { checkValidated?: unknown }).checkValidated)).toContain(
      'is not a repository of the task',
    );
  }, 60_000);

  it('no registry in the build: the hand-off opens and the reply names the check as not validated', async () => {
    const got = await handOffOverHttp(undefined, 'no-such-check');
    expect(got).toMatchObject({
      ok: true,
      result: { checkValidated: 'not validated: check registry is not wired' },
    });
  }, 60_000);
});
