import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BoardStop } from '@agentdeck/contracts/core/board';
import type { CommandEnvelope } from '@agentdeck/contracts/core/commands';
import type { StepDoneCall } from '@agentdeck/contracts/core/model-tools';
import { startStubForge, type StubForge } from '@agentdeck/stub-forge';
import { afterAll, describe, expect, it } from 'vitest';
import { createForgePort } from '../adapters/forge/index.ts';
import type { ConductorWiringDeps } from '../bootstrap/conductor-wiring/conductor-wiring.types.ts';
import { splitHooksWith } from '../bootstrap/conductor-wiring/split.ts';
import { createWiringHooks } from '../bootstrap/conductor-wiring/wiring.ts';
import { copyWiring } from '../bootstrap/copy-wiring.ts';
import { createPollWiring } from '../bootstrap/forge-wiring/poll-wiring.ts';
import { guardStand, type GuardStand } from '../bootstrap/guard-wiring/__fixtures__/guard-stand.ts';
import { createPublishWiring } from '../bootstrap/publish-wiring/index.ts';
import { createTakeoverWiring } from '../bootstrap/takeover-wiring.ts';
import { commandEnv } from '../conductor/commands/__fixtures__/command-env.ts';
import { applyRework } from '../conductor/commands/rework.ts';
import { installer, PROFILE } from '../conductor/copy/__fixtures__/copy-harness.ts';
import { unitCopyOf } from '../conductor/copy/index.ts';
import { estimateTask } from '../conductor/estimate/index.ts';
import { raiseHumanPoint } from '../conductor/human/raise.ts';
import { FakePort, ROUTE } from '../conductor/run/__fixtures__/run-harness.ts';
import { runTask } from '../conductor/run/run.ts';
import type { ConductorHooks, RunHandle } from '../conductor/run/run.types.ts';
import { presetOf } from '../conductor/scenario/index.ts';
import { estimateBody, testEnv } from '../conductor/split/__fixtures__/split-stand.ts';
import { createTaskRegistry, type TaskRegistry } from '../conductor/tasks.ts';
import { deps as journalDeps } from '../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../journal/read-lines.ts';
import type { LiveTask } from '../journal/resume.ts';
import { newId } from '../lib/ids/uuidv7.ts';
import { layoutOf, type CoreHomeLayout } from '../platform/core-home.ts';

/**
 * P4e (этап 13, плечо публикации): задача-заглушка доски с остановкой «до конца» идёт
 * НАСТОЯЩИМ исполнителем (`runTask`, пресет `feature`) до MR на временном голом «сервере» через
 * заглушку форжа (сценарий `review-threads-unseen` — две нити ревьюера на открытом MR): настоящая
 * копия единицы, настоящий публикатор (композиция, пуш, MR, ответы в нити). Дальше — круг
 * «до конца» (поздняя заметка ревьюера, настоящий опрос форжа открывает носителя ответов сам) и
 * круг доработки (команда `rework` над законченной задачей — один носитель со словом человека).
 * Каждый носитель идёт тем же исполнителем и пушит в ту же ветку MR. Слияния нет (P63): путь
 * слияния заглушки — 404, и ядро его ни разу не звало.
 * Подделаны модель (сессии сдают шаги; ответы в нити — заявление шага ответа, правка — крючок
 * после шага) и проверяющий финальной проверки (зелёный состав).
 */

/** Правки «модели»: работа задачи, ответ позднему ревьюеру. */
const WORK = { file: 'publish-note.txt', text: 'published by the stub task\n' };
const LATE = { file: 'late.txt', text: 'answer to the late reviewer note\n' };
type SendOrigin = Parameters<FakePort['send']>[3];

const LATE_NOTE = 'Please also add late.txt.';
const REWORK_TEXT = 'Add rework.txt next to the note.';
const REWORK = { file: 'rework.txt', text: 'rework from the human note\n' };

interface World {
  st: GuardStand;
  stub: StubForge;
  layout: CoreHomeLayout;
  registry: TaskRegistry;
  env: ReturnType<typeof testEnv>;
  git: { env: NodeJS.ProcessEnv };
  port: ReturnType<typeof createForgePort>;
  hooks: (edit: { file: string; text: string } | null) => ConductorHooks[];
  runs: RunHandle[];
  notes: { event: string; data: Record<string, unknown> }[];
  /** Задача-источник с доски и её MR (заполняется первым тестом). */
  source?: LiveTask;
  mrIid?: number;
  branch?: string;
  entry?: ReturnType<typeof boardEntry>;
}

let world: World | undefined;
afterAll(async () => {
  if (!world) return;
  for (const r of world.runs) await r.stop();
  world.registry.closeAll();
  await world.stub.stop();
  world.st.remove();
}, 60_000);

function boardEntry(stop: BoardStop) {
  return {
    entryId: newId(),
    stop,
    source: 'manual' as const,
    proof: { kind: 'human' as const, cmdId: newId() },
  };
}

/**
 * Порт модели: шаг `answer-reviewers` сдаёт заявление с ответом в каждую открытую нить MR
 * (ответ публикатор шлёт в форж), остальные шаги — как у `FakePort`.
 */
class ReplyPort extends FakePort {
  private readonly stub: StubForge;
  constructor(stub: StubForge) {
    super({});
    this.stub = stub;
  }
  override send(sessionId: string, text: string, cmdId: string, origin?: SendOrigin) {
    const sess = this.sessions.get(sessionId);
    const rec = sess ? this.task.state.steps[sess.stepId] : undefined;
    if (!sess || sess.ended || rec?.stepKind !== 'answer-reviewers' || rec.state !== 'running')
      return super.send(sessionId, text, cmdId, origin);
    const reviewer = this.stub.state().users.find((u) => u.username === 'reviewer')!.id;
    const open = this.stub
      .state()
      .discussions.filter((d) => !d.resolved && d.notes.at(-1)?.authorId === reviewer);
    const claim: StepDoneCall = {
      stepId: sess.stepId,
      outcome: 'done',
      requirements: [],
      replies: open.map((d) => ({
        threadId: d.id,
        text: `Done: ${d.notes[0]!.body.slice(0, 40)}`,
        resolve: d.resolvable,
      })),
      summary: `answered ${open.length} thread(s)`,
    };
    this.task.append({
      kind: 'step.claimed',
      actor: `session:${sessionId}`,
      stepId: sess.stepId,
      sessionId,
      data: { stepId: sess.stepId, sessionId, claim },
    });
    setImmediate(() => sess.on.turnEnded());
    return Promise.resolve();
  }
}

async function stand(): Promise<World> {
  if (world) return world;
  const st = guardStand('agentdeck/unused');
  const stub = await startStubForge({ repo: st.bare, scenario: 'review-threads-unseen' });
  const layout = layoutOf(join(st.root, 'core-home'));
  const registry = createTaskRegistry(layout.tasks, journalDeps());
  const env = {
    ...testEnv(layout.scenarios),
    allowedRoutes: () => ({ routes: [ROUTE], level: 2 as const }),
  };
  const git = {
    env: {
      ...st.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    },
  };
  const port = createForgePort({
    project: { kind: 'gitlab', ref: '101', baseUrl: stub.url, pushUrl: st.bare },
    token: stub.tokens['publisher']!,
    fetch: globalThis.fetch,
  });
  const publish = createPublishWiring(
    { registry, coreHome: layout.root, scenariosDir: layout.scenarios, note: () => undefined },
    { git, forgeFor: () => ({ port, credential: null }) },
  );
  const copy = copyWiring({
    registry,
    layout,
    profileOf: async () => PROFILE,
    root: join(st.root, 'copies'),
    git,
    install: installer().install,
    env: async () => ({ PATH: process.env.PATH ?? '' }),
  });
  const deps = { registry, layout, note: () => undefined } as unknown as ConductorWiringDeps;
  const wiring = createWiringHooks(deps, { copy });
  // Точка деления на оценке (шаг плана): решение «соло» и запуск — крючки продукта.
  const split = splitHooksWith(deps, env);
  const hooks = (edit: { file: string; text: string } | null): ConductorHooks[] => [
    split,
    // Копия единицы — настоящая обвязка: кладётся на старте, снимается на конце сданной единицы
    // (иначе носитель на той же ветке MR встретил бы чужую копию).
    { onUnitStart: wiring.onUnitStart!, onUnitEnd: wiring.onUnitEnd! },
    {
      // «Модель» правит копию единицы (работа — у задачи, ответ — у носителя); коммиты
      // собирает публикатор под состав финальной проверки.
      async postStep(s) {
        const kind = s.def.kind;
        const dir = s.copyDir ?? null;
        const live = registry.live(s.taskId);
        const scenario = live?.state.created?.scenario.id;
        const mine =
          edit !== null &&
          ((scenario === 'feature' && kind === 'work') ||
            (scenario === 'answer-reviewers' && kind === 'answer-reviewers'));
        if (mine && dir) writeFileSync(join(dir, edit.file), edit.text);
        return { verdict: { ok: true }, facts: {} };
      },
      async onFinalGate() {
        return { verdict: { ok: true }, compositionId: newId() };
      },
    },
    publish.hooks,
  ];
  world = { st, stub, layout, registry, env, git, port, hooks, runs: [], notes: [] };
  return world;
}

function drive(w: World, task: LiveTask, edit: { file: string; text: string } | null): void {
  const run = runTask(task, {
    hooks: w.hooks(edit),
    scenarioOf: (ref) => presetOf(ref),
    sessions: Object.assign(new ReplyPort(w.stub), { task }),
    raise: (r) => raiseHumanPoint(task, r),
    copyDirOf: (unitId) => unitCopyOf(task, unitId)?.dir ?? null,
    now: () => Date.now(),
  });
  w.runs.push(run);
}

const debugOf = (task: LiveTask) => (): string =>
  JSON.stringify({
    task: task.state.task,
    ended: task.state.ended,
    units: Object.values(task.state.units).map((u) => [u.name, u.state]),
    steps: Object.values(task.state.steps)
      .sort((a, b) => a.startedSeq - b.startedSeq)
      .map((s) => [s.stepDefId, s.round, s.state, s.reason]),
    asks: Object.values(task.state.asks).map((a) => [a.dedupe, a.state]),
    tail: readJournalLines(task.dir, task.taskId)
      .lines.slice(-10)
      .map((l) => `${l.kind} ${JSON.stringify(l.data).slice(0, 240)}`),
  });

async function ended(task: LiveTask, ms = 120_000): Promise<void> {
  const debug = debugOf(task);
  const deadline = Date.now() + ms;
  while (task.state.ended === null) {
    if (Date.now() > deadline) throw new Error(`task never ended: ${debug()}`);
    await new Promise((r) => setTimeout(r, 20));
  }
  expect(task.state.ended, debug()).toBe('done');
}

const linesOf = (t: LiveTask, kind: string): Record<string, unknown>[] =>
  readJournalLines(t.dir, t.taskId)
    .lines.filter((l) => l.kind === kind)
    .map((l) => l.data as Record<string, unknown>);

/** Файл на ветке MR на голом «сервере» — то, что увидит ревьюер. */
const onServer = (w: World, file: string): string =>
  w.st.g(w.st.bare, 'show', `refs/heads/${w.branch!}:${file}`);

const tasksBesides = (w: World, known: readonly string[]): string[] =>
  w.registry
    .list()
    .map((t) => t.taskId)
    .filter((id) => !known.includes(id));

/** Ответы публикатора в нитях MR (автор — учётка публикатора заглушки). */
function publisherReplies(w: World): { thread: string; body: string; resolved: boolean }[] {
  const snap = w.stub.state();
  const publisher = snap.users.find((u) => u.username === 'publisher')!.id;
  return snap.discussions
    .filter((d) => d.mrIid === w.mrIid)
    .flatMap((d) =>
      d.notes
        .filter((n) => n.authorId === publisher)
        .map((n) => ({ thread: d.id, body: n.body, resolved: d.resolved })),
    );
}

describe('P4e publish leg: stub task to MR on a local bare remote + stub-forge', () => {
  it('a board «end» stub task runs through the executor to an MR on the bare remote; both reviewer threads are answered and resolved by the task', async () => {
    const w = await stand();
    const entry = boardEntry('end');
    const est = await estimateTask(
      estimateBody([w.st.main], { title: 'Stub task to MR', launchPolicy: 'auto' }),
      w.registry,
      w.env,
      { created: () => ({ boardEntry: entry }) },
    );
    if (est.status !== 202) throw new Error(`estimate: ${JSON.stringify(est)}`);
    const source = w.registry.live(est.reply.taskId)!;
    drive(w, source, WORK);
    await ended(source);
    const [unitId, unit] = Object.entries(source.state.units)[0]!;

    // MR открыт ровно один, с ветки единицы; на «сервере» ветка несёт правку задачи.
    const mrs = w.stub.state().mrs;
    expect(mrs.map((m) => m.sourceBranch)).toEqual([unit.branch]);
    expect(linesOf(source, 'publish.mr').map((m) => m['mrIid'])).toEqual([mrs[0]!.iid]);
    Object.assign(w, { source, mrIid: mrs[0]!.iid, branch: unit.branch, entry });
    expect(onServer(w, WORK.file)).toBe(WORK.text.trim());

    // Нити ревьюера (сценарий) — обе отвечены публикатором и закрыты; шаг ответа сдан.
    const threads = w.stub.state().discussions.filter((d) => d.mrIid === w.mrIid);
    expect(threads).toHaveLength(2);
    const replies = publisherReplies(w);
    expect(replies.map((r) => r.thread).sort()).toEqual(threads.map((t) => t.id).sort());
    expect(replies.every((r) => r.resolved)).toBe(true);
    const answered = Object.values(source.state.steps).filter(
      (s) => s.unitId === unitId && s.stepKind === 'answer-reviewers' && s.state === 'done',
    );
    expect(answered.length, debugOf(source)()).toBeGreaterThan(0);
  }, 180_000);

  it('«до конца»: a late reviewer note opens an auto answer carrier on the same MR through the real forge poll; it answers and pushes onto the MR branch', async () => {
    const w = await stand();
    if (!w.source) throw new Error('the source task did not reach its MR');
    const poller = createPollWiring({
      registry: w.registry,
      split: () => w.env,
      layout: w.layout,
      note: (event, data) => w.notes.push({ event, data }),
      git: w.git,
      forgeFor: () => w.port,
    });
    // Конфига `forgePoll` нет: MR смотрится только потому, что остановка задачи — «до конца».
    await poller.tick();
    await new Promise((r) => setTimeout(r, 5));
    w.stub.act('reviewer', { type: 'note', mrIid: w.mrIid!, body: LATE_NOTE });
    expect(await poller.tick()).toMatchObject({ requested: 1, unknown: {} });
    const [carrierId, more] = tasksBesides(w, [w.source.taskId]);
    expect(more).toBeUndefined();
    const carrier = w.registry.live(carrierId!)!;
    const created = carrier.state.created!;
    expect(created.scenario.id).toBe('answer-reviewers');
    expect(created.launchPolicy).toBe('auto');
    expect(created.boardEntry).toEqual(w.entry);
    expect(created.reworkOf).toBeUndefined();
    expect(linesOf(carrier, 'publish.mr').map((m) => m['mrIid'])).toEqual([w.mrIid]);

    drive(w, carrier, LATE);
    await ended(carrier);
    // Тот же MR (нового нет), правка на его ветке на «сервере», поздняя заметка отвечена.
    expect(w.stub.state().mrs).toHaveLength(1);
    expect(onServer(w, LATE.file)).toBe(LATE.text.trim());
    expect(onServer(w, WORK.file)).toBe(WORK.text.trim());
    const late = w.stub
      .state()
      .discussions.find((d) => d.mrIid === w.mrIid && d.notes[0]!.body === LATE_NOTE);
    expect(late, debugOf(carrier)()).toBeDefined();
    expect(publisherReplies(w).some((r) => r.thread === late!.id)).toBe(true);
  }, 180_000);

  it('rework round: the rework command on the done task opens one auto carrier seeded with the human note; with no open threads its answer step still runs on the note and publishes the edit into the same MR without rewriting it; the merge path is 404 and the core never called it (P63)', async () => {
    const w = await stand();
    if (!w.source) throw new Error('the source task did not reach its MR');
    const takeover = createTakeoverWiring({
      registry: w.registry,
      layout: w.layout,
      note: (event, data) => w.notes.push({ event, data }),
      split: () => w.env,
      config: {} as never,
      board: () => undefined,
      now: Date.now,
      git: w.git,
    });
    const before = w.registry.list().map((t) => t.taskId);
    const cmdId = newId();
    const command = {
      cmdId,
      kind: 'rework',
      target: { taskId: w.source.taskId },
      fields: { text: REWORK_TEXT },
      proof: {},
    } as unknown as CommandEnvelope;
    const result = await applyRework(w.source, command, {
      ...commandEnv({ layout: w.layout, split: w.env }),
      rework: () => takeover.rework(),
    });
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'applied' });
    const carrierId = (result as { outcome: { carrierTaskId: string } }).outcome.carrierTaskId;
    expect(tasksBesides(w, before)).toEqual([carrierId]);
    const carrier = w.registry.live(carrierId)!;
    expect(carrier.state.created!.origin).toEqual({ cmdId });
    expect(carrier.state.created!.reworkOf).toEqual({ taskId: w.source.taskId });
    expect(carrier.state.created!.launchPolicy).toBe('auto');
    expect(linesOf(carrier, 'publish.mr').map((m) => m['mrIid'])).toEqual([w.mrIid]);

    const request = readFileSync(join(w.registry.tasksDir, carrierId, 'request.md'), 'utf8');
    expect(request).toContain(REWORK_TEXT);

    // Носитель идёт тем же исполнителем: открытых нитей в MR нет, но слово человека — работа:
    // шаг ответа идёт (не пропуск «no-threads»), его правка уходит в тот же MR, пушнутое не
    // переписано.
    const head = (): string => w.st.g(w.st.bare, 'rev-parse', `refs/heads/${w.branch!}`);
    const headBefore = head();
    drive(w, carrier, REWORK);
    await ended(carrier);
    expect(carrier.state.ended, debugOf(carrier)()).toBe('done');
    const answer = Object.values(carrier.state.steps).filter(
      (s) => s.stepKind === 'answer-reviewers',
    );
    expect(
      answer.map((s) => s.state),
      debugOf(carrier)(),
    ).toContain('done');
    expect(answer.filter((s) => s.state === 'skipped')).toEqual([]);
    const published = Object.values(carrier.state.steps).filter(
      (s) => s.stepKind === 'publish' && s.state === 'done',
    );
    expect(published.length, debugOf(carrier)()).toBeGreaterThan(0);
    expect(w.stub.state().mrs).toHaveLength(1);
    w.st.g(w.st.bare, 'merge-base', '--is-ancestor', headBefore, head());
    expect(onServer(w, REWORK.file)).toBe(REWORK.text.trim());
    expect(onServer(w, LATE.file)).toBe(LATE.text.trim());

    // P63: за весь путь ядро ни разу не звало слияние/одобрение; сам путь слияния — 404.
    expect(w.stub.requests.filter((r) => r.forbidden)).toEqual([]);
    const merge = await fetch(`${w.stub.url}/api/v4/projects/101/merge_requests/${w.mrIid}/merge`, {
      method: 'PUT',
      headers: { 'PRIVATE-TOKEN': w.stub.tokens['publisher']! },
    });
    expect(merge.status).toBe(404);
    expect(w.stub.requests.filter((r) => r.forbidden)).toHaveLength(1);
    expect(w.stub.state().mrs[0]!.state).toBe('open');
  }, 180_000);
});
