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
import { sessionFile } from '../../session-host/protocol.ts';
import { loginRoute } from '../__fixtures__/road-start.ts';
import { bootCore, type BootedCore } from '../boot.ts';
import { journaledSessionDir } from '../conductor-wiring/session-start.ts';

/**
 * D4 (прогон 20.11): CLI прошёл все хуки SessionStart (7 пар `hook_started`/`hook_response`) и
 * больше не сказал ни строки — вводная до него не дошла. Голос жизни (`cli.alive`) снимал немой
 * старт навсегда, тишина шла путём `silent` → проба → `stall` показан, шаг стоял вечно. Теперь голос
 * жизни держит немой старт только пока хуки идут: все хуки ответили, эха вводной нет `muteStartMs`
 * — немой старт, новый заход шага — новая сессия.
 *
 * Настоящие: загрузка ядра, дирижёр, дорога сессии, хост сессии, насос, переходник Claude,
 * наблюдатель со своим таймером. Подставной — только CLI под именем `claude` (`replay-cli.mjs`):
 * первый запуск проходит хук (`REPLAY_MUTE_HOOKS=1`, `REPLAY_HOOK_MS`) и немеет
 * (`REPLAY_MUTE_ONCE`), следующие играют запись живого Claude. Срок немоты укорочен до 1.5 с.
 */

const MUTE_MS = 1_500;
const HOOK_MS = 300;

let core: BootedCore;
let live: LiveRoot;
let marker: string;

function git(cwd: string, args: string[]): void {
  const run = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr}`);
}

function sourceRepo(): string {
  const repo = join(tempDir('mute-hooks-done-repo-'), 'src');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '--quiet', '--initial-branch', 'main']);
  git(repo, ['config', 'user.name', 'mute-hooks-done-test']);
  git(repo, ['config', 'user.email', 'mute-hooks-done@example.invalid']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(repo, 'README.md'), 'mute hooks done\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '--quiet', '-m', 'init']);
  return repo;
}

beforeAll(async () => {
  live = liveRoot('mute-hooks-done-live-');
  const bin = join(live.root, 'bin');
  mkdirSync(bin, { recursive: true });
  installReplay(bin, claudeRunFacts.binary.command);
  marker = join(live.root, 'mute-once.pid');
  core = await bootCore({
    home: join(tempDir('mute-hooks-done-core-'), 'core'),
    build: 'mute-start-hooks-done',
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
        REPLAY_MUTE_ONCE: marker,
        REPLAY_MUTE_HOOKS: '1',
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

async function until<T>(probe: () => T | undefined, what: () => string, ms: number): Promise<T> {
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

describe('D4 mute start after start hooks on the booted loop: alive voids mute-start only while hooks run', () => {
  it('D4 mute start hooks done: the first claude runs its SessionStart hook to the end, then never echoes the brief — mute-start after muteStartMs, the attempt fails, a NEW session of the step speaks', async () => {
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
    const sessions = (): JournalLine<'session.started'>[] =>
      lines(task).filter((l) => l.kind === 'session.started') as JournalLine<'session.started'>[];
    // Открытие сессии на занятой машине — до десятков секунд (копия, снимки, хост): сроки считаются
    // от вводной, а не от запуска.
    const briefOf = (): JournalLine | undefined => lines(task).find((l) => l.kind === 'brief.sent');
    const briefLine = await until(briefOf, () => `no brief within 60 s\n${why()}`, 60_000);
    const first = sessions()[0]!;
    // Без суда немого старта сессия ушла бы в `silent` через 60 с тишины и стояла: срок — 30 с от
    // вводной, двадцать сроков немоты, и тишина до `silent` его не достаёт.
    await until(
      () =>
        transitions(lines(task), first.data.sessionId).includes('mute-start:live→ended')
          ? true
          : undefined,
      () => `no mute-start within 30 s of the brief (${briefLine.at})\n${why()}`,
      30_000,
    );
    const second = await until(
      () => sessions()[1],
      () => `no second session within 60 s of the mute-start\n${why()}`,
      60_000,
    );
    await until(
      () =>
        lines(task).find(
          (l) =>
            l.sessionId === second.data.sessionId &&
            (l.kind.startsWith('turn.') || l.kind === 'tool.event'),
        ),
      () => `the second CLI never spoke\n${why()}`,
      60_000,
    );
    const all = lines(task);
    // Немой CLI прошёл хук до конца: обе строки в его stdout, и больше ни одной.
    const stdout = readFileSync(
      sessionFile(journaledSessionDir(task, first.data.sessionId), 'stdout'),
      'utf8',
    )
      .split('\n')
      .filter((l) => l.trim() !== '')
      .map((l) => (JSON.parse(l) as { subtype?: string }).subtype);
    expect(stdout).toEqual(['hook_started', 'hook_response']);
    expect(transitions(all, first.data.sessionId)).toEqual([
      'spawned:starting→live',
      'mute-start:live→ended',
    ]);
    const brief = all.find(
      (l) =>
        l.kind === 'brief.sent' &&
        (l as JournalLine<'brief.sent'>).data.sessionId === first.data.sessionId,
    )!;
    const mute = all.find(
      (l) =>
        l.kind === 'session.transition' &&
        l.sessionId === first.data.sessionId &&
        (l as JournalLine<'session.transition'>).data.event === 'mute-start',
    )!;
    expect(mute.at - brief.at).toBeGreaterThanOrEqual(MUTE_MS - 100);
    expect(mute.at - brief.at).toBeLessThan(20_000);
    const steps = all.filter((l) => l.kind === 'step.started');
    expect(steps).toHaveLength(2);
    expect(second.data.stepId).toBe(steps[1]!.stepId);
    expect(transitions(all, second.data.sessionId)).not.toContain('mute-start:live→ended');
  }, 240_000);
});
