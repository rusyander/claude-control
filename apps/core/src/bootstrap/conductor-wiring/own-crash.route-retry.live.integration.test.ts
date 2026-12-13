import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { claudeRunFacts } from '@agentdeck/providers/claude';
import { stopSession } from '../../adapters/launcher/session-io.ts';
import { liveRoot, livePin, type LiveRoot } from '../../adapters/conformance/__fixtures__/live.ts';
import { ROUTE_FAILURES_CAP, TURN_ROUTE_FAILED_SIGNAL } from '../../conductor/run/perform.ts';
import { writeLibraryScenario } from '../../conductor/scenario/index.ts';
import { CREATED, MINI_SCENARIO, tempDir } from '../../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { crashRunner, GIB, liveRunnerFiles } from '../../routes/local/own/__fixtures__/fake-gpu.ts';
import { stopLeaseServers } from '../../routes/local/own/__fixtures__/lease-sweep.ts';
import { ownDir, ownOptions } from '../../routes/local/own/__fixtures__/own-options.ts';
import { createOwnRoute } from '../../routes/local/own/own.ts';
import { createSlotQueue } from '../../routes/local/own/slot.ts';
import { createRouteRegistry } from '../../routes/registry.ts';
import { hasCli } from '../../stub-tasks/__fixtures__/e2e/stand.ts';
import { bootCore, type BootedCore } from '../boot.ts';
import { sessionDirOf } from './session-start.ts';

/**
 * Случай P11 13.11 на полностью загруженном цикле: своя модель (`local:own`, подставной
 * маршрутизатор llama-server с настоящим процессом-раннером) падает посреди сессии НАСТОЯЩЕГО
 * `claude` — раннер снят по номеру (код ≠ 0, как CUDA illegal memory access), маршрутизатор жив и
 * отвечает «400 model is not loaded». Ход CLI кончается ошибкой API; ядро не напоминает в мёртвый
 * маршрут, а спрашивает его: `endpoint` на той же аренде перезагружает модель (`model-crashed`),
 * та же сессия продолжается и получает ответ новой модели. Нет `claude` в PATH — пропуск.
 */

const present = hasCli(claudeRunFacts.binary.command);
const ROUTE = 'local:own';
const TINY = 'tiny-model';

const root = tempDir('own-crash-retry-');
const layout = ownDir(join(root, 'own'));
let core: BootedCore;
let live: LiveRoot;
const sessionDirs: string[] = [];

const route = createOwnRoute({
  ...ownOptions(layout),
  models: [{ id: TINY, path: layout.modelPath, sizeBytes: 1 * GIB, contextTokens: 200_000 }],
  slots: createSlotQueue(),
});

function git(cwd: string, args: string[]): void {
  const run = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr}`);
}

function sourceRepo(): string {
  const repo = join(tempDir('own-crash-retry-repo-'), 'src');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '--quiet', '--initial-branch', 'main']);
  git(repo, ['config', 'user.name', 'own-crash-test']);
  git(repo, ['config', 'user.email', 'own-crash@example.invalid']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(repo, 'README.md'), 'own crash retry\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '--quiet', '-m', 'init']);
  return repo;
}

beforeAll(async () => {
  if (!present) return;
  live = liveRoot('own-crash-retry-live-');
  core = await bootCore({
    home: join(root, 'core'),
    build: 'own-crash-retry',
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
  for (const dir of sessionDirs) await stopSession(dir, 'tree').catch(() => undefined);
  await stopLeaseServers(root);
  for (const r of await liveRunnerFiles(layout.vramDir)) process.kill(r.pid);
}, 120_000);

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

async function until<T>(probe: () => T | undefined, what: () => string, ms = 150_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(what());
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe.skipIf(!present)(
  'local:own model crash mid-session on the booted loop (real claude CLI, P11 13.11)',
  () => {
    it('the runner dies under a live router after the session started: no reminder into the dead route; the endpoint reloads the model on the lease and the SAME session answers', async () => {
      const task = await core.registry.create({
        ...CREATED,
        repos: [{ repoKey: 'r1', path: sourceRepo(), baseRef: 'main' }],
        allowedRoutes: [
          { adapter: claudeRunFacts.id, route: { kind: 'local', id: ROUTE }, modelPattern: TINY },
        ],
      });
      const why = (): string =>
        lines(task)
          .slice(-30)
          .map((l) => `${l.seq} ${l.kind} ${JSON.stringify(l.data).slice(0, 300)}`)
          .join('\n');
      await command(task.taskId, 'launch');
      try {
        const started = await until(
          () => lines(task).find((l) => l.kind === 'session.started'),
          () => `no session.started\n${why()}`,
        );
        sessionDirs.push(sessionDirOf(task, started.sessionId!));
        // Модель «падает» сразу после запуска CLI — до его первого запроса.
        const runners = await liveRunnerFiles(layout.vramDir);
        expect(runners).toHaveLength(1);
        for (const r of runners) crashRunner(r.pid);
        const reminded = await until(
          () => lines(task).find((l) => l.kind === 'step.reminded'),
          () => `no step.reminded\n${why()}`,
        );
        const failed = signals(task, TURN_ROUTE_FAILED_SIGNAL);
        expect(failed, why()).toHaveLength(1);
        expect((failed[0]!.data as { detail: string }).detail).toMatch(
          new RegExp(`^1/${ROUTE_FAILURES_CAP}: API Error: 400 .*model is not loaded`),
        );
        // Спрос маршрута перезагрузил модель на той же аренде — до слова продолжения.
        const crashed = signals(task, 'model-crashed');
        expect(crashed).toHaveLength(1);
        expect(crashed[0]!.seq).toBeGreaterThan(started.seq);
        expect(crashed[0]!.seq).toBeLessThan(failed[0]!.seq);
        // Напоминание — про ход ПОСЛЕ повтора (ответ новой модели), сессия та же и одна.
        expect((reminded.data as { turnSeq: number }).turnSeq).toBeGreaterThan(failed[0]!.seq);
        const all = lines(task);
        expect(all.filter((l) => l.kind === 'session.started')).toHaveLength(1);
        expect(reminded.sessionId).toBe(started.sessionId);
        expect(all.some((l) => l.kind === 'step.ended')).toBe(false);
        expect(await liveRunnerFiles(layout.vramDir)).toHaveLength(1);
      } finally {
        if (!task.state.ended) {
          await command(task.taskId, 'cancel', { reason: 'test done' });
          await until(
            () => lines(task).find((l) => l.kind === 'task.ended'),
            () => `no task.ended\n${why()}`,
          );
        }
      }
    }, 240_000);
  },
);
