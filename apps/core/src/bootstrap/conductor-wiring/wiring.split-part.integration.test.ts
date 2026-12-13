import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { gateBaseOf, pinnedBaseOf, unitCopyOf } from '../../conductor/copy/index.ts';
import { gatePartOf } from '../../conductor/gates/index.ts';
import { finalGate } from '../../conductor/outcomes/index.ts';
import { afterAccept, deliverableOf, proposeSplit } from '../../conductor/split/index.ts';
import type { ProposedUnit } from '../../conductor/split/index.ts';
import { testEnv } from '../../conductor/split/__fixtures__/split-stand.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import {
  addUnit,
  commitIn,
  composeLines,
  dropStands,
  gate,
  git,
  INTEGRATION_ROLE,
  placed,
  stand,
  VITEST,
  VITEST_REPO,
  WORKSPACE,
} from './__fixtures__/split-stand.ts';

/**
 * Итоговый шлюз части деления на настоящем пути (s13, ts-l-01): временный git-репозиторий —
 * воркспейс pnpm с корневым `typecheck: pnpm -r typecheck` и пакетами core-lib и api, CI гоняет
 * `pnpm typecheck` (обязательна только проверка корня на весь репо); настоящее обнаружение профиля,
 * настоящая копия-worktree, настоящие прогоны проверок обвязкой `buildVerifierWiring`, живой журнал
 * со строкой решения `compose` (стенд — `__fixtures__/split-stand.ts`). Вторая сцена — база шлюза
 * интеграции: копия интеграции стоит на слиянии голов частей, дифф от него пуст, шлюз судит от
 * закреплённой базы задачи.
 */

afterAll(dropStands, 240_000);

/** core-lib — первая часть, api — после неё; интеграция (по желанию) — после обеих. */
async function coreLibPart(withIntegration: boolean, edit: Record<string, string>) {
  const s = await stand(WORKSPACE);
  const split = newId();
  const core = addUnit(
    s.task,
    'core-lib-minor',
    ['packages/core-lib/**', 'CONTRIBUTING.md'],
    [],
    split,
  );
  const api = addUnit(s.task, 'api-minor', ['packages/api/**'], [core], split);
  if (withIntegration) addUnit(s.task, 'integration', [], [core, api], split, INTEGRATION_ROLE);
  const dir = await placed(s, core);
  for (const [path, text] of Object.entries(edit)) writeFileSync(join(dir, path), text);
  return { s, core, out: await gate(s, core, dir) };
}

const RENAME = { 'packages/core-lib/index.mjs': "export const FIELD = 'minor';\n" };

describe('final gate of a split part on the real path (s13 ts-l-01)', () => {
  it('(a) a part whose whole-repo typecheck is red only in a sibling package is ready; the compose line names the deferral', async () => {
    const { s, out } = await coreLibPart(true, RENAME);
    const line = composeLines(s).at(-1);
    expect(line?.data.reasons).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /^deferred: js:typecheck:\. \(red on the whole repo; own units core-lib green by pkg:typecheck/,
        ),
      ]),
    );
    expect(out.verdict).toEqual({ ok: true });
    expect(line?.data.numbers).toMatchObject({ deferred: 1, unmet: 0 });
    const output = line?.data.output as {
      kind: string;
      units: { checkId: string; unit: string; verdict: string }[];
    };
    expect(output.kind).toBe('ready');
    expect(output.units.map((u) => `${u.checkId}:${u.unit}:${u.verdict}`)).toEqual([
      'pkg:typecheck:core-lib:pass',
    ]);
  }, 240_000);

  it('(b) a part whose own package check is red is refused, naming its own package pair', async () => {
    const { s, out } = await coreLibPart(true, {
      ...RENAME,
      'packages/core-lib/check.mjs': 'process.exit(1);\n',
    });
    expect(out.verdict).not.toEqual({ ok: true });
    const reasons = composeLines(s).at(-1)?.data.reasons as string[];
    expect(reasons.some((r) => r.startsWith('red-unchanged: pkg:typecheck:core-lib'))).toBe(true);
    expect(reasons.find((r) => r.startsWith('red-unchanged: js:typecheck:.'))).toMatch(
      /part gate: twin pkg:typecheck:core-lib fail\/defect$/,
    );
  }, 240_000);

  it('(d) rounds run out while the package form never records: the refusal names the held whole-repo red and the missing record (s13 1c)', async () => {
    const s = await stand(WORKSPACE);
    const split = newId();
    const core = addUnit(s.task, 'core-lib-minor', ['packages/core-lib/**'], [], split);
    const api = addUnit(s.task, 'api-minor', ['packages/api/**'], [core], split);
    addUnit(s.task, 'integration', [], [core, api], split, INTEGRATION_ROLE);
    const dir = await placed(s, core);
    for (const [path, text] of Object.entries(RENAME)) writeFileSync(join(dir, path), text);
    const parts = await s.verifier.queue.parts();
    if (!('value' in parts)) throw new Error('verifier not ready');
    const { service, deps } = parts.value;
    const part = gatePartOf(s.task.state, core);
    if (!part) throw new Error('no part');
    // Предусловие сцены — прогон пакетной формы не даёт записи; шлюз, его раунды и compose — настоящие.
    const twinAsks: string[] = [];
    const got = await finalGate(
      {
        taskId: s.task.taskId,
        unitId: core,
        stepId: null,
        project: 'r1',
        copyDir: dir,
        sourceRepo: s.repo,
        baseRef: gateBaseOf(s.task, core) ?? s.head,
        part,
      },
      {
        service: {
          requestCheck: async (req) => {
            if (req.checkId !== 'pkg:typecheck') return service.requestCheck(req);
            twinAsks.push(req.unit);
            return {
              kind: 'refuse',
              unmet: [{ code: 'record-missing', subject: req.unit, next: 'no record' }],
              next: 'no record',
            } as unknown as Awaited<ReturnType<typeof service.requestCheck>>;
          },
        },
        checks: deps,
        pollMs: 50,
        waitMs: 120_000,
      },
    );
    if (!('value' in got)) throw new Error(`final gate: ${JSON.stringify(got)}`);
    // Шесть раундов по умолчанию: повтор дельты по имени (F10) и повтор на базе (F12) — по раунду
    // между прогоном и судом.
    expect(got.value.rounds).toBe(6);
    expect(twinAsks.length).toBe(6);
    const decision = got.value.decision;
    expect(decision.kind).toBe('refuse');
    if (decision.kind !== 'refuse') return;
    expect(decision.unmet.map((u) => [u.code, u.subject])).toEqual([
      [
        'red-unchanged',
        expect.stringMatching(
          /^js:typecheck:\. \(defect: .*; part gate: twin pkg:typecheck:core-lib not run yet$/,
        ),
      ],
      ['record-missing', 'pkg:typecheck:core-lib (unit)'],
    ]);
  }, 300_000);

  it('(e) a plan naming literal file paths still gets its part gate: the sibling red is deferred, not refused (D9)', async () => {
    const s = await stand(WORKSPACE);
    const split = newId();
    // План назвал файлы, а не каталоги (так пишет живой планировщик): ни одна маска не покрывает пакет.
    const core = addUnit(s.task, 'core-lib-minor', ['packages/core-lib/index.mjs'], [], split);
    const api = addUnit(s.task, 'api-minor', ['packages/api/check.mjs'], [core], split);
    addUnit(s.task, 'integration', [], [core, api], split, INTEGRATION_ROLE);
    const dir = await placed(s, core);
    for (const [path, text] of Object.entries(RENAME)) writeFileSync(join(dir, path), text);
    const out = await gate(s, core, dir);
    const line = composeLines(s).at(-1);
    expect(line?.data.reasons).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /^deferred: js:typecheck:\. \(red on the whole repo; own units core-lib green by pkg:typecheck/,
        ),
      ]),
    );
    expect(out.verdict).toEqual({ ok: true });
    expect(line?.data.numbers).toMatchObject({ deferred: 1, unmet: 0 });
  }, 240_000);

  it('(f) the gate reads records through scanAsync where the store view has it: a sync scan that sees nothing changes neither the decision nor the runs (F-55)', async () => {
    const { s, core, out } = await coreLibPart(true, RENAME);
    expect(out.verdict).toEqual({ ok: true });
    const parts = await s.verifier.queue.parts();
    if (!('value' in parts)) throw new Error('verifier not ready');
    const { service, deps } = parts.value;
    const part = gatePartOf(s.task.state, core);
    if (!part) throw new Error('no part');
    // Вид хранилища, у которого чтения расходятся: синхронный `scan` не видит ни одной записи.
    // Шлюз, читающий его вместо `scanAsync`, счёл бы записи недостающими и запросил прогоны.
    let syncScans = 0;
    const asks: string[] = [];
    const got = await finalGate(
      {
        taskId: s.task.taskId,
        unitId: core,
        stepId: null,
        project: 'r1',
        copyDir: unitCopyOf(s.task, core)!.dir,
        sourceRepo: s.repo,
        baseRef: gateBaseOf(s.task, core) ?? s.head,
        part,
        rounds: 1,
      },
      {
        service: {
          requestCheck: async (req) => {
            asks.push(`${req.checkId}:${req.unit}`);
            return service.requestCheck(req);
          },
        },
        checks: {
          ...deps,
          store: (req) => {
            const base = deps.store(req);
            if (!('value' in base)) return base;
            const view = base.value;
            if (!view.scanAsync) throw new Error('store view without scanAsync');
            return {
              value: {
                ...view,
                scan: () => {
                  syncScans += 1;
                  return { value: { records: [], skipped: [] } };
                },
                scanAsync: (key) => view.scanAsync!(key),
              },
            };
          },
        },
        pollMs: 50,
        waitMs: 120_000,
      },
    );
    if (!('value' in got)) throw new Error(`final gate: ${JSON.stringify(got)}`);
    expect({ kind: got.value.decision.kind, asks, syncScans }).toEqual({
      kind: 'ready',
      asks: [],
      syncScans: 0,
    });
  }, 240_000);

  it('(c) a chain-only split (no integration unit) keeps the whole-repo red as before', async () => {
    const { s, out } = await coreLibPart(false, RENAME);
    expect(out.verdict).not.toEqual({ ok: true });
    const line = composeLines(s).at(-1);
    expect(line?.data.reasons).toEqual([
      expect.stringMatching(/^red-unchanged: js:typecheck:\. \(defect: [^;]*\)$/),
    ]);
  }, 240_000);
});

// ── база шлюза интеграции (C) ─────────────────────────────────────────────────────────────

describe('integration gate base = the task pin, not the merge of the part heads (s13 C)', () => {
  it('a merge that breaks a named test is refused at the integration (on the merge base it passed as stale)', async () => {
    expect(VITEST).toBeDefined();
    const s = await stand(VITEST_REPO);
    const split = newId();
    const a = addUnit(s.task, 'math', ['src/**'], [], split);
    const b = addUnit(s.task, 'docs', ['docs/**'], [], split);
    commitIn(await placed(s, a), 'src/add.mjs', 'export const add = (a, b) => a - b;\n');
    commitIn(await placed(s, b), 'docs/notes.md', '# notes\n');
    const integ = addUnit(s.task, 'integration', [], [a, b], split, INTEGRATION_ROLE);
    const dir = await placed(s, integ);
    // Копия интеграции стоит на слиянии голов; база шлюза — закреплённая база задачи.
    expect(pinnedBaseOf(s.task, integ)).toBe(git(dir, 'rev-parse', 'HEAD'));
    expect(gateBaseOf(s.task, integ)).toBe(s.head);
    expect(gateBaseOf(s.task, a)).toBe(pinnedBaseOf(s.task, a));
    const out = await gate(s, integ, dir);
    const line = composeLines(s).at(-1);
    expect(line?.data.reasons).toEqual([
      expect.stringMatching(/^red-unchanged: tests:\. \(defect: /),
    ]);
    expect(out.verdict).not.toEqual({ ok: true });
  }, 240_000);
});

/** Запуск XL-деления приводит к шлюзу части: параллель в одном репозитории — единицами задачи. */
describe('XL split launch feeds the part gate (s13 ts-l-01)', () => {
  it('(g) an XL lead split with parallel parts launched through afterAccept gates its core-lib part with the sibling red deferred (s13 ts-l-01)', async () => {
    const s = await stand(WORKSPACE, { lead: { profile: 'balanced' }, launchPolicy: 'auto' });
    s.task.append({
      kind: 'decision',
      actor: 'core',
      data: {
        decisionId: newId(),
        class: 'classify',
        inputs: [],
        facts: [],
        numbers: {},
        reasons: [],
        output: { class: 'XL' },
      },
    });
    // Детей нет: запуск, который вызвал бы их создание, упал бы на этой подмене.
    const env = testEnv(join(s.root, 'scenarios'));
    env.childTasks = async () => {
      throw new Error('an XL split with a parallel pair must not create child tasks');
    };
    const part = (name: string, ownedPaths: string[], deps: string[] = []): ProposedUnit => ({
      name,
      repoKey: 'r1',
      ownedPaths,
      deps,
      contract: false,
      estimate: { minutes: null, tokens: null },
    });
    const outcome = proposeSplit(
      s.task,
      [
        part('core-lib-minor', ['packages/core-lib/**']),
        part('report-minor', ['packages/report/**']),
        part('api-minor', ['packages/api/**'], ['core-lib-minor']),
      ],
      { by: 'plan', stepId: null },
      { deliverable: deliverableOf('lead', null) },
      env,
    );
    expect(outcome.decision.verdict).toBe('accepted');
    const after = await afterAccept(s.task, outcome, env);
    expect(after.kind).toBe('launched');
    const unitOf = (name: string): string =>
      Object.entries(s.task.state.units).find(([, u]) => u.name === name)![0];
    expect(Object.values(s.task.state.units).some((u) => u.role === INTEGRATION_ROLE)).toBe(true);
    const core = unitOf('core-lib-minor');
    const dir = await placed(s, core);
    for (const [path, text] of Object.entries(RENAME)) writeFileSync(join(dir, path), text);
    const out = await gate(s, core, dir);
    const line = composeLines(s).at(-1);
    expect(line?.data.reasons).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /^deferred: js:typecheck:\. \(red on the whole repo; own units core-lib green by pkg:typecheck/,
        ),
      ]),
    );
    expect(out.verdict).toEqual({ ok: true });
  }, 240_000);
});
