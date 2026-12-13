import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import type { StepDoneCall } from '@agentdeck/contracts/core/model-tools';
import type { StepDef } from '@agentdeck/contracts/core/scenario';
import type { ModelCheckReply } from '../../conductor/checks/index.ts';
import { pinnedBaseOf, unitCopyOf } from '../../conductor/copy/index.ts';
import { bindingOf } from '../../conductor/model-tools/binding.ts';
import { seedSession } from '../../conductor/model-tools/__fixtures__/seed.ts';
import type { RedBeforeDecision } from '../../conductor/outcomes/outcomes.types.ts';
import { FIRST_ROUND } from '../../journal/__fixtures__/journal-harness.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { commonDirSync, workTreeOf } from '../../platform/git/common-dir.ts';
import { envDigester, readKey } from '../../verifier/key/index.ts';
import { captureEntry } from '../verifier-wiring/capture-entry.ts';
import {
  addUnit,
  commitIn,
  dropStands,
  INTEGRATION_ROLE,
  placed,
  stand,
  type Stand,
  VITEST,
  VITEST_REPO,
  WORKSPACE,
} from './__fixtures__/split-stand.ts';

/**
 * Каждый читатель базы единицы интеграции судит от закреплённой базы задачи (s13, раунд 1b).
 * Копия интеграции стоит на слиянии голов частей: дифф от него пуст, и красное-до, улики
 * `step_done`, изменённые единицы проверки модели и «до» контракта не видели бы изменений частей. Единица цепочки (её копия выросла из головы предшественника) держит свою базу:
 * чужие правки предшественника — не её изменения. Раунд 1c: то же для области прогона, пойманного из
 * сессии, и для базы в ключе проверки, зависящей от базы. Стенд — настоящий (`__fixtures__/split-stand.ts`).
 */

afterAll(dropStands, 240_000);

const def = (kind: string, over: Partial<StepDef> = {}): StepDef =>
  ({ id: kind, kind, gate: [], ...over }) as unknown as StepDef;
const DONE = { outcome: 'done' } as unknown as StepDoneCall;

function startStep(s: Stand, unitId: string, stepKind: string): string {
  const stepId = newId();
  s.task.append({
    kind: 'step.started',
    actor: 'core',
    unitId,
    stepId,
    data: { stepId, unitId, stepKind, budgetMs: 600_000, ...FIRST_ROUND },
  });
  s.task.append({
    kind: 'step.transition',
    actor: 'core',
    stepId,
    data: { stepId, event: 'start', from: 'queued', to: 'running' },
  });
  return stepId;
}

function ctx(s: Stand, unitId: string, stepDef: StepDef) {
  return {
    taskId: s.task.taskId,
    unitId,
    repoKey: 'r1',
    copyDir: unitCopyOf(s.task, unitId)?.dir ?? null,
    stepId: startStep(s, unitId, stepDef.kind),
    def: stepDef,
    round: 1,
    sessionId: null,
  };
}

function binding(s: Stand, unitId: string) {
  const seeded = seedSession(s.task, { stepKind: 'review', unitId });
  const bound = bindingOf(s.task, seeded.sessionId);
  if (!('binding' in bound)) throw new Error(bound.reason);
  return bound.binding;
}

// Модуль на базе уже есть, функции в нём нет: на базе тест красный по утверждению, а не по загрузке.
const MUL = 'export const add = (a, b) => a + b;\nexport const mul = (a, b) => a * b;\n';
const MUL_TEST =
  "import * as m from '../src/add.mjs';\ndescribe('mul', () => { it('multiplies', () => { expect(m.mul?.(2, 3)).toBe(6); }); });\n";

/**
 * math (src, test) и docs — части; tail — после math (копия из головы math); интеграция — после
 * math и docs (копия — слияние их голов).
 */
async function vitestSplit() {
  const s = await stand(VITEST_REPO);
  const split = newId();
  const math = addUnit(s.task, 'math', ['src/**', 'test/**'], [], split);
  const docs = addUnit(s.task, 'docs', ['docs/**'], [], split);
  const mathDir = await placed(s, math);
  commitIn(mathDir, 'src/add.mjs', MUL);
  commitIn(mathDir, 'test/mul.test.mjs', MUL_TEST);
  commitIn(await placed(s, docs), 'docs/notes.md', '# notes\n');
  const tail = addUnit(s.task, 'tail', ['lib/**'], [math], split);
  commitIn(await placed(s, tail), 'lib/tail.md', '# tail\n');
  const integ = addUnit(s.task, 'integration', [], [math, docs], split, INTEGRATION_ROLE);
  await placed(s, integ);
  return { s, tail, integ };
}

/** core-lib — часть; api — после неё; интеграция — после обеих. */
async function workspaceSplit() {
  const s = await stand(WORKSPACE);
  const split = newId();
  const core = addUnit(s.task, 'core-lib-minor', ['packages/core-lib/**'], [], split);
  const api = addUnit(s.task, 'api-minor', ['packages/api/**'], [core], split);
  commitIn(await placed(s, core), 'packages/core-lib/index.mjs', "export const FIELD = 'minor';\n");
  commitIn(await placed(s, api), 'packages/api/NOTES.md', '# api\n');
  const integ = addUnit(s.task, 'integration', [], [core, api], split, INTEGRATION_ROLE);
  await placed(s, integ);
  return { s, api, integ };
}

describe('integration unit base readers use the task pin; chain units keep theirs (s13 1b)', () => {
  it('red-before and step_done evidence at the integration see the parts’ changes; the chain unit sees only its own', async () => {
    expect(VITEST).toBeDefined();
    const { s, tail, integ } = await vitestSplit();
    const work = def('work', { regression: { checkId: 'tests' } });
    const atInteg = await s.hooks.postStep!(ctx(s, integ, work), DONE);
    const red = atInteg.facts.redBefore as RedBeforeDecision;
    expect(red.tests.map((t) => t.file)).toEqual(['test/mul.test.mjs']);
    expect(red.proven).toBe(true);
    const atTail = await s.hooks.postStep!(ctx(s, tail, work), DONE);
    expect((atTail.facts.redBefore as RedBeforeDecision).tests).toEqual([]);

    const evidence = s.verifier.verify.evidence;
    if (!evidence) throw new Error('verifier wiring has no evidence reader');
    const changed = await evidence.changed(s.task, binding(s, integ));
    expect('value' in changed && [...changed.value].sort()).toEqual([
      'docs/notes.md',
      'src/add.mjs',
      'test/mul.test.mjs',
    ]);
    expect(await evidence.changed(s.task, binding(s, tail))).toEqual({ value: ['lib/tail.md'] });
  }, 240_000);

  it('a model check at the integration runs the parts’ changed units; the chain unit runs only its own', async () => {
    const { s, api, integ } = await workspaceSplit();
    const unitsOf = async (unitId: string) => {
      const reply = (await s.verifier.queue.check(s.task, binding(s, unitId), {
        checkId: 'pkg:typecheck',
      })) as ModelCheckReply;
      return reply.units.map((u) => u.unit).sort();
    };
    expect(await unitsOf(integ)).toEqual(['api', 'core-lib']);
    expect(await unitsOf(api)).toEqual(['api']);
  }, 240_000);

  it('a contract check at the integration compares with the task pin: the part’s breaking change is red; the chain unit compares with its own base', async () => {
    const fix = (f: string) =>
      readFileSync(
        fileURLToPath(
          new URL(`../../verifier/classes/__fixtures__/contract/${f}`, import.meta.url),
        ),
        'utf8',
      );
    const checks = {
      v: 1,
      checks: [{ id: 'api', class: 'contract', argv: ['api/pets.yaml'], requiredAt: ['publish'] }],
    };
    const s = await stand({
      'api/pets.yaml': fix('pets.base.yaml'),
      '.agentdeck/checks.json': `${JSON.stringify(checks)}\n`,
    });
    const split = newId();
    const schema = addUnit(s.task, 'schema', ['api/**'], [], split);
    const docs = addUnit(s.task, 'docs', ['docs/**'], [], split);
    commitIn(await placed(s, schema), 'api/pets.yaml', fix('pets.copy.yaml'));
    commitIn(await placed(s, docs), 'docs/notes.md', '# notes\n');
    const tail = addUnit(s.task, 'tail', ['lib/**'], [schema], split);
    commitIn(await placed(s, tail), 'lib/tail.md', '# tail\n');
    const integ = addUnit(s.task, 'integration', [], [schema, docs], split, INTEGRATION_ROLE);
    await placed(s, integ);
    const verdictOf = async (unitId: string) =>
      (
        (await s.verifier.queue.check(s.task, binding(s, unitId), {
          checkId: 'api',
        })) as ModelCheckReply
      ).verdict;
    expect(await verdictOf(integ)).toBe('fail');
    expect(await verdictOf(tail)).toBe('pass');
  }, 240_000);

  it('a session-captured run scopes from the unit’s check base: the integration sees the parts’ units, the chain unit only its own (s13 1c)', async () => {
    const { s, api, integ } = await workspaceSplit();
    const seen: { baseRef: string | null; units: string[] }[] = [];
    const queue = s.verifier.queue;
    const entry = captureEntry({
      // Настоящая очередь; обёртка только записывает базу и ответ области.
      queue: {
        parts: () => queue.parts(),
        scope: async (repo, taskId) => {
          const got = await queue.scope(repo, taskId);
          seen.push({ baseRef: repo.baseRef, units: [...got.changedUnits].sort() });
          return got;
        },
      },
      registry: { open: async () => ({ task: s.task }) } as never,
      workTree: (dir) => workTreeOf(dir),
      commonDir: commonDirSync,
      now: Date.now,
      // Суд здесь — об области; занятая арендой очередь не ждётся.
      joinMs: 0,
    });
    const askFrom = async (unitId: string) => {
      const { sessionId } = seedSession(s.task, { stepKind: 'review', unitId });
      await entry.ask({
        road: 'capture-wrapper',
        origin: 'session',
        taskId: s.task.taskId,
        sessionId,
        stepId: null,
        argv: ['node', 'probe.mjs'],
        cwd: unitCopyOf(s.task, unitId)?.dir ?? '',
        envDigest: '',
        env: {},
        caller: { pid: process.pid, pidStart: 0 },
      });
      return seen.at(-1);
    };
    expect(await askFrom(integ)).toEqual({ baseRef: s.head, units: ['api', 'core-lib'] });
    expect(await askFrom(api)).toEqual({ baseRef: pinnedBaseOf(s.task, api), units: ['api'] });
    expect(pinnedBaseOf(s.task, api)).not.toBe(s.head);
  }, 240_000);

  it('the key of a base-dependent check fingerprints the base its run compares with: the chain unit’s own base, not the task pin (s13 1c)', async () => {
    const { s, api, integ } = await workspaceSplit();
    const parts = await s.verifier.queue.parts();
    if (!('value' in parts)) throw new Error('verifier not ready');
    const baseOf = async (unitId: string) => {
      const dir = unitCopyOf(s.task, unitId)?.dir ?? '';
      const scope = await s.verifier.queue.scope({ repoKey: 'r1', path: dir, baseRef: null });
      if (!('value' in scope.registry)) throw new Error('registry unreadable');
      const registry = scope.registry.value;
      const twin = registry.checks.find((c) => c.id === 'pkg:typecheck');
      if (!twin) throw new Error('no pkg:typecheck');
      const entry = { ...twin, baseDependent: true };
      const unit = 'core-lib';
      const wired = await parts.value.deps.key({
        req: {
          road: 'conductor',
          origin: 'core',
          taskId: s.task.taskId,
          stepId: null,
          project: 'r1',
          copyDir: dir,
          class: 'deliver',
          phase: 'final',
          checkId: entry.id,
          unit,
          changedUnits: [],
          exec: 'core',
        },
        entry,
        registry,
        unit,
        selection: [],
      });
      const at = async (baseRev: string | undefined) => {
        const k = await readKey({
          repo: dir,
          entry,
          registry,
          unit,
          selection: [],
          rev: 'worktree',
          baseRev: baseRev ?? null,
          tools: {},
          env: {},
          envDigest: envDigester(Buffer.alloc(32, 7)),
        });
        return 'value' in k ? k.value.parts.base : `no key: ${JSON.stringify(k)}`;
      };
      return {
        wired: 'value' in wired ? wired.value.parts.base : `no key: ${JSON.stringify(wired)}`,
        own: await at(pinnedBaseOf(s.task, unitId)),
        pin: await at(s.head),
      };
    };
    const chain = await baseOf(api);
    // core-lib на базе api (голова core-lib) уже изменён — отпечатки двух баз различимы.
    expect(chain.own).not.toBe(chain.pin);
    expect(chain.wired).toBe(chain.own);
    const atInteg = await baseOf(integ);
    expect(atInteg.wired).toBe(atInteg.pin);
  }, 240_000);
});
