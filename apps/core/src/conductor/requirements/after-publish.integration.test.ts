import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CommandEnvelope } from '@agentdeck/contracts/core/commands';
import { startStubForge, type StubForge } from '@agentdeck/stub-forge';
import { afterEach, describe, expect, it } from 'vitest';
import { createForgePort } from '../../adapters/forge/index.ts';
import type { ConductorWiringDeps } from '../../bootstrap/conductor-wiring/conductor-wiring.types.ts';
import { createWiringHooks } from '../../bootstrap/conductor-wiring/wiring.ts';
import { copyWiring } from '../../bootstrap/copy-wiring.ts';
import {
  guardStand,
  type GuardStand,
} from '../../bootstrap/guard-wiring/__fixtures__/guard-stand.ts';
import { createPublishWiring } from '../../bootstrap/publish-wiring/index.ts';
import {
  CREATED,
  FIRST_ROUND,
  deps as journalDeps,
} from '../../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { layoutOf } from '../../platform/core-home.ts';
import { commandEnv } from '../commands/__fixtures__/command-env.ts';
import { applyAnswer } from '../commands/answer.ts';
import { installer, PROFILE } from '../copy/__fixtures__/copy-harness.ts';
import { unitCopyOf } from '../copy/index.ts';
import { raiseHumanPoint } from '../human/raise.ts';
import { CONDUCTOR_ANSWERS } from '../next/answers.ts';
import { FakePort, ROUTE } from '../run/__fixtures__/run-harness.ts';
import { runTask } from '../run/run.ts';
import type { ConductorHooks, RunHandle } from '../run/run.types.ts';
import { presetOf } from '../scenario/index.ts';
import { createTaskRegistry } from '../tasks.ts';
import { seedRequirementsDecision } from '../gates/__fixtures__/ts-l-03-split.ts';

/**
 * Остаток D5 «сосед уже опубликован»: требование, извлечённое шагом единицы api и называющее путь
 * единицы web, держит web (`droppedToMe`). Но web идёт раньше (api `after` web) и уже сдала MR и
 * кончилась `done`, когда ревью api его извлекло: готовность публикации web его больше не читала,
 * api его не держит — задача кончалась `done` с открытым требованием на базе.
 *
 * Дорога настоящая: исполнитель (`runTask`, пресет ведущего), git, копии единиц и публикатор на
 * заглушке форжа; деление записано строками журнала, как их пишет ядро. Подделаны только модель
 * (сессии сдают шаг; правку делает крючок после шага, извлечение — крючок после ревью api) и
 * проверяющий финальной проверки. Суд требований не подключён: вердикт позднего требования пишет
 * крючок после ответа web (как его записал бы суд по подтверждению шага) — или не пишет.
 */

const EDITS: Record<string, Record<string, string>> = {
  web: {
    'web.ts': 'export const web = 1;\n',
    'web.test.ts': "import { web } from './web';\nif (web !== 1) throw new Error('web');\n",
  },
  api: {
    'api.ts': 'export const api = 1;\n',
    'api.test.ts': "import { api } from './api';\nif (api !== 1) throw new Error('api');\n",
  },
};
const OWNED: Record<'api' | 'web', string[]> = {
  api: ['api.ts', 'api.test.ts'],
  web: ['web.ts', 'web.test.ts'],
};
/** Ответ web на позднее требование: правка её файла. */
const WEB_ANSWER = 'export const web = 1;\nexport { api } from "./api";\n';
/** Извлечено ревью api; называет только `web.ts` — путь единицы web. */
const LATE_TEXT = 'Export the api value from web.ts as well, so the web side reads one constant.';
const LATE_ORDINAL = 3;

interface World {
  st: GuardStand;
  stub: StubForge;
  task: LiveTask;
  run: RunHandle;
  units: Record<'api' | 'web', string>;
  /** Состояние web в миг извлечения позднего требования. */
  webAtExtraction: () => string | null;
  /** P216: номер строки решения, которой api отпустила общее требование (`handoff`), либо null. */
  releaseSeq: () => number | null;
}

const open: World[] = [];
afterEach(async () => {
  for (const w of open.splice(0)) {
    await w.run.stop();
    w.task.close();
    await w.stub.stop();
    w.st.remove();
  }
});

let DEBUG = (): string => '';
// Два ожидания подряд плюс сборка мира должны уложиться в срок теста (180 с), чтобы сообщение
// `until` с отладкой приходило раньше, чем обрывает таймаут самого теста.
async function until(pred: () => boolean, what: string, ms = 60_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`until: ${what}: ${DEBUG()}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Деление-цепочка без интеграции строками журнала: оценка с планом закрыта; web, затем api. */
function seedChain(task: LiveTask, shared = false): World['units'] & { sharedReq: string | null } {
  const r1 = newId();
  const r2 = newId();
  // P216: третье требование отдано обоим кускам — web (раньше) и api (после неё); оно открыто.
  const r3 = shared ? newId() : null;
  [r1, r2].forEach((requirementId, i) =>
    task.append({
      kind: 'requirement.extracted',
      actor: 'core',
      data: {
        requirementId,
        ordinal: i + 1,
        text: i === 0 ? 'web.ts exports web.' : 'api.ts exports api.',
        source: 'request',
        stepId: null,
      },
    }),
  );
  if (r3)
    task.append({
      kind: 'requirement.extracted',
      actor: 'core',
      data: {
        requirementId: r3,
        ordinal: LATE_ORDINAL,
        text: 'The shared constant is exported from web.ts and read in api.ts.',
        source: 'request',
        stepId: null,
      },
    });
  const zero = newId();
  task.append({
    kind: 'unit.created',
    actor: 'core',
    unitId: zero,
    data: {
      unitId: zero,
      name: 'estimate',
      repoKey: 'r1',
      branch: 'agentdeck/estimate',
      ownedPaths: ['**'],
      after: [],
      contract: false,
      splitId: null,
    },
  });
  const plan = newId();
  task.append({
    kind: 'step.started',
    actor: 'core',
    unitId: zero,
    stepId: plan,
    data: {
      stepId: plan,
      unitId: zero,
      stepKind: 'plan',
      budgetMs: 600_000,
      ...FIRST_ROUND,
      stepDefId: 'plan',
    },
  });
  const step = (event: string, from: string, to: string) =>
    task.append({
      kind: 'step.transition',
      actor: 'core',
      stepId: plan,
      data: { stepId: plan, event, from, to },
    } as never);
  step('start', 'queued', 'running');
  const pieces = [
    {
      name: 'web',
      ownedPaths: OWNED.web,
      role: 'implement' as const,
      acRefs: [r1, ...(r3 ? [r3] : [])],
    },
    {
      name: 'api',
      ownedPaths: OWNED.api,
      role: 'implement' as const,
      acRefs: [r2, ...(r3 ? [r3] : [])],
    },
  ];
  task.append({
    kind: 'step.claimed',
    actor: 'core',
    stepId: plan,
    data: {
      stepId: plan,
      sessionId: newId(),
      claim: { stepId: plan, outcome: 'done', requirements: [], summary: 'plan', units: pieces },
    },
  });
  step('check', 'running', 'checking');
  step('checked-green', 'checking', 'done');
  task.append({
    kind: 'step.ended',
    actor: 'core',
    stepId: plan,
    data: { stepId: plan, outcome: 'done', basis: 'claimed', reason: 'claimed: gates green' },
  });
  task.append({
    kind: 'unit.transition',
    actor: 'core',
    unitId: zero,
    data: { unitId: zero, event: 'close', from: 'planned', to: 'closed' },
  });
  const splitId = newId();
  const proposed = task.append({
    kind: 'split.proposed',
    actor: 'core',
    data: {
      splitId,
      stepId: plan,
      by: 'plan',
      units: pieces.map((p) => ({
        name: p.name,
        repoKey: 'r1',
        ownedPaths: p.ownedPaths,
        deps: p.name === 'api' ? ['web'] : [],
        contract: false,
        estimate: { minutes: null, tokens: null },
      })),
    },
  });
  task.append({
    kind: 'split.decided',
    actor: 'core',
    data: { splitId, outcome: 'accepted', by: 'core', decisionSeq: proposed.seq },
  });
  const add = (name: 'api' | 'web', after: string[]): string => {
    const unitId = newId();
    task.append({
      kind: 'unit.created',
      actor: 'core',
      unitId,
      data: {
        unitId,
        name,
        repoKey: 'r1',
        branch: `agentdeck/${name}-${unitId.slice(-6)}`,
        ownedPaths: OWNED[name],
        after,
        contract: false,
        splitId,
        role: 'implement',
      },
    });
    return unitId;
  };
  // web создана первой: её действия суд берёт раньше — она публикуется до шагов api.
  const web = add('web', []);
  const api = add('api', [web]);
  for (const requirementId of [r1, r2])
    task.append({
      kind: 'requirement.verdict',
      actor: 'core',
      data: {
        requirementId,
        verdict: 'covered',
        evidence: ['rec-seeded'],
        reason: 'seeded',
        decisionSeq: proposed.seq,
      },
    });
  return { api, web, sharedReq: r3 };
}

/**
 * Ответ web на позднее требование: `cover` — правит её файл, требование покрыто; `leave` — ничего
 * не делает; `reopen` — правит и покрывает, как `cover`, но каждая сданная перепубликация web
 * снова открывает требование (строка открытия после MR), так что каждый MR снова должен ответ.
 */
type WebAnswer = 'cover' | 'leave' | 'reopen';

async function world(answer: WebAnswer, handoff = false): Promise<World> {
  const st = guardStand('agentdeck/unused');
  writeFileSync(join(st.main, 'README.md'), '# r\n');
  st.g(st.main, 'add', '-A');
  st.g(st.main, 'commit', '-qm', 'readme');
  st.g(st.main, 'push', '-q', 'origin', 'main');
  const stub = await startStubForge({ repo: st.bare });
  const env = {
    ...st.env,
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@t',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@t',
  };
  const layout = layoutOf(join(st.root, 'core-home'));
  const registry = createTaskRegistry(layout.tasks, journalDeps());
  const task = await registry.create({
    ...CREATED,
    title: 'Shared constant',
    repos: [{ repoKey: 'r1', path: st.main, baseRef: 'main' }],
    scenario: { id: 'lead', version: 1 },
    allowedRoutes: [ROUTE],
  });
  const units = seedChain(task, handoff);
  task.append({
    kind: 'task.transition',
    actor: 'core',
    data: { taskId: task.taskId, event: 'launch', from: 'draft', to: 'running' },
  });

  const copy = copyWiring({
    registry,
    layout,
    profileOf: async () => PROFILE,
    root: join(st.root, 'copies'),
    git: { env },
    install: installer().install,
    env: async () => ({ PATH: process.env.PATH ?? '' }),
  });
  const wiring = createWiringHooks(
    { registry, layout, note: () => undefined } as unknown as ConductorWiringDeps,
    { copy },
  );
  const port = createForgePort({
    project: { kind: 'gitlab', ref: '101', baseUrl: stub.url, pushUrl: st.bare },
    token: stub.tokens['publisher']!,
    fetch: globalThis.fetch,
  });
  const publish = createPublishWiring(
    { registry, coreHome: layout.root, scenariosDir: layout.scenarios, note: () => undefined },
    { git: { env }, forgeFor: () => ({ port, credential: null }) },
  );
  const nameOf = (unitId: string) => task.state.units[unitId]?.name ?? '';
  let late: string | null = null;
  let webAt: string | null = null;
  let releasedAt: number | null = null;
  let answers = 0;
  const hooks: ConductorHooks[] = [
    { onUnitStart: wiring.onUnitStart! },
    {
      async postStep(s) {
        const name = nameOf(s.unitId);
        const dir = unitCopyOf(task, s.unitId)?.dir;
        const edits = s.def.id === 'work' ? EDITS[name] : undefined;
        if (edits && dir)
          for (const [file, text] of Object.entries(edits)) writeFileSync(join(dir, file), text);
        // P216: общее требование web (раньше) и api (после неё) открыто; ревью api подтверждает,
        // что оно не работа api — отпуск передаёт его web, уже сдавшей MR.
        if (handoff && name === 'api' && s.def.id === 'review' && late === null) {
          late = units.sharedReq;
          webAt = task.state.units[units.web]?.state ?? null;
          releasedAt = seedRequirementsDecision(task, s.stepId, [
            {
              id: late!,
              ordinal: LATE_ORDINAL,
              verdict: 'n/a',
              reason: 'read in web.ts, not api work',
            },
          ]);
        }
        // Ревью api извлекает работу web, когда web уже сдала MR.
        if (!handoff && name === 'api' && s.def.id === 'review' && late === null) {
          late = newId();
          webAt = task.state.units[units.web]?.state ?? null;
          task.append({
            kind: 'requirement.extracted',
            actor: 'core',
            stepId: s.stepId,
            data: {
              requirementId: late,
              ordinal: LATE_ORDINAL,
              text: LATE_TEXT,
              source: 'request',
              stepId: s.stepId,
            },
          });
        }
        // Ответ web: правка её файла и вердикт, который записал бы суд по подтверждению шага.
        if (
          answer !== 'leave' &&
          name === 'web' &&
          s.def.kind === 'answer-reviewers' &&
          late &&
          dir
        ) {
          answers += 1;
          // Своя правка на каждый круг: перепубликации есть что сдать.
          writeFileSync(join(dir, 'web.ts'), `${WEB_ANSWER}// answer ${answers}\n`);
          task.append({
            kind: 'requirement.verdict',
            actor: 'core',
            data: {
              requirementId: late,
              verdict: 'covered',
              evidence: ['rec-answer'],
              reason: 'web.ts re-exports api',
              decisionSeq: task.state.seq,
            },
          });
        }
        return { verdict: { ok: true }, facts: {} };
      },
      async onFinalGate() {
        return { verdict: { ok: true }, compositionId: newId() };
      },
    },
    answer === 'reopen'
      ? {
          ...publish.hooks,
          // Перепубликация web сдана — проверка снова открывает требование: каждый MR web снова
          // должен ответ.
          async onPublish(s, compositionId) {
            const got = await publish.hooks.onPublish!(s, compositionId);
            if (got?.kind === 'published' && s.unitId === units.web && late && answers > 0)
              task.append({
                kind: 'requirement.verdict',
                actor: 'core',
                data: {
                  requirementId: late,
                  verdict: 'open',
                  evidence: [],
                  reason: 'reopened by the next check',
                  decisionSeq: task.state.seq,
                },
              });
            return got;
          },
        }
      : publish.hooks,
  ];
  const run = runTask(task, {
    hooks,
    scenarioOf: (ref) => presetOf(ref),
    sessions: Object.assign(new FakePort({}), { task }),
    raise: (r) => raiseHumanPoint(task, r),
    copyDirOf: (unitId) => unitCopyOf(task, unitId)?.dir ?? null,
    now: () => Date.now(),
  });
  const w: World = {
    st,
    stub,
    task,
    run,
    units,
    webAtExtraction: () => webAt,
    releaseSeq: () => releasedAt,
  };
  open.push(w);
  DEBUG = () =>
    JSON.stringify({
      units: Object.values(task.state.units).map((u) => [u.name, u.state]),
      steps: Object.values(task.state.steps)
        .sort((a, b) => a.startedSeq - b.startedSeq)
        .map((s) => [task.state.units[s.unitId]?.name, s.stepDefId, s.round, s.state, s.reason]),
      asks: Object.values(task.state.asks).map((a) => [a.dedupe, a.state]),
      requirements: Object.values(task.state.requirements).map((r) => [r.ordinal, r.verdict]),
      tail: readJournalLines(task.dir, task.taskId)
        .lines.slice(-12)
        .map((l) => [l.kind, JSON.stringify(l.data).slice(0, 300)]),
    });
  return w;
}

const linesOf = (task: LiveTask, kind: string) =>
  readJournalLines(task.dir, task.taskId).lines.filter((l) => l.kind === kind);
const lateVerdict = (task: LiveTask) =>
  Object.values(task.state.requirements).find((r) => r.ordinal === LATE_ORDINAL)?.verdict;
const webThreadsFound = (task: LiveTask, web: string) =>
  linesOf(task, 'unit.transition').filter(
    (l) =>
      l.unitId === web &&
      (l.data as { event: string; from: string }).event === 'threads-found' &&
      (l.data as { from: string }).from === 'published',
  );

describe('D5 residual: a requirement extracted after its holder already published is never lost', () => {
  it("web publishes first, api's review then extracts work naming web.ts → web answers, republishes with the change, the task ends done with R3 covered", async () => {
    const w = await world('cover');
    const { task, units } = w;
    await until(() => linesOf(task, 'task.ended').length > 0, 'the task ended');
    // Извлечение пришло, когда web уже сдала MR (а не до её готовности).
    expect(w.webAtExtraction()).toBe('published');
    expect(lateVerdict(task), DEBUG()).toBe('covered');
    expect(webThreadsFound(task, units.web), DEBUG()).toHaveLength(1);
    const webPublishes = Object.values(task.state.steps).filter(
      (s) => s.unitId === units.web && s.stepDefId === 'publish' && s.state === 'done',
    );
    expect(webPublishes.length, DEBUG()).toBe(2);
    expect((linesOf(task, 'task.ended')[0]!.data as { outcome: string }).outcome).toBe('done');
    // Правка ответа дошла до ветки web на форже.
    const branch = task.state.units[units.web]!.branch;
    const shown = w.st.g(w.st.bare, 'show', `${branch}:web.ts`);
    expect(shown).toContain('export { api }');
  }, 180_000);

  it("web publishes first, api's review then extracts work naming web.ts, web's answer leaves it open → web's republish is refused naming R3, the task never ends done", async () => {
    const w = await world('leave');
    const { task, units } = w;
    const refused = () =>
      Object.values(task.state.steps).find(
        (s) =>
          s.unitId === units.web &&
          s.stepDefId === 'publish' &&
          (s.reason ?? '').startsWith('publish-refused'),
      );
    await until(
      () => refused() !== undefined || linesOf(task, 'task.ended').length > 0,
      "web's republish refused or the task ended",
    );
    expect(w.webAtExtraction()).toBe('published');
    expect(linesOf(task, 'task.ended'), DEBUG()).toEqual([]);
    expect(refused()!.reason).toContain(`R${LATE_ORDINAL}`);
    await until(
      () => Object.values(task.state.asks).some((a) => a.state === 'open'),
      'a human question once the rounds run out',
    );
    expect(linesOf(task, 'task.ended')).toEqual([]);
    expect(lateVerdict(task)).toBe('open');
    // Вопрос точки 6 называет то, что держит: R3 с текстом, как отказ публикации.
    const asked = linesOf(task, 'human.asked').map(
      (l) => (l.data as { question: string }).question,
    );
    expect(
      asked.some((q) => q.includes(`R${LATE_ORDINAL} `) && q.includes(LATE_TEXT.slice(0, 40))),
      JSON.stringify(asked),
    ).toBe(true);
  }, 180_000);

  it('F-54: the requirement reopens after every republish → answer rounds stop at the round cap with a point 6 question (the satisfied past round does not swallow it); «stop the unit» closes web, the task never ends done', async () => {
    const w = await world('reopen');
    const { task, units } = w;
    const capAsk = () =>
      Object.entries(task.state.asks).find(
        ([, a]) =>
          a.state === 'open' &&
          (a.dedupe ?? '').startsWith(`round-cap:${units.web}:answer-reviewers:`),
      );
    await until(
      () => capAsk() !== undefined || linesOf(task, 'task.ended').length > 0,
      'the answer round cap question or the task ended',
    );
    expect(linesOf(task, 'task.ended'), DEBUG()).toEqual([]);
    const answers = Object.values(task.state.steps).filter(
      (s) => s.unitId === units.web && s.stepDefId === 'answer-reviewers' && s.state === 'done',
    );
    const cap = presetOf({ id: 'lead', version: 1 })!.steps.find(
      (d) => d.id === 'answer-reviewers',
    )!.roundCap;
    // Круг 0 пропущен (нитей нет), круги ответа 1…cap сданы, круг cap+1 не начат: его ждёт
    // вопрос, а не ещё один круг.
    expect(
      answers.map((s) => s.round).sort((a, b) => a - b),
      DEBUG(),
    ).toEqual(Array.from({ length: cap }, (_, i) => i + 1));
    const [askId, ask] = capAsk()!;
    expect(ask.point).toBe(6);
    expect(ask.dedupe).toBe(`round-cap:${units.web}:answer-reviewers:${cap + 1}`);
    await applyAnswer(
      task,
      {
        cmdId: newId(),
        kind: 'answer',
        target: { taskId: task.taskId },
        expectSeq: null,
        fields: { askId, answer: CONDUCTOR_ANSWERS.roundCap.en.stop },
      } as unknown as CommandEnvelope,
      commandEnv(),
    );
    await until(() => task.state.units[units.web]?.state === 'closed', 'web closed by the answer');
    const outcomes = linesOf(task, 'task.ended').map(
      (l) => (l.data as { outcome: string }).outcome,
    );
    expect(outcomes, DEBUG()).not.toContain('done');
    expect(lateVerdict(task)).toBe('open');
  }, 180_000);

  it("P216: web and api share R3, web publishes first, api's review confirms n/a → the release passes R3 to the published web: it answers, republishes, the task never ends done with R3 n/a", async () => {
    const w = await world('cover', true);
    const { task, units } = w;
    await until(() => linesOf(task, 'task.ended').length > 0, 'the task ended');
    // Отпуск пришёл, когда web уже сдала MR.
    expect(w.webAtExtraction()).toBe('published');
    const release = w.releaseSeq()!;
    expect(release).toBeGreaterThan(0);
    // web получила круг ответа именно из-за отпуска api (а не из-за открытия при извлечении).
    const found = webThreadsFound(task, units.web);
    expect(found, DEBUG()).toHaveLength(1);
    expect(found[0]!.seq).toBeGreaterThan(release);
    expect(lateVerdict(task), DEBUG()).toBe('covered');
    const webPublishes = Object.values(task.state.steps).filter(
      (s) => s.unitId === units.web && s.stepDefId === 'publish' && s.state === 'done',
    );
    expect(webPublishes.length, DEBUG()).toBe(2);
    expect((linesOf(task, 'task.ended')[0]!.data as { outcome: string }).outcome).toBe('done');
    const shown = w.st.g(w.st.bare, 'show', `${task.state.units[units.web]!.branch}:web.ts`);
    expect(shown).toContain('export { api }');
  }, 180_000);
});
