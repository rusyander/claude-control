import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { StepDoneCall } from '@agentdeck/contracts/core/model-tools';
import { afterAll, describe, expect, it } from 'vitest';
import type { ConductorWiringDeps } from '../bootstrap/conductor-wiring/conductor-wiring.types.ts';
import { splitHooksWith } from '../bootstrap/conductor-wiring/split.ts';
import { createWiringHooks } from '../bootstrap/conductor-wiring/wiring.ts';
import { copyWiring } from '../bootstrap/copy-wiring.ts';
import { PROFILE } from '../conductor/copy/__fixtures__/copy-harness.ts';
import { unitCopyOf } from '../conductor/copy/index.ts';
import { leadConfigOf } from '../conductor/classify/index.ts';
import { estimateTask, scenarioRefOf } from '../conductor/estimate/index.ts';
import { leadEstimate } from '../conductor/intake/estimate-seed.ts';
import { INTEGRATION_ROLE } from '../conductor/gates/index.ts';
import { INTEGRATION_GATE_STEP, integrationHooks } from '../conductor/gates/integration-hooks.ts';
import { raiseHumanPoint } from '../conductor/human/raise.ts';
import { FakePort, ROUTE } from '../conductor/run/__fixtures__/run-harness.ts';
import { runTask } from '../conductor/run/run.ts';
import type { ConductorHooks, RunHandle } from '../conductor/run/run.types.ts';

type SendOrigin = Parameters<FakePort['send']>[3];
import { presetOf } from '../conductor/scenario/index.ts';
import { estimateBody, g, gitRepo, testEnv } from '../conductor/split/__fixtures__/split-stand.ts';
import { createTaskRegistry } from '../conductor/tasks.ts';
import { deps as journalDeps } from '../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../journal/read-lines.ts';
import type { LiveTask } from '../journal/resume.ts';
import { newId } from '../lib/ids/uuidv7.ts';
import { copyProfileDeps } from '../bootstrap/verifier-wiring/queue.ts';
import { ensureCoreHome } from '../platform/core-home.ts';
import { profileOf } from '../verifier/profile/index.ts';
import { proofRepo } from './__fixtures__/proof/repos/repos.ts';

/**
 * P4d (этап 13, форма stage4-d на синтетическом монорепо): задача ведущего (класс L) идёт
 * настоящим исполнителем (`runTask`, пресет `lead`) от оценки: шаг плана сдаёт `step_done.units`
 * с НАСТОЯЩИМИ путями владения пакетов (`packages/core-lib/**`, `packages/api/**`), крючки деления
 * продукта (`splitHooksWith`) проверяют предложение (`split-check`), решают и запускают деление —
 * две единицы и единица интеграции роли `integrate` после обеих. Работа единиц правит свои пакеты
 * в своих копиях (настоящая обвязка копий) и коммитит; ворота интеграции сливают головы — копия
 * интеграции несёт обе правки. Подделаны модель (сессии сдают шаги; правку делает крючок после
 * шага `work`) и проверяющий финальной проверки (зелёный состав).
 */

/** Проверка куска плана — проверка по пакетам профиля синтетического монорепо. */
const CHECK = 'pkg:test';
const CORE_LIB = 'packages/core-lib/src/split-note.ts';
const API = 'packages/api/src/split-note.ts';
const EDITS: Record<string, Record<string, string>> = {
  'core-lib': { [CORE_LIB]: "export const coreLibSplit = 'core-lib unit';\n" },
  api: { [API]: "export const apiSplit = 'api unit';\n" },
};

const roots: string[] = [];
const runs: RunHandle[] = [];
const tasks: LiveTask[] = [];
afterAll(async () => {
  for (const r of runs) await r.stop();
  for (const t of tasks) t.close();
  for (const r of roots)
    rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}, 60_000);

/** Порт модели: шаг `plan` сдаёт заявление с единицами деления, остальное — как у `FakePort`. */
class PlanPort extends FakePort {
  private readonly units: NonNullable<StepDoneCall['units']>;
  constructor(units: NonNullable<StepDoneCall['units']>) {
    super({});
    this.units = units;
  }
  override send(sessionId: string, text: string, cmdId: string, origin?: SendOrigin) {
    const sess = this.sessions.get(sessionId);
    const rec = sess ? this.task.state.steps[sess.stepId] : undefined;
    if (!sess || sess.ended || rec?.stepDefId !== 'plan' || rec.state !== 'running')
      return super.send(sessionId, text, cmdId, origin);
    const claim: StepDoneCall = {
      stepId: sess.stepId,
      outcome: 'done',
      requirements: [],
      units: this.units,
      summary: 'split by package: core-lib, api',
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

const linesOf = (task: LiveTask): JournalLine[] =>
  readJournalLines(task.dir, task.taskId).lines as JournalLine[];
const decisionsOf = (task: LiveTask, cls: string) =>
  linesOf(task).filter(
    (l) => l.kind === 'decision' && (l.data as { class: string }).class === cls,
  ) as JournalLine<'decision'>[];

async function until(pred: () => boolean, what: () => string, ms = 120_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`until: ${what()}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('P4d split stub task on the synthetic monorepo', () => {
  it('L lead task: plan step_done with package-owned units → split-check accepted, 2 units + integration; each unit edits its package, the integration copy merges both', async () => {
    const root = mkdtempSync(join(tmpdir(), 'p4d-'));
    roots.push(root);
    const repo = gitRepo(root, 'ledgerly', proofRepo('synthetic').files);
    const layout = ensureCoreHome(join(root, 'home'));
    const registry = createTaskRegistry(layout.tasks, journalDeps());
    // Набор маршрутов задачи — один маршрут заглушки (у стенда деления он пуст: шагов там нет).
    const env = {
      ...testEnv(layout.scenarios),
      allowedRoutes: () => ({ routes: [ROUTE], level: 2 as const }),
      // Договор плана: проверка куска — id реестра НАСТОЯЩЕГО профиля репозитория (как проводка).
      checksOf: async (r: { repoKey: string; path: string }) => {
        const p = await profileOf(r, copyProfileDeps(layout.profiles));
        return 'value' in p ? p.value.registry.checks.map((c) => c.id) : null;
      },
    };
    const body = estimateBody([repo], {
      scenario: { preset: 'lead' },
      source: { kind: 'text', body: 'Split by package.', fetchedAt: 1, digest: 'd'.repeat(64) },
      launchPolicy: 'auto',
    });
    // Приём ведущего — как маршрут оценки API (`api/estimate.ts`): без него задача не ведущего.
    const lead = leadEstimate(
      body.fields,
      scenarioRefOf(body.fields.scenario),
      (text) => registry.mask(text).text,
      leadConfigOf(layout),
    );
    if (lead.kind !== 'lead') throw new Error(`not a lead estimate: ${JSON.stringify(lead)}`);
    const out = await estimateTask(body, registry, env, lead.seed);
    if (out.status === 422) throw new Error(out.problems.join('; '));
    const task = registry.live(out.reply.taskId)!;
    tasks.push(task);
    expect(task.state.task).toBe('estimating');
    // Класс решением `classify`, как его пишет классификатор: план — у M и шире, интеграция — L/XL.
    task.append({
      kind: 'decision',
      actor: 'core',
      data: {
        decisionId: newId(),
        class: 'classify',
        inputs: [],
        facts: [],
        numbers: {},
        reasons: [],
        output: { class: 'L' },
      },
    });
    const repoKey = task.state.created!.repos[0]!.repoKey;
    const port = Object.assign(
      new PlanPort([
        { name: 'core-lib', repo: repoKey, ownedPaths: ['packages/core-lib/**'], check: CHECK },
        { name: 'api', repo: repoKey, ownedPaths: ['packages/api/**'], check: CHECK },
      ]),
      { task },
    );
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    } as Record<string, string>;
    const copy = copyWiring({
      registry,
      layout,
      profileOf: async () => PROFILE,
      root: join(root, 'copies'),
      git: { env: gitEnv },
      install: async () => ({ exit: 0, timedOut: false, ms: 1, output: 'no install' }),
      env: async () => ({ PATH: process.env.PATH ?? '' }),
    });
    const deps = { registry, layout, note: () => undefined } as unknown as ConductorWiringDeps;
    const wiring = createWiringHooks(deps, { copy });
    const nameOf = (unitId: string) => task.state.units[unitId]?.name ?? '';
    const hooks: ConductorHooks[] = [
      splitHooksWith(deps, env),
      { onUnitStart: wiring.onUnitStart! },
      integrationHooks({
        live: (id) => registry.live(id),
        prepare: (taskId, unitId) => copy.prepare(taskId, unitId),
        git: { env: gitEnv },
      }),
      {
        // «Модель» шага работы правит свой пакет в своей копии и коммитит, как сессия.
        async postStep(s) {
          const edits = s.def.id === 'work' ? EDITS[nameOf(s.unitId)] : undefined;
          const dir = unitCopyOf(task, s.unitId)?.dir;
          if (edits && dir) {
            for (const [file, text] of Object.entries(edits)) writeFileSync(join(dir, file), text);
            g(dir, 'add', '--', ...Object.keys(edits));
            g(dir, 'commit', '-q', '-m', `${nameOf(s.unitId)}: split note`);
          }
          return { verdict: { ok: true }, facts: {} };
        },
        async onFinalGate() {
          return { verdict: { ok: true }, compositionId: newId() };
        },
      },
    ];
    const run = runTask(task, {
      hooks,
      scenarioOf: (ref) => presetOf(ref),
      sessions: port,
      raise: (r) => raiseHumanPoint(task, r),
      copyDirOf: (unitId) => unitCopyOf(task, unitId)?.dir ?? null,
      now: () => Date.now(),
    });
    runs.push(run);
    const debug = () =>
      JSON.stringify({
        task: task.state.task,
        units: Object.values(task.state.units).map((u) => [u.name, u.state, u.role ?? null]),
        steps: Object.values(task.state.steps)
          .sort((a, b) => a.startedSeq - b.startedSeq)
          .map((s) => [task.state.units[s.unitId]?.name, s.stepDefId, s.state, s.reason]),
        asks: Object.values(task.state.asks).map((a) => [a.dedupe, a.state]),
        lead: [task.state.created?.lead ?? null, task.state.lead?.taskClass ?? null],
        classify: decisionsOf(task, 'classify').map((d) => d.data.output),
        tail: linesOf(task)
          .slice(-12)
          .map((l) => `${l.kind} ${JSON.stringify(l.data).slice(0, 240)}`),
      });

    const integrationUnit = () =>
      Object.entries(task.state.units).find(([, u]) => u.role === INTEGRATION_ROLE);
    const gateDone = () =>
      Object.values(task.state.steps).some(
        (s) =>
          s.unitId === integrationUnit()?.[0] &&
          s.stepDefId === INTEGRATION_GATE_STEP &&
          s.state === 'done',
      );
    await until(() => gateDone() || task.state.ended !== null, debug, 150_000);
    expect(gateDone(), debug()).toBe(true);

    // Деление: проверка предложения принята, две единицы с путями пакетов, интеграция после обеих.
    const checks = decisionsOf(task, 'split-check');
    expect(checks.length, debug()).toBeGreaterThan(0);
    expect(checks.at(-1)!.data.output).toMatchObject({ verdict: 'accepted' });
    const kinds = linesOf(task).map((l) => l.kind);
    expect(kinds).toContain('split.proposed');
    expect(kinds).toContain('split.decided');
    const parts = Object.entries(task.state.units).filter(([, u]) => u.splitId !== null);
    const work = parts.filter(([, u]) => u.role !== INTEGRATION_ROLE);
    expect(work.map(([, u]) => [u.name, u.ownedPaths]).sort()).toEqual([
      ['api', ['packages/api/**']],
      ['core-lib', ['packages/core-lib/**']],
    ]);
    const [integId, integ] = integrationUnit()!;
    expect(integ.ownedPaths).toEqual([]);
    expect([...integ.after].sort()).toEqual(work.map(([id]) => id).sort());
    // Владение: ни одна единица работы не вышла за свои пути. Интеграция путей не держит — её
    // работа и есть слияние чужих правок, суда владения над ней нет и ложного сигнала тоже.
    const ownership = linesOf(task)
      .filter((l) => l.kind === 'signal' && (l.data as { signal: string }).signal === 'ownership')
      .map((l) => ({
        unit: nameOf(l.unitId ?? ''),
        detail: (l.data as { detail?: string }).detail,
      }));
    expect(ownership).toEqual([]);
    expect(decisionsOf(task, 'ownership').filter((d) => d.unitId === integId)).toEqual([]);
    expect(decisionsOf(task, 'ownership').length).toBeGreaterThanOrEqual(work.length);

    // Интеграция: копия — слияние голов обеих единиц, обе правки на месте.
    const merged = unitCopyOf(task, integId)?.dir;
    expect(merged, debug()).toBeDefined();
    expect(readFileSync(join(merged!, CORE_LIB), 'utf8')).toBe(EDITS['core-lib']![CORE_LIB]);
    expect(readFileSync(join(merged!, API), 'utf8')).toBe(EDITS['api']![API]);
    for (const [id] of work)
      expect(g(merged!, 'merge-base', '--is-ancestor', task.state.units[id]!.branch, 'HEAD')).toBe(
        '',
      );
  }, 200_000);
});
