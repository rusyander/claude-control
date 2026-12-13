import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CommandEnvelope } from '@agentdeck/contracts/core/commands';
import { startStubForge, type StubForge } from '@agentdeck/stub-forge';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
import { applyAnswer } from '../commands/answer.ts';
import { commandEnv } from '../commands/__fixtures__/command-env.ts';
import { installer, PROFILE } from '../copy/__fixtures__/copy-harness.ts';
import { CONDUCTOR_ANSWERS } from '../next/answers.ts';
import { unitCopyOf } from '../copy/index.ts';
import { raiseHumanPoint } from '../human/raise.ts';
import { FakePort, ROUTE } from '../run/__fixtures__/run-harness.ts';
import { runTask } from '../run/run.ts';
import type { ConductorHooks, RunHandle } from '../run/run.types.ts';
import { presetOf } from '../scenario/index.ts';
import { createTaskRegistry } from '../tasks.ts';
import { requirementsHooks } from '../../bootstrap/conductor-wiring/requirements.ts';
import { diffUnit } from '../../platform/git.ts';
import { gateBaseOf } from '../copy/index.ts';
import { INTEGRATION_ROLE, INTEGRATION_UNIT_NAME } from './index.ts';
import { seedRequirementsDecision } from './__fixtures__/ts-l-03-split.ts';
import { integrationHooks } from './integration-hooks.ts';

/**
 * Настоящий прогон этапа 13 ts-l-02 (D5): шаг одной рабочей единицы извлёк требование, текст
 * которого называет только файл соседней единицы (R9 «каталог cli» извлёк план core-lib). Свой
 * шаг такое требование отдаёт соседям, соседи не держат требование, извлечённое чужим шагом, — его
 * держала только интеграция, а её ворота читают лишь находки: ревью интеграции оставило R9
 * открытым, и задача кончилась `done`.
 *
 * Дорога настоящая: исполнитель (`runTask`, пресет ведущего), git, копии единиц, слияние
 * интеграции и публикатор на заглушке форжа; деление записано строками журнала, как их пишет
 * ядро (единица оценки с планом, `split.proposed`, единицы с путями). Подделаны только модель
 * (сессии сдают шаг; правку делает крючок после шага `work`, извлечение — крючок после ревью api)
 * и проверяющий финальной проверки. R1 и R2 стоят «покрыто» заранее: держит публикацию только
 * позднее требование.
 */

const EDITS: Record<string, Record<string, string>> = {
  api: {
    'api.ts': 'export const api = 1;\n',
    'api.test.ts': "import { api } from './api';\nif (api !== 1) throw new Error('api');\n",
  },
  web: {
    'web.ts': 'export const web = 1;\n',
    'web.test.ts': "import { web } from './web';\nif (web !== 1) throw new Error('web');\n",
  },
};
const OWNED: Record<'api' | 'web', string[]> = {
  api: ['api.ts', 'api.test.ts'],
  web: ['web.ts', 'web.test.ts'],
};
/** Извлечено ревью api; называет только `web.ts` — путь единицы web. */
const LATE_TEXT = 'Export the api value from web.ts as well, so the web side reads one constant.';
const LATE_ORDINAL = 3;
type Role = 'implement' | typeof INTEGRATION_ROLE;

interface World {
  st: GuardStand;
  stub: StubForge;
  task: LiveTask;
  run: RunHandle;
  units: Record<'api' | 'web' | 'integration', string>;
}

// Срок теста — 600 с (литерал у каждого `it`). Потолок — на ОДНО ожидание: тест с двумя `until`
// может в сумме выйти за срок, и тогда vitest оборвёт его раньше описательной ошибки с `DEBUG()`;
// такие тесты держат в сумме не больше срока своими условиями, а не этим потолком (F-230).
const IDLE_MS = 90_000;
const CAP_MS = 480_000;
vi.setConfig({ hookTimeout: 60_000 });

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
/**
 * Ожидание условия по журналу задачи. Срок не стенной, а по ходу прогона: под нагрузкой машины
 * тот же прогон идёт в разы дольше (~24 с одиночно, ~80 с на загруженной), и жёсткий дедлайн
 * краснел там, где поведение верное. Ожидание рвётся, когда журнал молчит `IDLE_MS` (прогон встал
 * и условие не наступит) или когда истёк потолок `CAP_MS` (прогон крутится, но к условию не
 * приходит).
 */
async function until(task: LiveTask, pred: () => boolean, what: string): Promise<void> {
  const started = Date.now();
  let lastLine = started;
  const off = task.subscribe(() => {
    lastLine = Date.now();
  });
  try {
    while (!pred()) {
      const now = Date.now();
      if (now - lastLine > IDLE_MS)
        throw new Error(`until: ${what}: журнал молчит ${IDLE_MS} мс: ${DEBUG()}`);
      if (now - started > CAP_MS)
        throw new Error(`until: ${what}: не наступило за ${CAP_MS} мс: ${DEBUG()}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  } finally {
    off();
  }
}

/** Деление строками журнала: оценка с планом (куски с `acRefs`), закрыта; три единицы деления. */
function seedSplit(
  task: LiveTask,
  shared = false,
  move = false,
): World['units'] & { sharedReq: string | null } {
  const r1 = newId();
  const r2 = newId();
  // P216: R3 отдано обоим кускам (api раньше, web после неё) и открыто; R1 и R2 закрыты заранее.
  const r3 = shared ? newId() : null;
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
  [r1, r2].forEach((requirementId, i) =>
    task.append({
      kind: 'requirement.extracted',
      actor: 'core',
      data: {
        requirementId,
        ordinal: i + 1,
        text: i === 0 ? 'api.ts exports api.' : 'web.ts exports web.',
        source: 'request',
        stepId: null,
      },
    }),
  );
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
  // Мир с судьёй требований: сверка извлечения полная, иначе ворота `requirements-covered` закрыты ею.
  if (move)
    task.append({
      kind: 'requirement.reviewed',
      actor: 'core',
      data: { stepId: plan, complete: true, added: [] },
    });
  const pieces: { name: string; ownedPaths: string[]; role: Role; acRefs: string[] }[] = [
    { name: 'api', ownedPaths: OWNED.api, role: 'implement', acRefs: [r1, ...(r3 ? [r3] : [])] },
    { name: 'web', ownedPaths: OWNED.web, role: 'implement', acRefs: [r2, ...(r3 ? [r3] : [])] },
    {
      name: INTEGRATION_UNIT_NAME,
      ownedPaths: ['contract.test.ts'],
      role: INTEGRATION_ROLE,
      acRefs: [],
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
        deps:
          p.role === INTEGRATION_ROLE
            ? ['api', 'web']
            : p.name === 'web' && (r3 || move)
              ? ['api']
              : [],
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
  const add = (name: string, after: string[], role: Role): string => {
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
        ownedPaths: name === 'api' || name === 'web' ? OWNED[name] : [],
        after,
        contract: false,
        splitId,
        role,
      },
    });
    return unitId;
  };
  const api = add('api', [], 'implement');
  const web = add('web', r3 || move ? [api] : [], 'implement');
  const integration = add(INTEGRATION_UNIT_NAME, [api, web], INTEGRATION_ROLE);
  // R1 и R2 закрыты заранее (суд требований здесь не подключён): держать может только позднее.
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
  return { api, web, integration, sharedReq: r3 };
}

/** Стенд и всё, что поднято после него, снимается и при сбое сборки мира, не только в `afterEach`. */
async function world(
  shared = false,
  move: 'unconfirmed' | 'confirmed' | null = null,
): Promise<World> {
  const st = guardStand('agentdeck/unused');
  const undo: (() => Promise<void> | void)[] = [() => st.remove()];
  try {
    return await buildWorld(st, undo, shared, move);
  } catch (error) {
    for (const step of undo.reverse()) await Promise.resolve(step()).catch(() => undefined);
    throw error;
  }
}

async function buildWorld(
  st: GuardStand,
  undo: (() => Promise<void> | void)[],
  shared: boolean,
  move: 'unconfirmed' | 'confirmed' | null,
): Promise<World> {
  writeFileSync(join(st.main, 'README.md'), '# r\n');
  st.g(st.main, 'add', '-A');
  st.g(st.main, 'commit', '-qm', 'readme');
  st.g(st.main, 'push', '-q', 'origin', 'main');
  const stub = await startStubForge({ repo: st.bare });
  undo.push(() => stub.stop());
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
  undo.push(() => task.close());
  const units = seedSplit(task, shared, move !== null);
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
  let extracted = false;
  // Мир с судьёй требований (G1/G2b): модель сдаёт «покрыто» записью и подтверждения по сценарию
  // `script.claims` (по `<шаг>:<круг>`); дифф единицы — настоящий, git (`diffUnit` от базы проверок).
  const reqId = (n: number): string =>
    Object.entries(task.state.requirements).find(([, r]) => r.ordinal === n)![0];
  const confirmed = (n: number) => ({
    target: { kind: 'requirement', id: reqId(n) },
    verdict: 'confirmed',
    reason: 'compared with the tree',
  });
  const script: { claims: Record<string, Record<string, unknown>> } = { claims: {} };
  if (move) {
    script.claims['work:0'] = {
      requirements: [1, 2].map((n) => ({
        id: reqId(n),
        state: 'covered',
        evidence: ['rec-moved'],
      })),
    };
    script.claims['review:0'] = { confirmations: [confirmed(1)] };
  }
  const KEY = 'k'.repeat(64);
  const requirementsHook: ConductorHooks[] = move
    ? [
        requirementsHooks({
          registry: {
            live: (id: string) => (id === task.taskId ? task : undefined),
            mask: (text: string) => ({ text }),
          },
          verifier: {
            verify: {
              records: (_id: string, taskId: string) => ({
                value: {
                  verdict: 'pass',
                  checkId: 'tests',
                  taskId,
                  origin: 'core',
                  key: KEY,
                  unit: '.',
                  selection: [],
                },
              }),
              evidence: {
                now: async () => ({ value: { key: KEY, class: 'test-runner', closure: [''] } }),
                changed: async (t: LiveTask, b: { unitId: string }) => {
                  const dir = unitCopyOf(t, b.unitId)?.dir;
                  const base = gateBaseOf(t, b.unitId);
                  return dir && base ? diffUnit(dir, base, { env }) : { unknown: 'no copy' };
                },
              },
            },
          },
          note: () => undefined,
        } as unknown as ConductorWiringDeps),
      ]
    : [];
  const hooks: ConductorHooks[] = [
    { onUnitStart: wiring.onUnitStart! },
    integrationHooks({
      live: (id) => registry.live(id),
      prepare: (taskId, unitId) => copy.prepare(taskId, unitId),
      git: { env },
    }),
    {
      async postStep(s) {
        const name = nameOf(s.unitId);
        // web, идущая после api, правит и файл api (`api.ts` — путь единицы api): G1 переносит R1 к ней.
        const edits =
          s.def.id === 'work'
            ? {
                ...EDITS[name],
                ...(move && name === 'web' ? { 'api.ts': 'export const api = 2;\n' } : {}),
              }
            : undefined;
        const dir = unitCopyOf(task, s.unitId)?.dir;
        if (edits && dir)
          for (const [file, text] of Object.entries(edits)) writeFileSync(join(dir, file), text);
        // Ревью api отработало: ревью web подтверждает R2 (и R1 — только в мире «confirmed»).
        if (move && name === 'api' && s.def.id === 'review')
          script.claims['review:0'] = {
            confirmations: move === 'confirmed' ? [confirmed(1), confirmed(2)] : [confirmed(2)],
          };
        // P216 (ts-l-03): ревью web, идущей позже api по общему R3, подтверждает n/a — отпуск
        // строкой решения, как её пишет крючок требований (суд здесь не подключён).
        if (shared && name === 'web' && s.def.id === 'review' && !extracted) {
          extracted = true;
          seedRequirementsDecision(task, s.stepId, [
            {
              id: units.sharedReq!,
              ordinal: LATE_ORDINAL,
              verdict: 'n/a',
              reason: 'exported by api work, not web',
            },
          ]);
        }
        // Ревью api извлекает работу web (ts-l-02: план core-lib извлёк R9 каталога cli).
        // Миры переходов (G1) его не берут: открытое R3 держало бы задачу и в мире «подтверждено».
        if (!shared && !move && name === 'api' && s.def.id === 'review' && !extracted) {
          extracted = true;
          task.append({
            kind: 'requirement.extracted',
            actor: 'core',
            stepId: s.stepId,
            data: {
              requirementId: newId(),
              ordinal: LATE_ORDINAL,
              text: LATE_TEXT,
              source: 'request',
              stepId: s.stepId,
            },
          });
        }
        return { verdict: { ok: true }, facts: {} };
      },
      async onFinalGate() {
        return { verdict: { ok: true }, compositionId: newId() };
      },
    },
    ...requirementsHook,
    publish.hooks,
  ];
  const run = runTask(task, {
    hooks,
    scenarioOf: (ref) => presetOf(ref),
    sessions: Object.assign(new FakePort(script as never), { task }),
    raise: (r) => raiseHumanPoint(task, r),
    copyDirOf: (unitId) => unitCopyOf(task, unitId)?.dir ?? null,
    now: () => Date.now(),
  });
  undo.push(() => run.stop());
  const w: World = { st, stub, task, run, units };
  open.push(w);
  return w;
}

const linesOf = (task: LiveTask, kind: string) =>
  readJournalLines(task.dir, task.taskId).lines.filter((l) => l.kind === kind);

describe('D5 (ts-l-02): a requirement one unit extracted about a sibling unit is never lost', () => {
  it("api's review extracts work naming only web.ts → web's publish is refused naming R3, web gets no MR, the task never ends done; api still publishes", async () => {
    const w = await world();
    const { task, units } = w;
    const branch = (id: string) => task.state.units[id]!.branch;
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
    const webRefused = () =>
      Object.values(task.state.steps).find(
        (s) =>
          s.unitId === units.web &&
          s.stepDefId === 'publish' &&
          (s.reason ?? '').startsWith('publish-refused'),
      );
    await until(
      task,
      () => webRefused() !== undefined || linesOf(task, 'task.ended').length > 0,
      "web's publish refused or the task ended",
    );
    expect(linesOf(task, 'task.ended'), DEBUG()).toEqual([]);
    expect(webRefused()!.reason).toContain(`R${LATE_ORDINAL}`);

    // Требование не отпускает: круги правки кончаются вопросом человеку, задача не кончается.
    await until(
      task,
      () => Object.values(task.state.asks).some((a) => a.state === 'open'),
      'a human question once the rounds run out',
    );
    expect(linesOf(task, 'task.ended')).toEqual([]);
    // Вопрос точки 6 называет то, что держит: R3 с текстом, как отказ публикации.
    const asked = linesOf(task, 'human.asked').map(
      (l) => (l.data as { question: string }).question,
    );
    expect(
      asked.some((q) => q.includes(`R${LATE_ORDINAL} `) && q.includes(LATE_TEXT.slice(0, 40))),
      JSON.stringify(asked),
    ).toBe(true);
    const mrs = w.stub.state().mrs.map((m) => m.sourceBranch);
    expect(mrs).not.toContain(branch(units.web));
    expect(mrs).toContain(branch(units.api));

    // Ответ человека «остановить единицу» закрывает единицу, но «готово» с открытым требованием не даёт.
    const [askId] = Object.entries(task.state.asks).find(
      ([, a]) => a.state === 'open' && a.dedupe?.startsWith('round-cap:'),
    )!;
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
    await w.run.idle();
    // Ответ закрыл именно единицу web, и задача кончилась — не просто «done нет в пустом списке».
    expect(task.state.units[units.web]?.state, DEBUG()).toBe('closed');
    const outcomes = linesOf(task, 'task.ended').map(
      (l) => (l.data as { outcome: string }).outcome,
    );
    expect(outcomes, DEBUG()).toHaveLength(1);
    expect(outcomes, DEBUG()).not.toContain('done');
    expect(w.stub.state().mrs.map((m) => m.sourceBranch)).not.toContain(branch(units.web));
  }, 600_000);
});

describe("P216 (ts-l-03): a later sharer's n/a hands the requirement back", () => {
  it("api (earlier) and web (later) share R3, web's review confirms n/a → R3 stays with api, never n/a: api answers or is refused, a point 6 question names R3, the task never ends done", async () => {
    const w = await world(true);
    const { task, units } = w;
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
    const openAsk = () => Object.values(task.state.asks).some((a) => a.state === 'open');
    await until(
      task,
      () => openAsk() || linesOf(task, 'task.ended').length > 0,
      'a human question naming R3, or the task ended',
    );
    expect(linesOf(task, 'task.ended'), DEBUG()).toEqual([]);
    const r3 = Object.values(task.state.requirements).find((r) => r.ordinal === LATE_ORDINAL);
    expect(r3?.verdict, DEBUG()).not.toBe('n/a');
    const asked = linesOf(task, 'human.asked').map(
      (l) => (l.data as { question: string }).question,
    );
    expect(
      asked.some((q) => q.includes(`R${LATE_ORDINAL} `)),
      JSON.stringify(asked),
    ).toBe(true);
    // Держатель — api: её публикация отказана или у неё круг ответа по R3; web, отпустившая, не держит.
    const apiTouched = Object.values(task.state.steps).some(
      (s) =>
        s.unitId === units.api &&
        ((s.reason ?? '').includes(`R${LATE_ORDINAL}`) ||
          (s.stepDefId === 'answer-reviewers' && s.round >= 1)),
    );
    expect(apiTouched, DEBUG()).toBe(true);
  }, 600_000);
});

describe("G1 + G2b (ts-l-03/ts-l-04, real git): a unit that edits another unit's settled file answers for its requirements", () => {
  const debugOf = (w: World) => () =>
    JSON.stringify({
      units: Object.values(w.task.state.units).map((u) => [u.name, u.state]),
      steps: Object.values(w.task.state.steps)
        .sort((a, b) => a.startedSeq - b.startedSeq)
        .map((s) => [
          w.task.state.units[s.unitId]?.name,
          s.stepDefId,
          s.round,
          s.state,
          s.reason?.slice(0, 160),
        ]),
      requirements: Object.values(w.task.state.requirements).map((r) => [r.ordinal, r.verdict]),
    });
  const movedLines = (task: LiveTask) =>
    linesOf(task, 'decision')
      .map(
        (l) => l.data as { class: string; output: { moved?: { id: string; to: string | null }[] } },
      )
      .filter((d) => d.class === 'requirements')
      .flatMap((d) => d.output.moved ?? []);

  it("web edits api.ts after api's review confirmed R1 → R1 moves to web; web's review does not confirm it → a web step is refused naming R1 and the task never ends done", async () => {
    const w = await world(false, 'unconfirmed');
    const { task, units } = w;
    DEBUG = debugOf(w);
    const r1 = Object.entries(task.state.requirements).find(([, r]) => r.ordinal === 1)![0];
    const webNamesR1 = () =>
      Object.values(task.state.steps).some(
        (s) => s.unitId === units.web && (s.reason ?? '').includes('R1'),
      ) ||
      linesOf(task, 'human.asked').some((l) =>
        (l.data as { question: string }).question.includes('R1 '),
      );
    await until(
      task,
      () => webNamesR1() || linesOf(task, 'task.ended').length > 0,
      'a web step or a question names R1',
    );
    expect(linesOf(task, 'task.ended'), DEBUG()).toEqual([]);
    expect(webNamesR1(), DEBUG()).toBe(true);
    expect(movedLines(task), DEBUG()).toContainEqual(
      expect.objectContaining({ id: r1, to: units.web }),
    );
    expect(task.state.requirements[r1]?.verdict, DEBUG()).toBe('open');
    expect(w.stub.state().mrs.map((m) => m.sourceBranch)).not.toContain(
      task.state.units[units.web]!.branch,
    );
  }, 600_000);

  it("the same world where web's review confirms R1 after the move → R1 is covered by web's confirmation and the task ends done", async () => {
    const w = await world(false, 'confirmed');
    const { task, units } = w;
    DEBUG = debugOf(w);
    const r1 = Object.entries(task.state.requirements).find(([, r]) => r.ordinal === 1)![0];
    await until(task, () => linesOf(task, 'task.ended').length > 0, 'the task ended');
    expect(
      linesOf(task, 'task.ended').map((l) => (l.data as { outcome: string }).outcome),
      DEBUG(),
    ).toEqual(['done']);
    expect(movedLines(task), DEBUG()).toContainEqual(
      expect.objectContaining({ id: r1, to: units.web }),
    );
    expect(task.state.requirements[r1]?.verdict, DEBUG()).toBe('covered');
  }, 600_000);
});
