import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { claudeRunFacts } from '@agentdeck/providers/claude';
import { stopSession } from '../../adapters/launcher/session-io.ts';
import { liveRoot, livePin } from '../../adapters/conformance/__fixtures__/live.ts';
import {
  fixturePath,
  installReplay,
  replayEnv,
} from '../../adapters/conformance/__fixtures__/replay.ts';
import { writeLibraryScenario } from '../../conductor/scenario/index.ts';
import { CREATED, MINI_SCENARIO, tempDir } from '../../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { loginRoute } from '../__fixtures__/road-start.ts';
import { bootCore, type BootedCore, type BootOptions } from '../boot.ts';
import { sessionDirOf } from '../conductor-wiring/session-start.ts';

/**
 * Немой старт и перезапуск ядра (ревью 16.11, 🔴): книга активности живёт в памяти, наблюдатель
 * нового ядра прикрепляется к задаче сразу при загрузке, а история потока доходит до книги только
 * при прикреплении сессии к шагу — позже (задача держится, шаг ждёт исполнителя, медленное
 * возобновление). Заговорившая до перезапуска сессия не должна судиться немым стартом.
 *
 * Настоящие: загрузка обоих ядер, дирижёр первого (запуск, вводная, хост сеанса), наблюдатель
 * второго со своим таймером и сроком немоты 1.5 с. Подставной — только CLI под именем `claude`
 * (`replay-cli.mjs`, запись живого Claude). Второе ядро грузится без исполнителя (`loop: false`):
 * прикрепления к шагу нет вовсе — это и есть удержание шага дольше срока.
 */

const MUTE_MS = 1_500;

const cores: BootedCore[] = [];
const sessionDirs: string[] = [];
afterAll(async () => {
  for (const core of cores) await core.stop().catch(() => undefined);
  // Сессия переживает остановку ядра (`keep`) — её дерево снимает тест.
  for (const dir of sessionDirs) await stopSession(dir, 'tree').catch(() => undefined);
}, 60_000);

function git(cwd: string, args: string[]): void {
  const run = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr}`);
}

function sourceRepo(): string {
  const repo = join(tempDir('mute-restart-repo-'), 'src');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '--quiet', '--initial-branch', 'main']);
  git(repo, ['config', 'user.name', 'mute-restart-test']);
  git(repo, ['config', 'user.email', 'mute-restart@example.invalid']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(repo, 'README.md'), 'mute restart\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '--quiet', '-m', 'init']);
  return repo;
}

/**
 * Первое ядро — со сроками ядра (60 с): медленный запуск под нагрузкой не убивается им немым
 * стартом, исход решает только второе ядро. `mute` — CLI немеет (вводную получил, ни байта).
 */
function replayBoot(opts: { mute?: boolean } = {}): BootOptions {
  const live = liveRoot('mute-restart-live-');
  const muteEnv: Record<string, string> = opts.mute
    ? { REPLAY_MUTE_ONCE: join(live.root, 'muted-once') }
    : {};
  const bin = join(live.root, 'bin');
  mkdirSync(bin, { recursive: true });
  installReplay(bin, claudeRunFacts.binary.command);
  return {
    home: join(tempDir('mute-restart-core-'), 'core'),
    build: 'mute-restart',
    panelAppData: null,
    loginPath: async () => ({
      path: process.env.PATH ?? '',
      source: 'known-dirs',
      reason: 'test login path',
    }),
    loop: {
      pin: () => ({
        ...livePin(
          live,
          replayEnv({
            fixture: fixturePath('claude', 'basic'),
            dump: join(live.root, 'dump.json'),
          }),
        ),
        ...muteEnv,
        REPLAY_MAX_MS: '120000',
      }),
      pathPrefix: [bin, dirname(process.execPath)],
      sweepMs: 100,
    },
  };
}

/** Второе ядро: наблюдатель со сроками 1.5 с, исполнителя нет — шаг к сессии не прикрепится. */
const secondBoot = (options: BootOptions): BootOptions => ({
  ...options,
  loop: false,
  observer: { muteStartMs: MUTE_MS, silentAfterMs: MUTE_MS },
});

async function launch(core: BootedCore, taskId: string): Promise<void> {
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
      kind: 'launch',
      target: { taskId },
      fields: {},
      proof: { nonce, page },
    }),
  });
  if (res.status !== 200) throw new Error(`launch → ${res.status}: ${await res.text()}`);
}

const lines = (t: LiveTask): JournalLine[] => readJournalLines(t.dir, t.taskId).lines;

async function until<T>(probe: () => T | undefined, what: () => string, ms = 60_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(what());
    await new Promise((r) => setTimeout(r, 100));
  }
}

const transitions = (all: JournalLine[], sessionId: string): string[] =>
  all
    .filter((l) => l.kind === 'session.transition' && l.sessionId === sessionId)
    .map((l) => {
      const d = (l as JournalLine<'session.transition'>).data;
      return `${d.event}:${d.from}→${d.to}`;
    });

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

interface FirstRun {
  options: BootOptions;
  task: LiveTask;
  sessionId: string;
  cliPid: number;
  why: () => string;
}

/**
 * Первое ядро запускает задачу и ждёт `ready` (слово CLI или его вводную), затем останавливается;
 * сессия переживает его (`keep`), её CLI жив.
 */
async function firstCore(
  opts: { mute?: boolean },
  ready: (all: JournalLine[], sessionId: string) => boolean,
): Promise<FirstRun> {
  const options = replayBoot(opts);
  const first = await bootCore(options);
  cores.push(first);
  await writeLibraryScenario(first.layout.scenarios, MINI_SCENARIO);
  const task = await first.registry.create({
    ...CREATED,
    repos: [{ repoKey: 'r1', path: sourceRepo(), baseRef: 'main' }],
    modelCeiling: null,
    allowedRoutes: [
      {
        adapter: claudeRunFacts.id,
        route: { kind: 'cli-login', id: loginRoute(claudeRunFacts.id) },
        modelPattern: '*',
      },
    ],
  });
  const why = (): string =>
    lines(task)
      .slice(-30)
      .map((l) => `${l.kind} ${JSON.stringify(l.data).slice(0, 300)}`)
      .join('\n');
  await launch(first, task.taskId);
  const started = await until(
    () => lines(task).find((l) => l.kind === 'session.started'),
    () => `no session\n${why()}`,
  );
  const sessionId = started.sessionId!;
  sessionDirs.push(sessionDirOf(task, sessionId));
  await until(
    () => (ready(lines(task), sessionId) ? true : undefined),
    () => `the first core never got ready\n${why()}`,
  );
  await first.stop();
  const cliPid = task.state.sessions[sessionId]?.cliPid;
  expect(typeof cliPid).toBe('number');
  expect(alive(cliPid!)).toBe(true);
  // Первое ядро со сроками ядра немым стартом сессию не кончило.
  expect(transitions(lines(task), sessionId), why()).toEqual(['spawned:starting→live']);
  return { options, task, sessionId, cliPid: cliPid!, why };
}

const briefSent = (all: JournalLine[], sessionId: string): boolean =>
  all.some(
    (l) => l.kind === 'brief.sent' && (l as JournalLine<'brief.sent'>).data.sessionId === sessionId,
  );

/** Отсчёт второго ядра: 4 срока немоты и тишины, с запасом на тик. */
const WAIT_MS = 4 * MUTE_MS + 1_000;

describe('stage 8 mute start across a core restart: a session opened by the previous core is never a failed start', () => {
  it('stage 8 mute start restart loop, restored rule: claude got its brief under the first core and never said a byte; the second core (mute and silent deadlines 1.5 s, no executor) watches it 4× the deadline — no mute-start, its quiet goes the silent path (silent live → quiet), the session stays open, its CLI alive', async () => {
    const run = await firstCore({ mute: true }, briefSent);
    expect(
      lines(run.task).some((l) => l.sessionId === run.sessionId && l.kind === 'turn.usage'),
    ).toBe(false);
    const second = await bootCore(secondBoot(run.options));
    cores.push(second);
    const again = second.registry.live(run.task.taskId)!;
    expect(again).toBeDefined();
    await new Promise((r) => setTimeout(r, WAIT_MS));
    expect(transitions(lines(again), run.sessionId), run.why()).toEqual([
      'spawned:starting→live',
      'silent:live→quiet',
    ]);
    expect(again.state.sessions[run.sessionId]?.state).toBe('quiet');
    expect(alive(run.cliPid)).toBe(true);
  }, 150_000);

  it('stage 8 mute start restart loop, journal seed: claude spoke under the first core (turn.usage) and its turn is over; the second core (deadlines 1.5 s, no executor) seeds the word from the journal — 4× the deadline pass with no transition at all: no mute-start, no silent without a turn of ours, its CLI alive', async () => {
    const run = await firstCore(
      {},
      (all, sessionId) =>
        all.some((l) => l.kind === 'turn.usage' && l.sessionId === sessionId) &&
        briefSent(all, sessionId),
    );
    const second = await bootCore(secondBoot(run.options));
    cores.push(second);
    const again = second.registry.live(run.task.taskId)!;
    expect(again).toBeDefined();
    await new Promise((r) => setTimeout(r, WAIT_MS));
    expect(transitions(lines(again), run.sessionId), run.why()).toEqual(['spawned:starting→live']);
    expect(again.state.sessions[run.sessionId]?.state).toBe('live');
    expect(alive(run.cliPid)).toBe(true);
  }, 150_000);
});
