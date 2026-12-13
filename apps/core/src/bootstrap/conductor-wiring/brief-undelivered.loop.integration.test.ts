import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { claudeRunFacts } from '@agentdeck/providers/claude';
import { ioFault } from '../../adapters/conformance/__fixtures__/io-fault.ts';
import { liveRoot, livePin, type LiveRoot } from '../../adapters/conformance/__fixtures__/live.ts';
import {
  fixturePath,
  installReplay,
  replayEnv,
} from '../../adapters/conformance/__fixtures__/replay.ts';
import { SESSION_REFUSED_SIGNAL } from '../../conductor/run/perform.ts';
import { writeLibraryScenario } from '../../conductor/scenario/index.ts';
import { CREATED, MINI_SCENARIO, tempDir } from '../../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { loginRoute } from '../__fixtures__/road-start.ts';
import { bootCore, type BootedCore } from '../boot.ts';

vi.mock('node:fs', async (orig) =>
  (await import('../../adapters/conformance/__fixtures__/io-fault.ts')).faultyFs(await orig()),
);

/**
 * D4 (прогон 20.11), сторона дирижёра: вводная, которую насос не донёс до CLI, оставляла шаг
 * `running` навсегда — отказ отправки доходил до цикла только строкой `perform.failed` в core.jsonl,
 * а CLI, прошедший хуки SessionStart (`cli.alive`), немым стартом не судился. Теперь отказ отправки
 * вводной снимает сессию и возвращает отказ дороги: строка `session-refused` в журнале задачи и
 * новая сессия того же шага.
 *
 * Настоящие: загрузка ядра, дирижёр, дорога сессии, хост сессии, насос, переходник Claude,
 * наблюдатель. Подставные — CLI под именем `claude` (`replay-cli.mjs`, с хуком старта, чтобы голос
 * жизни был) и граница файловой системы: первая запись строки `send` в `core-io.jsonl` падает EIO
 * (`io-fault.ts`), и вводная не уходит в хост. Срок немоты — значение ядра (60 с), ожидания второй
 * сессии длиннее его (60 с до первой, 120 с до второй): по сроку немой старт от отказа не отличить,
 * поэтому причину снятия называют проверки ниже — одна строка `session-refused` и ни одного перехода
 * `mute-start` у первой сессии.
 */

const HOOK_MS = 300;

let core: BootedCore;
let live: LiveRoot;

function git(cwd: string, args: string[]): void {
  const run = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr}`);
}

function sourceRepo(): string {
  const repo = join(tempDir('brief-undelivered-repo-'), 'src');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '--quiet', '--initial-branch', 'main']);
  git(repo, ['config', 'user.name', 'brief-undelivered-test']);
  git(repo, ['config', 'user.email', 'brief-undelivered@example.invalid']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(repo, 'README.md'), 'brief undelivered\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '--quiet', '-m', 'init']);
  return repo;
}

beforeAll(async () => {
  live = liveRoot('brief-undelivered-live-');
  const bin = join(live.root, 'bin');
  mkdirSync(bin, { recursive: true });
  installReplay(bin, claudeRunFacts.binary.command);
  core = await bootCore({
    home: join(tempDir('brief-undelivered-core-'), 'core'),
    build: 'brief-undelivered',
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
  });
}, 60_000);

afterAll(async () => {
  ioFault.sends = 0;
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

describe('D4 undelivered brief on the booted loop: a rejected brief send is a session refusal, never a hung step', () => {
  it('D4 brief undelivered loop: the brief send fails before the host (core-io EIO) after the CLI ran its start hook — the session is ended, session-refused 1/3 is journaled, the SAME step opens a NEW session whose CLI speaks', async () => {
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
        .join('\n') +
      `\n--- core.jsonl ---\n${readFileSync(join(core.layout.logs, 'core.jsonl'), 'utf8')
        .split('\n')
        .slice(-25)
        .map((s) => s.slice(0, 400))
        .join('\n')}`;
    ioFault.sends = 1;
    await launch(task.taskId);
    const sessions = (): JournalLine<'session.started'>[] =>
      lines(task).filter((l) => l.kind === 'session.started') as JournalLine<'session.started'>[];
    // Открытие сессии на занятой машине — до десятков секунд (копия, снимки, хост): сроки по этапам.
    // Вторая — после отказа первой и нового открытия: на параллельном прогоне загруженных ядер
    // выходило за 60 с (замер 22.11: повтор шага на 55-й секунде работы), срок — 120 с.
    await until(
      () => sessions()[0],
      () => `no first session within 60 s\n${why()}`,
      60_000,
    );
    const second = await until(
      () => sessions()[1],
      () => `no second session within 120 s of the first\n${why()}`,
      120_000,
    );
    const first = sessions()[0]!;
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
    expect(ioFault.sends).toBe(0);
    // Тот же шаг, без конца попытки: отказ дороги повторяет шаг новой сессией.
    const steps = all.filter((l) => l.kind === 'step.started');
    expect(steps).toHaveLength(1);
    expect(first.data.stepId).toBe(steps[0]!.stepId);
    expect(second.data.stepId).toBe(steps[0]!.stepId);
    const refusals = all
      .filter(
        (l) =>
          l.kind === 'signal' &&
          (l as JournalLine<'signal'>).data.signal === SESSION_REFUSED_SIGNAL,
      )
      .map((l) => (l as JournalLine<'signal'>).data.detail);
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toMatch(/^1\/3: brief-undelivered: .*EIO/);
    // Первая сессия снята дирижёром, а не немым стартом.
    const firstMoves = transitions(all, first.data.sessionId);
    expect(firstMoves).not.toContain('mute-start:live→ended');
    expect(task.state.sessions[first.data.sessionId]?.state).toBe('ended');
    expect(all.filter((l) => l.kind === 'step.ended' && l.at <= second.at)).toHaveLength(0);
    // Журнал не называет отосланной вводную, которая не дошла (остаток D4): `brief.sent` — только
    // у второй сессии, чья вводная дошла; первая собрана, но записи в хост не было.
    const briefs = all
      .filter((l) => l.kind === 'brief.sent')
      .map((l) => (l as JournalLine<'brief.sent'>).data.sessionId);
    expect(briefs).toEqual([second.data.sessionId]);
  }, 300_000);
});
