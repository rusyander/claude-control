import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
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
 * Остаток D4: хуки SessionStart дольше порога тишины. Пока хук идёт, немая сессия с отосланной
 * вводной идёт тишиной — `silent` → `quiet`; хук ответил, эха нет — немой старт. Раньше машина
 * сессии разрешала `mute-start` только из `live`, тик в `quiet` его не судил: сессия стояла в
 * тишине до порога пробы (10 мин), шаг не повторялся. Теперь `mute-start` quiet → ended.
 *
 * Настоящие: загрузка ядра, дирижёр, дорога сессии, хост сессии, насос, переходник Claude,
 * наблюдатель со своим таймером и машина сессии контракта (строка журнала проверяется ею).
 * Подставной — только CLI под именем `claude` (`replay-cli.mjs`): первый запуск проходит хук
 * (`REPLAY_MUTE_HOOKS=1`, `REPLAY_HOOK_MS`) и немеет (`REPLAY_MUTE_ONCE`), следующие играют запись
 * живого Claude. Сроки укорочены: тишина 1 с, немота 1.5 с, хук 8 с — дольше обоих.
 */

const SILENT_MS = 1_000;
const MUTE_MS = 1_500;
const HOOK_MS = 8_000;
// Тик наблюдателя 1 с + порог тишины 1 с + запас: вводная записана раньше этого до конца хука —
// переход в `quiet` обязателен.
const BRIEF_LEAD_MS = 4_000;

let core: BootedCore;
let live: LiveRoot;
let marker: string;

function git(cwd: string, args: string[]): void {
  const run = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr}`);
}

function sourceRepo(): string {
  const repo = join(tempDir('mute-hooks-quiet-repo-'), 'src');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '--quiet', '--initial-branch', 'main']);
  git(repo, ['config', 'user.name', 'mute-hooks-quiet-test']);
  git(repo, ['config', 'user.email', 'mute-hooks-quiet@example.invalid']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(repo, 'README.md'), 'mute hooks quiet\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '--quiet', '-m', 'init']);
  return repo;
}

beforeAll(async () => {
  live = liveRoot('mute-hooks-quiet-live-');
  const bin = join(live.root, 'bin');
  mkdirSync(bin, { recursive: true });
  installReplay(bin, claudeRunFacts.binary.command);
  marker = join(live.root, 'mute-once.pid');
  core = await bootCore({
    home: join(tempDir('mute-hooks-quiet-core-'), 'core'),
    build: 'mute-start-hooks-quiet',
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
    observer: { muteStartMs: MUTE_MS, silentAfterMs: SILENT_MS },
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

describe('D4 residual on the booted loop: start hooks longer than silentAfterMs, mute-start from quiet', () => {
  it('D4 mute start from quiet: the first claude runs an 8 s SessionStart hook (the unspoken session goes silent → quiet meanwhile), then never echoes the brief — mute-start quiet → ended after the hook end, the attempt fails, a NEW session of the step speaks', async () => {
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
    // Открытие сессии на занятой машине — до десятков секунд: сроки считаются от вводной.
    const briefLine = await until(
      () => lines(task).find((l) => l.kind === 'brief.sent'),
      () => `no brief within 60 s\n${why()}`,
      60_000,
    );
    const first = sessions()[0]!;
    // Без суда в `quiet` сессия стояла бы в тишине до пробы (10 мин): срок — 40 с от вводной.
    await until(
      () =>
        transitions(lines(task), first.data.sessionId).some((t) => t.startsWith('mute-start:'))
          ? true
          : undefined,
      () => `no mute-start from quiet within 40 s of the brief (${briefLine.at})\n${why()}`,
      40_000,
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
    // Конец хука задан стендом, а не удачей: заглушка пишет метку первой строкой запуска и держит
    // хук `HOOK_MS` с этого момента.
    const hookEnd = statSync(marker).mtimeMs + HOOK_MS;
    // Снятый CLI сообщает о выходе событием; успей оно до строки — книга вернула сессию в `live`
    // (`output`), и строка пишется оттуда. Немой старт — из тишины, без пробы.
    const accepted = [
      ['spawned:starting→live', 'silent:live→quiet', 'mute-start:quiet→ended'],
      ['spawned:starting→live', 'silent:live→quiet', 'output:quiet→live', 'mute-start:live→ended'],
    ];
    // Вводная, записанная за `BRIEF_LEAD_MS` и ближе к концу хука (занятая машина открыла сессию
    // поздно), не оставляет наблюдателю окна для тишины: порог 1 с и тик 1 с не успевают до
    // `hook_response`, сессия идёт `live → ended` минуя `quiet`. Это законный путь, не дефект.
    const lateBrief = briefLine.at + BRIEF_LEAD_MS > hookEnd;
    if (lateBrief) accepted.push(['spawned:starting→live', 'mute-start:live→ended']);
    expect(
      accepted,
      `brief at +${briefLine.at - (hookEnd - HOOK_MS)} ms of the hook (lateBrief=${lateBrief})`,
    ).toContainEqual(transitions(all, first.data.sessionId));
    // Строка немого старта не отвергнута машиной сессии и никто не пробовал записать её из `live`.
    expect(task.state.sessions[first.data.sessionId]?.state).toBe('ended');
    const mute = all.find(
      (l) =>
        l.kind === 'session.transition' &&
        l.sessionId === first.data.sessionId &&
        (l as JournalLine<'session.transition'>).data.event === 'mute-start',
    )!;
    // Отсчёт немоты идёт от конца хука: не раньше `hook_response` плюс порог — и до порога пробы.
    expect(mute.at).toBeGreaterThanOrEqual(hookEnd + MUTE_MS - 100);
    expect(mute.at - briefLine.at).toBeGreaterThanOrEqual(MUTE_MS - 100);
    expect(mute.at - briefLine.at).toBeLessThan(40_000);
    expect(all.filter((l) => l.kind === 'session.probe')).toHaveLength(0);
    const steps = all.filter((l) => l.kind === 'step.started');
    expect(steps).toHaveLength(2);
    expect(second.data.stepId).toBe(steps[1]!.stepId);
    expect(transitions(all, second.data.sessionId)).not.toContain('mute-start:quiet→ended');
    expect(transitions(all, second.data.sessionId)).not.toContain('mute-start:live→ended');
  }, 240_000);
});
