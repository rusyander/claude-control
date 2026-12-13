import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { setStoredKey } from '@agentdeck/keys/provider-keys';
import { claudeRunFacts } from '@agentdeck/providers/claude';
import { startStubModel, type StubModel } from '@agentdeck/stub-model';
import { stopSession } from '../../adapters/launcher/session-io.ts';
import { liveRoot, livePin, type LiveRoot } from '../../adapters/conformance/__fixtures__/live.ts';
import {
  REMINDER_TEXT,
  ROUTE_FAILURES_CAP,
  ROUTE_RESUME_TEXT,
  TURN_ROUTE_FAILED_SIGNAL,
} from '../../conductor/run/perform.ts';
import { writeLibraryScenario } from '../../conductor/scenario/index.ts';
import { startHopHost, type RunningHopHost } from '../../hop-host/host.ts';
import { CREATED, MINI_SCENARIO, tempDir } from '../../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { hasCli } from '../../stub-tasks/__fixtures__/e2e/stand.ts';
import { bootCore, type BootedCore } from '../boot.ts';
import { sessionDirOf } from './session-start.ts';

/**
 * Ход, кончившийся ошибкой API посреди сессии, — сбой маршрута, а не «модель не дала исхода»
 * (прогон P11 13.11: модель упала под маршрутизатором, CLI получил «400 model is not loaded», ядро
 * трижды напомнило в тот же мёртвый маршрут и кончило шаг «no-outcome»). НАСТОЯЩИЙ `claude` дорогой
 * ядра через настоящий хост звеньев к подставной модели, которая отвечает 400 «model is not
 * running» (тело сборки llama-server 11583). Сколько раз CLI сам повторит 400 до конца хода — его
 * дело: модель отказывает, пока до неё не дошло слово продолжения ядра. Нет `claude` в PATH — пропуск.
 */

const present = hasCli(claudeRunFacts.binary.command);
const KEY = ['sk-', 'route', '-error-0123456789'].join('');
const ROUTE = 'api-key:endpoint:a';
const FAILURE = 'model is not running';
/** Каталог для записи потока CLI (фикстура переходника); нет — поток не копируется. */
const CAPTURE = process.env.AGENTDECK_ROUTE_ERROR_CAPTURE;

/** Что модель делает с основным запросом сессии (с инструментами) по его текстам. */
type Plan = (texts: string) => 'error' | 'text';
let plan: Plan = () => 'text';
/** Тексты основных запросов по порядку — что дошло до модели (все сессии файла). */
const mainTexts: string[] = [];

let stub: StubModel;
let host: RunningHopHost;
let core: BootedCore;
let live: LiveRoot;
const sessionDirs: string[] = [];

function git(cwd: string, args: string[]): void {
  const run = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr}`);
}

function sourceRepo(): string {
  const repo = join(tempDir('route-error-repo-'), 'src');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '--quiet', '--initial-branch', 'main']);
  git(repo, ['config', 'user.name', 'route-error-test']);
  git(repo, ['config', 'user.email', 'route-error@example.invalid']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(repo, 'README.md'), 'route error\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '--quiet', '-m', 'init']);
  return repo;
}

beforeAll(async () => {
  if (!present) return;
  stub = await startStubModel({
    script: (ctx) => {
      if (ctx.info.tools.length === 0) return { text: 'side answer' };
      const texts = ctx.info.userTexts.join('\n');
      mainTexts.push(texts);
      return plan(texts) === 'error'
        ? { error: { status: 400, message: FAILURE, type: 'invalid_request_error' } }
        : { text: 'answer after the route came back' };
    },
    route: (request) =>
      request.path.endsWith('/models') ? { body: { data: [{ id: 'stub-model' }] } } : undefined,
  });
  const appData = tempDir('route-error-panel-');
  writeFileSync(
    join(appData, 'state.json'),
    JSON.stringify({
      settings: {
        dlp: { enabled: false },
        endpointProfiles: [
          { id: 'a', name: 'A', baseUrl: `${stub.baseUrl}/v1`, apiKind: 'openai-compat' },
        ],
      },
    }),
  );
  setStoredKey(appData, 'endpoint:a', KEY);
  live = liveRoot('route-error-live-');
  core = await bootCore({
    home: join(tempDir('route-error-core-'), 'core'),
    build: 'route-error-live',
    panelAppData: appData,
    loginPath: async () => ({
      path: process.env.PATH ?? '',
      source: 'known-dirs',
      reason: 'test login path',
    }),
    loop: { pin: () => livePin(live), sweepMs: 100 },
  });
  host = await startHopHost({ home: core.layout.root, panelAppData: appData, retryPauseMs: 10 });
  await writeLibraryScenario(core.layout.scenarios, MINI_SCENARIO);
}, 60_000);

afterAll(async () => {
  await core?.stop().catch(() => undefined);
  for (const dir of sessionDirs) await stopSession(dir, 'tree').catch(() => undefined);
  await host?.close();
  await stub?.close();
}, 60_000);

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
const signalOf = (l: JournalLine): string | undefined =>
  l.kind === 'signal' ? (l.data as { signal: string }).signal : undefined;
const detailOf = (l: JournalLine): string => (l.data as { detail: string }).detail;

async function until<T>(probe: () => T | undefined, what: () => string, ms = 150_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(what());
    await new Promise((r) => setTimeout(r, 100));
  }
}

interface Launched {
  task: LiveTask;
  why: () => string;
  /** Основные запросы сессии этой задачи (бриф с её `stepId` — в каждом запросе разговора). */
  mine: () => string[];
  end: () => Promise<void>;
}

async function launched(): Promise<Launched> {
  const task = await core.registry.create({
    ...CREATED,
    repos: [{ repoKey: 'r1', path: sourceRepo(), baseRef: 'main' }],
    modelCeiling: 'stub-model',
    allowedRoutes: [
      { adapter: claudeRunFacts.id, route: { kind: 'api-key', id: ROUTE }, modelPattern: '*' },
    ],
  });
  const why = (): string =>
    lines(task)
      .slice(-30)
      .map((l) => `${l.seq} ${l.kind} ${JSON.stringify(l.data).slice(0, 300)}`)
      .join('\n');
  const mine = (): string[] => {
    const step = lines(task).find((l) => l.kind === 'step.started');
    return step ? mainTexts.filter((t) => t.includes(`agentdeck-step: ${step.stepId}`)) : [];
  };
  const end = async (): Promise<void> => {
    const session = lines(task).find((l) => l.kind === 'session.started');
    if (session?.sessionId) {
      const dir = sessionDirOf(task, session.sessionId);
      sessionDirs.push(dir);
      if (CAPTURE) copyFileSync(join(dir, 'stdout.log'), join(CAPTURE, `${task.taskId}.log`));
    }
    if (task.state.ended) return;
    await command(task.taskId, 'cancel', { reason: 'test done' });
    await until(
      () => lines(task).find((l) => l.kind === 'task.ended'),
      () => `no task.ended\n${why()}`,
    );
  };
  await command(task.taskId, 'launch');
  return { task, why, mine, end };
}

describe.skipIf(!present)(
  'a turn ending in an API error is a route failure (real claude CLI)',
  () => {
    it('400 «model is not running» mid-session: no reminder into it, the route is consulted and the SAME session resumes; the round is not spent', async () => {
      plan = (texts) => (texts.includes(ROUTE_RESUME_TEXT) ? 'text' : 'error');
      const run = await launched();
      try {
        const { task, why } = run;
        // Ответ после возврата маршрута — текст без step_done: дальше обычное напоминание ЭТОГО хода.
        const reminded = await until(
          () => lines(task).find((l) => l.kind === 'step.reminded'),
          () => `no step.reminded\n${why()}`,
        );
        const all = lines(task);
        const failed = all.filter((l) => signalOf(l) === TURN_ROUTE_FAILED_SIGNAL);
        expect(failed, why()).toHaveLength(1);
        expect(detailOf(failed[0]!)).toMatch(
          new RegExp(`^1/${ROUTE_FAILURES_CAP}: API Error: 400 .*${FAILURE}`),
        );
        // Напоминание — только после повтора и про ход ПОСЛЕ него, не про ход с ошибкой.
        expect(reminded.seq).toBeGreaterThan(failed[0]!.seq);
        expect((reminded.data as { turnSeq: number }).turnSeq).toBeGreaterThan(failed[0]!.seq);
        // До модели дошло слово продолжения раньше любого напоминания; сессия одна.
        const mine = run.mine();
        const resumed = mine.findIndex((t) => t.includes(ROUTE_RESUME_TEXT));
        const nudged = mine.findIndex((t) => t.includes(REMINDER_TEXT));
        expect(resumed).toBeGreaterThan(0);
        if (nudged !== -1) expect(nudged).toBeGreaterThan(resumed);
        const started = all.filter((l) => l.kind === 'session.started');
        expect(started).toHaveLength(1);
        expect(failed[0]!.sessionId).toBe(started[0]!.sessionId);
        expect(all.some((l) => l.kind === 'step.ended')).toBe(false);
      } finally {
        await run.end();
      }
    }, 240_000);

    it('the route keeps answering 400: no reminders at all, three turn-route-failed lines, the step ends no-route naming the error, no fresh round, no point 6', async () => {
      plan = () => 'error';
      const run = await launched();
      try {
        const { task, why } = run;
        const ended = await until(
          () => lines(task).find((l) => l.kind === 'step.ended'),
          () => `no step.ended\n${why()}`,
        );
        expect(ended.data, why()).toMatchObject({ outcome: 'failed' });
        expect((ended.data as { reason: string }).reason).toMatch(
          new RegExp(
            `^no-route: turn failed on the route ${ROUTE_FAILURES_CAP} times: API Error: 400 .*${FAILURE}`,
          ),
        );
        await until(
          () => lines(task).find((l) => l.kind === 'task.ended'),
          () => `no task.ended\n${why()}`,
        );
        const all = lines(task);
        const failed = all.filter((l) => signalOf(l) === TURN_ROUTE_FAILED_SIGNAL);
        expect(failed.map((l) => detailOf(l).split(':')[0])).toEqual(['1/3', '2/3', '3/3']);
        expect(all.some((l) => l.kind === 'step.reminded')).toBe(false);
        expect(run.mine().some((t) => t.includes(REMINDER_TEXT))).toBe(false);
        expect(run.mine().filter((t) => t.includes(ROUTE_RESUME_TEXT)).length).toBeGreaterThan(0);
        // Сбой среды — не «модель не дала исхода»: свежей попытки и вопроса точки 6 нет.
        expect(all.filter((l) => l.kind === 'step.started')).toHaveLength(1);
        expect(all.some((l) => l.kind === 'human.asked')).toBe(false);
        expect(all.filter((l) => l.kind === 'session.started')).toHaveLength(1);
      } finally {
        await run.end();
      }
    }, 240_000);
  },
);
