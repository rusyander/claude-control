import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { claudeRunFacts } from '@agentdeck/providers/claude';
import { liveRoot, livePin, type LiveRoot } from '../../adapters/conformance/__fixtures__/live.ts';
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
import { bootCore, type BootedCore } from '../boot.ts';

/**
 * Немой старт и хуки SessionStart (ревью 16.11): настоящий Claude с долгим хуком старта пишет
 * `system hook_started` на 0.8 с и молчит до конца хука (`queued` на 9.2 с при хуке в 8 с). Такой
 * CLI жив и прочтёт вводную — немым стартом он не судится, даже когда хук дольше срока немоты.
 *
 * Настоящие: загрузка ядра, дирижёр, дорога сессии, хост сессии, насос, переходник Claude,
 * наблюдатель со своим таймером. Подставной — только CLI под именем `claude` (`replay-cli.mjs`):
 * `REPLAY_HOOK_MS` — строка `hook_started` сразу, затем ни строки записи столько мс. Срок немоты
 * укорочен до 1.5 с, хук — 8 с (больше пяти сроков), всё остальное — значения ядра.
 */

const MUTE_MS = 1_500;
const HOOK_MS = 8_000;

let core: BootedCore;
let live: LiveRoot;

function git(cwd: string, args: string[]): void {
  const run = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr}`);
}

function sourceRepo(): string {
  const repo = join(tempDir('mute-hooks-repo-'), 'src');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '--quiet', '--initial-branch', 'main']);
  git(repo, ['config', 'user.name', 'mute-hooks-test']);
  git(repo, ['config', 'user.email', 'mute-hooks@example.invalid']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(repo, 'README.md'), 'mute hooks\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '--quiet', '-m', 'init']);
  return repo;
}

beforeAll(async () => {
  live = liveRoot('mute-hooks-live-');
  const bin = join(live.root, 'bin');
  mkdirSync(bin, { recursive: true });
  installReplay(bin, claudeRunFacts.binary.command);
  core = await bootCore({
    home: join(tempDir('mute-hooks-core-'), 'core'),
    build: 'mute-start-hooks',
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
        REPLAY_HOOK_MS: String(HOOK_MS),
        REPLAY_MAX_MS: '120000',
      }),
      pathPrefix: [bin, dirname(process.execPath)],
      sweepMs: 100,
    },
    observer: { muteStartMs: MUTE_MS },
  });
}, 60_000);

afterAll(async () => {
  await core?.stop().catch(() => undefined);
}, 60_000);

/** Запуск задачи командой через API ядра — тот же вход, что у панели. */
async function launch(taskId: string): Promise<void> {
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

describe('stage 8 mute start and start hooks on the booted loop: a CLI alive in its SessionStart hooks is never a failed start', () => {
  it('stage 8 mute start hooks loop: claude prints hook_started and stays silent 8 s (5× the mute deadline) after its brief — the same session lives on, its CLI speaks after the hook, no mute-start, one session, one step', async () => {
    await writeLibraryScenario(core.layout.scenarios, MINI_SCENARIO);
    const task = await core.registry.create({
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
    await launch(task.taskId);
    const started = await until(
      () => lines(task).find((l) => l.kind === 'session.started'),
      () => `no session\n${why()}`,
    );
    const sessionId = started.sessionId!;
    // Исход — первое из двух: слово CLI этой сессии после хука или её немой старт.
    const outcome = await until(
      () =>
        lines(task).find(
          (l) =>
            l.sessionId === sessionId &&
            (l.kind.startsWith('turn.') ||
              l.kind === 'tool.event' ||
              (l.kind === 'session.transition' &&
                (l as JournalLine<'session.transition'>).data.event === 'mute-start')),
        ),
      () => `neither a word nor mute-start\n${why()}`,
      90_000,
    );
    const all = lines(task);
    expect(transitions(all, sessionId), why()).not.toContain('mute-start:live→ended');
    expect(outcome.kind).not.toBe('session.transition');
    const brief = all.find(
      (l) =>
        l.kind === 'brief.sent' && (l as JournalLine<'brief.sent'>).data.sessionId === sessionId,
    );
    expect(brief).toBeDefined();
    // Немота после вводной была настоящей и дольше срока: слово пришло только после хука.
    expect(outcome.at - brief!.at).toBeGreaterThanOrEqual(2 * MUTE_MS);
    expect(all.filter((l) => l.kind === 'session.started')).toHaveLength(1);
    expect(all.filter((l) => l.kind === 'step.started')).toHaveLength(1);
    expect(transitions(all, sessionId)[0]).toBe('spawned:starting→live');
  }, 150_000);
});
