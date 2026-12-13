import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
 * Немой старт на ПОЛНОСТЬЮ загруженном цикле (прогон A2 15.11: настоящий `claude` получил вводную
 * и не сказал ни байта — шаг ждал вечно). Настоящие: загрузка ядра, дирижёр, дорога сессии, хост
 * сессии, насос, наблюдатель со своим таймером, переходник Claude (эхо отправки). Подставной —
 * только CLI под именем `claude` на PATH пина (`replay-cli.mjs`): первый запуск немеет
 * (`REPLAY_MUTE_ONCE`), следующие играют запись живого Claude. Срок немоты укорочен до 1.5 с
 * (`observer.muteStartMs`), всё остальное — значения ядра.
 */

const MUTE_MS = 1_500;

let core: BootedCore;
let live: LiveRoot;
let marker: string;

function git(cwd: string, args: string[]): void {
  const run = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr}`);
}

function sourceRepo(): string {
  const repo = join(tempDir('mute-start-repo-'), 'src');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '--quiet', '--initial-branch', 'main']);
  git(repo, ['config', 'user.name', 'mute-start-test']);
  git(repo, ['config', 'user.email', 'mute-start@example.invalid']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(repo, 'README.md'), 'mute start\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '--quiet', '-m', 'init']);
  return repo;
}

beforeAll(async () => {
  live = liveRoot('mute-start-live-');
  const bin = join(live.root, 'bin');
  mkdirSync(bin, { recursive: true });
  installReplay(bin, claudeRunFacts.binary.command);
  marker = join(live.root, 'muted-once');
  const dump = join(live.root, 'dump.json');
  core = await bootCore({
    home: join(tempDir('mute-start-core-'), 'core'),
    build: 'mute-start-loop',
    panelAppData: null,
    loginPath: async () => ({
      path: process.env.PATH ?? '',
      source: 'known-dirs',
      reason: 'test login path',
    }),
    loop: {
      pin: () => ({
        ...livePin(live, replayEnv({ fixture: fixturePath('claude', 'basic'), dump })),
        REPLAY_MUTE_ONCE: marker,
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

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const transitions = (all: JournalLine[], sessionId: string): string[] =>
  all
    .filter((l) => l.kind === 'session.transition' && l.sessionId === sessionId)
    .map((l) => {
      const d = (l as JournalLine<'session.transition'>).data;
      return `${d.event}:${d.from}→${d.to}`;
    });

describe('stage 8 mute start on the booted loop: a mute CLI after the brief is a failed start, the step is retried', () => {
  it('stage 8 mute start loop: the first claude says nothing after its brief — its session ends mute-start, the attempt fails no-outcome, a fresh attempt opens a NEW session whose CLI speaks', async () => {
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
    const second = await until(
      () => sessions()[1],
      () => `no second session\n${why()}`,
      90_000,
    );
    const first = sessions()[0]!;
    // Второй CLI заговорил: строка хода его сессии (запись живого Claude — ход не наш, но слово).
    await until(
      () =>
        lines(task).find(
          (l) =>
            l.sessionId === second.data.sessionId &&
            (l.kind.startsWith('turn.') || l.kind === 'tool.event'),
        ),
      () => `the second CLI never spoke\n${why()}`,
    );
    const all = lines(task);
    expect(existsSync(marker)).toBe(true);
    // Дерево немого CLI снято на настоящем пути: pid в метку пишет сам немой запуск.
    const mutePid = Number(readFileSync(marker, 'utf8'));
    expect(mutePid).toBeGreaterThan(0);
    expect(alive(mutePid)).toBe(false);
    // Первая сессия получила вводную и кончилась немым стартом, а не `exited`.
    const brief = all.find(
      (l) =>
        l.kind === 'brief.sent' &&
        (l as JournalLine<'brief.sent'>).data.sessionId === first.data.sessionId,
    );
    expect(brief).toBeDefined();
    expect(transitions(all, first.data.sessionId)).toEqual([
      'spawned:starting→live',
      'mute-start:live→ended',
    ]);
    // Срок немоты — настроенный, от вводной: не раньше 1.5 с и далеко до 60 с значения спеки.
    const mute = all.find(
      (l) =>
        l.kind === 'session.transition' &&
        l.sessionId === first.data.sessionId &&
        (l as JournalLine<'session.transition'>).data.event === 'mute-start',
    )!;
    expect(mute.at - brief!.at).toBeGreaterThanOrEqual(MUTE_MS - 100);
    expect(mute.at - brief!.at).toBeLessThan(20_000);
    // Попытка первой сессии выведена провалом; новый заход шага — новая сессия того же шага.
    const steps = all.filter((l) => l.kind === 'step.started');
    expect(steps).toHaveLength(2);
    expect(first.data.stepId).toBe(steps[0]!.stepId);
    expect(second.data.stepId).toBe(steps[1]!.stepId);
    const ended = all.filter((l) => l.kind === 'step.ended');
    expect(ended.map((l) => [l.stepId, (l.data as { outcome: string }).outcome])).toEqual([
      [steps[0]!.stepId, 'failed'],
    ]);
    expect((ended[0]!.data as { reason: string }).reason).toMatch(/^no-outcome:/);
    expect(transitions(all, second.data.sessionId)[0]).toBe('spawned:starting→live');
    expect(transitions(all, second.data.sessionId)).not.toContain('mute-start:live→ended');
  }, 150_000);
});
