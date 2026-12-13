/**
 * Парная ветвь эталона (F1 плана выбора моделей): какие плечи идут, что ложится в настройку ядра
 * плеча «потолок», что считается доказательством «правка дошла до суда маршрута», и заморозка пары.
 *
 *   node tools/qa/proof/pair.test.mjs
 *
 * Правка проекта сверяется с НАСТОЯЩИМ разрешением настройки ведущего (`resolveLeadSettings`
 * контрактов) и ключом НАСТОЯЩЕЙ оценки ядра (`repoKeyOf` + `workTreeOf` на временном git), а не с
 * копией: ошибка ключа или слоя (умолчания машины вместо проекта) краснеет здесь.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Ключ репозитория и разрешение настройки — TS ядра и контрактов: нужен strip-types.
if (!process.execArgv.includes('--experimental-strip-types')) {
  const self = fileURLToPath(import.meta.url);
  const r = spawnSync(
    process.execPath,
    ['--experimental-strip-types', '--no-warnings', '--test', self, ...process.argv.slice(2)],
    // Под внешним `node --test` вложенный раннер с NODE_TEST_CONTEXT молча пропускает файлы — зелёный без единого теста.
    { stdio: 'inherit', env: { ...process.env, NODE_TEST_CONTEXT: undefined } },
  );
  process.exit(r.status ?? 1);
}

const { after, describe, it } = await import('node:test');
const assert = (await import('node:assert/strict')).default;
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
const { tmpdir } = await import('node:os');
const { join, sep } = await import('node:path');
const pair = await import('./pair.mjs');
const { freeze: freezeRuns, verify } = await import('./manifest.mjs');
const { mergeOverlay } = await import('./stand.mjs');
const { taskRouteOf } = await import('./roads.mjs');
const dry = await import('./pair-dry-script.mjs');
const REPO = fileURLToPath(new URL('../../..', import.meta.url));
const { resolveLeadSettings } = await import(
  pathToFileURL(join(REPO, 'packages/contracts/src/core/lead-resolve.ts')).href
);
const { leadSectionSchema } = await import(
  pathToFileURL(join(REPO, 'packages/contracts/src/core/lead.ts')).href
);

const roots = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
function temp() {
  const d = mkdtempSync(join(tmpdir(), 'proof-pair-'));
  roots.push(d);
  return d;
}
function write(path, text) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
}

/** Строка `tier` журнала так, как её пишет ядро (`tierDecisionBody`). */
const tierLine = (unitId, output) => ({
  kind: 'decision',
  actor: 'core',
  unitId,
  stepId: `s-${unitId}`,
  data: { decisionId: 'd', class: 'tier', reasons: [], output },
});
const created = (repoKey) => ({ kind: 'task.created', data: { repos: [{ repoKey }] } });

describe('proof pair: which arms one call runs', () => {
  it('a paired task on a baseline arm runs both arms, default first, then <arm>-mech-ceiling', () => {
    for (const task of pair.PAIRED_TASKS)
      assert.deepEqual(pair.armsOf({ task, arm: 'baseline' }), [
        { arm: 'baseline', ceiling: false, paired: true },
        { arm: 'baseline-mech-ceiling', ceiling: true, paired: true },
      ]);
    assert.equal(pair.armsOf({ task: 'ts-l-01', arm: 'baseline-r2' }).length, 2);
  });

  it('isBaselineArm: baseline and baseline-rN only — a ceiling arm or a look-alike is not a baseline arm', () => {
    for (const a of ['baseline', 'baseline-r2', 'baseline-r10'])
      assert.equal(pair.isBaselineArm(a), true, a);
    for (const a of [
      'baseline-mech-ceiling',
      'baseline-r2-mech-ceiling',
      'baselineX',
      'baseline-r',
      'dry',
      'xbaseline',
    ])
      assert.equal(pair.isBaselineArm(a), false, a);
    // Ceiling arm on auto: one run, never a «ceiling of the ceiling» pair.
    assert.deepEqual(pair.armsOf({ task: 'ts-l-01', arm: 'baseline-mech-ceiling' }), [
      { arm: 'baseline-mech-ceiling', ceiling: false, paired: false },
    ]);
  });

  it('other tasks, other arms (auto), --pair off, or an exclusive leg run one arm as before, not judged as a pair arm', () => {
    assert.deepEqual(pair.armsOf({ task: 'ts-s-01', arm: 'baseline' }), [
      { arm: 'baseline', ceiling: false, paired: false },
    ]);
    assert.deepEqual(pair.armsOf({ task: 'ts-l-01', arm: 'dry' }), [
      { arm: 'dry', ceiling: false, paired: false },
    ]);
    assert.equal(pair.armsOf({ task: 'ts-l-01', arm: 'dry', pair: 'on' }).length, 2);
    assert.deepEqual(pair.armsOf({ task: 'ts-l-01', arm: 'baseline', pair: 'off' }), [
      { arm: 'baseline', ceiling: false, paired: false },
    ]);
    assert.equal(pair.armsOf({ task: 'ts-l-01', arm: 'baseline', exclusive: true }).length, 1);
    assert.match(pair.armsOf({ task: 'ts-l-01', arm: 'baseline', pair: 'x' }).refused, /auto/);
  });

  it('--pair default runs only the default arm AS a pair arm, and only for a paired task', () => {
    assert.deepEqual(pair.armsOf({ task: 'ts-l-02', arm: 'a2', pair: 'default' }), [
      { arm: 'a2', ceiling: false, paired: true },
    ]);
    assert.match(pair.armsOf({ task: 'ts-s-01', arm: 'a2', pair: 'default' }).refused, /с парой/);
  });

  it('--mech-ceiling runs only the ceiling arm, and only for a paired task', () => {
    assert.deepEqual(pair.armsOf({ task: 'ts-m-01', arm: 'baseline', mechCeiling: true }), [
      { arm: 'baseline-mech-ceiling', ceiling: true, paired: true },
    ]);
    assert.match(
      pair.armsOf({ task: 'ts-s-01', arm: 'baseline', mechCeiling: true }).refused,
      /ts-l-01, ts-l-02, ts-m-01/,
    );
    assert.ok(
      pair.armsOf({ task: 'ts-l-01', arm: 'b', mechCeiling: true, exclusive: true }).refused,
    );
  });
});

describe('proof pair: the ceiling patch reaches the role row the router reads', () => {
  it('the overlay is a lead PROJECT patch under the core repo key; resolved, mechanical = project ceiling', async () => {
    const repo = temp();
    const g = (...a) => spawnSync('git', a, { cwd: repo, encoding: 'utf8' });
    g('init', '-q');
    const key = await pair.coreRepoKey(repo, REPO);
    const { repoKeyOf } = await import(
      pathToFileURL(join(REPO, 'apps/core/src/conductor/estimate/estimate.ts')).href
    );
    const { workTreeOf } = await import(
      pathToFileURL(join(REPO, 'apps/core/src/platform/git/common-dir.ts')).href
    );
    const tree = await workTreeOf(repo);
    assert.equal(key, repoKeyOf(tree.value.top, tree.value.common));

    // Настройка ядра стенда после наложения — так, как её пишет `proofStand` (mergeOverlay).
    const config = mergeOverlay(
      { board: {}, proof: { captureTierInputs: true } },
      pair.leadProjectOverlay(key),
    );
    assert.equal(leadSectionSchema.safeParse(config.lead).success, true);
    // Задача прибивает профиль запуска к проекту (routing-facts `roleRowOf`) — так же здесь.
    const pinned = {
      ...config.lead,
      projects: {
        ...config.lead.projects,
        [key]: { ...config.lead.projects[key], profile: 'balanced' },
      },
    };
    const eff = resolveLeadSettings({ section: pinned, repoKey: key, machine: {} });
    assert.deepEqual(eff.settings.roles.mechanical, { tier: 'ceiling' });
    assert.equal(eff.roleSources.mechanical, 'project');
    // Плечо по умолчанию — механика ступенью ниже из профиля.
    const base = resolveLeadSettings({
      section: { projects: { [key]: { profile: 'balanced' } } },
      repoKey: key,
      machine: {},
    });
    assert.equal(base.settings.roles.mechanical.tier, 'lower-if-mechanical');
  });

  it('runOverlay: the ceiling arm carries the project patch over the arm overlay; the default arm carries none', () => {
    const arm = { lead: { defaults: { parallelism: 2 } }, routes: { x: 1 } };
    const ceiling = pair.runOverlay({
      armOverlay: arm,
      ceiling: true,
      repoKey: 'repo-1',
      merge: mergeOverlay,
    });
    assert.deepEqual(ceiling.lead.projects['repo-1'], {
      roles: { mechanical: { tier: 'ceiling' } },
    });
    assert.equal(ceiling.lead.defaults.parallelism, 2);
    assert.equal(ceiling.routes.x, 1);
    const eff = resolveLeadSettings({
      section: {
        ...ceiling.lead,
        projects: { 'repo-1': { ...ceiling.lead.projects['repo-1'], profile: 'balanced' } },
      },
      repoKey: 'repo-1',
      machine: {},
    });
    assert.equal(eff.settings.roles.mechanical.tier, 'ceiling');
    const plain = pair.runOverlay({
      armOverlay: arm,
      ceiling: false,
      repoKey: 'repo-1',
      merge: mergeOverlay,
    });
    assert.equal(plain.lead.projects, undefined);
    assert.equal(pair.runOverlay({ ceiling: false, repoKey: null, merge: mergeOverlay }), null);
    assert.throws(
      () => pair.runOverlay({ ceiling: true, repoKey: null, merge: mergeOverlay }),
      /ключ/,
    );
  });

  it('the same patch in machine defaults would NOT reach a task with a pinned profile — why the project layer', () => {
    const eff = resolveLeadSettings({
      section: { defaults: pair.MECH_CEILING_PATCH, projects: { k: { profile: 'balanced' } } },
      repoKey: 'k',
      machine: {},
    });
    assert.equal(eff.settings.roles.mechanical.tier, 'lower-if-mechanical');
  });
});

describe('proof pair: evidence from the journal tier rows', () => {
  const lowered = tierLine('u1', {
    role: 'mechanical',
    asked: 'lower-if-mechanical',
    applied: 'lowered',
    roleSource: 'profile',
    model: 'sonnet',
  });
  const ceilingRow = tierLine('u1', {
    role: 'mechanical',
    asked: 'ceiling',
    applied: 'ceiling',
    roleSource: 'project',
    model: null,
  });
  const implement = tierLine('u2', { role: 'implement', asked: 'ceiling', applied: 'ceiling' });

  it('ceiling arm: key of the task, every mechanical row project/ceiling, none lowered → reached', () => {
    const ev = pair.pairEvidence({
      lines: [created('repo-1'), ceilingRow, implement],
      ceiling: true,
      repoKey: 'repo-1',
    });
    assert.equal(ev.reached, true, ev.problems.join('; '));
    assert.deepEqual(
      ev.rows.map((r) => [r.unitId, r.asked, r.applied, r.roleSource]),
      [['u1', 'ceiling', 'ceiling', 'project']],
    );
  });

  it('ceiling arm with the default rows (patch dropped), a foreign key, or no mechanical row → not reached', () => {
    const dropped = pair.pairEvidence({
      lines: [created('repo-1'), lowered],
      ceiling: true,
      repoKey: 'repo-1',
    });
    assert.equal(dropped.reached, false);
    assert.ok(
      dropped.problems.some((p) => /понижен под правкой/.test(p)),
      dropped.problems.join('; '),
    );
    const foreign = pair.pairEvidence({
      lines: [created('repo-2'), ceilingRow],
      ceiling: true,
      repoKey: 'repo-1',
    });
    assert.ok(foreign.problems.some((p) => /не ключ задачи/.test(p)));
    assert.equal(
      pair.pairEvidence({ lines: [created('k'), implement], ceiling: true, repoKey: 'k' }).reached,
      false,
    );
  });

  it('default arm: lowered profile row is its own evidence; a project row there is not', () => {
    assert.equal(pair.pairEvidence({ lines: [lowered], ceiling: false }).reached, true);
    assert.equal(pair.pairEvidence({ lines: [ceilingRow], ceiling: false }).reached, false);
  });

  it('default arm goes red: a mechanical row kept at ceiling or pinned, or no mechanical row at all', () => {
    const kept = tierLine('u3', {
      role: 'mechanical',
      asked: 'lower-if-mechanical',
      applied: 'ceiling',
      roleSource: 'profile',
    });
    const pinned = tierLine('u4', {
      role: 'mechanical',
      asked: 'lower-if-mechanical',
      applied: 'pinned',
      roleSource: 'human',
    });
    const one = pair.pairEvidence({ lines: [lowered, kept], ceiling: false });
    assert.equal(one.reached, false);
    assert.deepEqual(one.problems, ['u3: lower-if-mechanical→ceiling (profile), а не понижен']);
    assert.equal(pair.pairEvidence({ lines: [pinned], ceiling: false }).reached, false);
    const none = pair.pairEvidence({ lines: [implement], ceiling: false });
    assert.deepEqual(none.problems, ['в журнале нет ни одной строки tier механического куска']);
  });
});

describe('proof pair: proof-run wiring through its seams (flags, child argv, exit code, journals, pass)', () => {
  it('parseRunFlags: known flags parse; an unknown, repeated, valueless or conflicting flag is refused, not ignored', () => {
    const ok = pair.parseRunFlags([
      '--task',
      'ts-l-01',
      '--dry-cli-route',
      '--dry-mech-plan',
      '--arm',
      'a2',
    ]);
    assert.deepEqual(ok.opts, {
      dry: true,
      preset: 'lead',
      keep: false,
      task: 'ts-l-01',
      dryCliRoute: true,
      dryMechPlan: true,
      arm: 'a2',
    });
    assert.equal(pair.parseRunFlags(['--real', '--task', 't']).opts.dry, false);
    const refused = (argv) => pair.parseRunFlags(argv).refused;
    assert.match(refused(['--task', 't', '--dry-mech-pln']), /неизвестный аргумент --dry-mech-pln/);
    assert.match(refused(['--task', 't', 'extra']), /неизвестный аргумент extra/);
    assert.match(refused(['--task']), /--task: нет значения/);
    assert.match(refused(['--arm', '--dry']), /--arm: нет значения/);
    assert.match(refused(['--task', 'a', '--task', 'b']), /--task назван дважды/);
    assert.match(refused(['--dry', '--real']), /--dry и --real/);
    assert.match(refused(['--real', '--dry-mech-plan']), /--dry-mech-plan — только у сухого/);
    assert.match(refused(['--real', '--dry-cli-route']), /--dry-cli-route — только у сухого/);
    for (const leg of [['--local-own'], ['--intervene', 'chain-a'], ['--sabotage', 'drop-ref']])
      assert.match(refused(['--pair', 'on', ...leg]), /--pair не идёт с/);
  });

  it('pairChildArgv: both children keep their own args, drop --pair/--arm with values; default child is judged as a pair arm', () => {
    const argv = ['--task', 'ts-l-01', '--pair', 'on', '--arm', 'a2', '--dry-mech-plan'];
    assert.deepEqual(pair.pairChildArgv(argv, 'a2'), [
      {
        arm: 'a2',
        argv: ['--task', 'ts-l-01', '--dry-mech-plan', '--arm', 'a2', '--pair', 'default'],
      },
      {
        arm: 'a2-mech-ceiling',
        argv: ['--task', 'ts-l-01', '--dry-mech-plan', '--arm', 'a2', '--mech-ceiling'],
      },
    ]);
    // Each child argv parses and runs exactly its arm, judged as a pair arm.
    for (const [i, child] of pair.pairChildArgv(argv, 'a2').entries()) {
      const { opts } = pair.parseRunFlags(child.argv);
      const arms = pair.armsOf({
        task: opts.task,
        arm: opts.arm,
        mechCeiling: opts.mechCeiling === true,
        pair: opts.pair ?? 'auto',
      });
      assert.deepEqual(arms, [{ arm: child.arm, ceiling: i === 1, paired: true }]);
    }
  });

  it('pairExitCode: red beats unchecked beats green; a child killed without a code is red', () => {
    assert.equal(pair.pairExitCode([0, 0]), 0);
    assert.equal(pair.pairExitCode([0, 2]), 2);
    assert.equal(pair.pairExitCode([2, 1]), 1);
    assert.equal(pair.pairExitCode([0, 3]), 1);
  });

  it('pairPassed: a pair arm passes only with reached evidence; a run that is not a pair arm is not judged', () => {
    assert.equal(pair.pairPassed({ paired: true, pair: { reached: true } }), true);
    assert.equal(pair.pairPassed({ paired: true, pair: { reached: false } }), false);
    assert.equal(pair.pairPassed({ paired: true, pair: null }), false);
    assert.equal(pair.pairPassed({ paired: false, pair: { reached: false } }), true);
  });

  it('pairPassed: a real run whose plan has no mechanical piece is not applicable (not red); mechanical rows not lowered stay red; a dry run without rows stays red', () => {
    const none = { reached: false, rows: [], problems: ['нет строк'] };
    const kept = { reached: false, rows: [{ unitId: 'u1', applied: 'ceiling' }] };
    assert.equal(pair.pairPassed({ paired: true, pair: none, real: true }), true);
    assert.equal(pair.pairApplicable({ pair: none, real: true }), false);
    assert.equal(pair.pairPassed({ paired: true, pair: kept, real: true }), false);
    assert.equal(pair.pairPassed({ paired: true, pair: none, real: false }), false);
    assert.equal(pair.pairPassed({ paired: true, pair: null, real: true }), false);
    assert.equal(pair.PAIR_NOT_APPLICABLE, 'not applicable: no mechanical pieces in the real plan');
  });

  it('DRY_SCRIPT_MECH_PLAN names the pair dry model the stand loads; DRY_SCRIPT_DEFAULT the core one', async () => {
    const stand = await import('./stand.mjs');
    const mech = await import(pathToFileURL(stand.DRY_SCRIPT_MECH_PLAN.module).href);
    assert.equal(mech[stand.DRY_SCRIPT_MECH_PLAN.export], dry.pairDryScript);
    const core = await import(pathToFileURL(stand.DRY_SCRIPT_DEFAULT.module).href);
    assert.equal(typeof core[stand.DRY_SCRIPT_DEFAULT.export], 'function');
    assert.notEqual(core[stand.DRY_SCRIPT_DEFAULT.export], dry.pairDryScript);
  });

  it('pairJournalLines: task journal plus every child journal, children in name order', () => {
    const dir = temp();
    const line = (n) => `${JSON.stringify({ n })}\n`;
    write(join(dir, 'task', 'journal.jsonl'), line(1));
    write(join(dir, 'children', 'b', 'journal.jsonl'), line(3) + line(4));
    write(join(dir, 'children', 'a', 'journal.jsonl'), line(2));
    mkdirSync(join(dir, 'children', 'c'), { recursive: true });
    assert.deepEqual(
      pair.pairJournalLines(dir).map((l) => l.n),
      [1, 2, 3, 4],
    );
    assert.deepEqual(pair.pairJournalLines(temp()), []);
  });
});

describe('proof pair: repo-task flags', () => {
  const refused = (argv) => pair.parseRunFlags(argv).refused;

  it('--repo-task <dir> [--dry-dir-plan] [--real] parses as one run without --task; the dry plan flag is a bool', () => {
    const ok = pair.parseRunFlags(['--repo-task', 'rr/s-01', '--dry-dir-plan', '--arm', 'a1']);
    assert.deepEqual(ok.opts, {
      dry: true,
      preset: 'lead',
      keep: false,
      'repo-task': 'rr/s-01',
      dryDirPlan: true,
      arm: 'a1',
    });
    const real = pair.parseRunFlags(['--real', '--repo-task', 'rr/s-01', '--minutes', '90']);
    assert.equal(real.refused, undefined);
    assert.equal(real.opts.dry, false);
    assert.equal(real.opts.dryDirPlan, undefined);
    assert.match(refused(['--repo-task']), /--repo-task: нет значения/);
  });

  it('--repo-task with --task is refused: the task is either the library one or the directory one', () => {
    assert.match(
      refused(['--repo-task', 'd', '--task', 'ts-s-01']),
      /--repo-task и --task вместе не идут/,
    );
    assert.match(
      refused(['--task', 'ts-s-01', '--repo-task', 'd']),
      /--repo-task и --task вместе не идут/,
    );
  });

  it('--repo-task with a library-only leg (pair, own model, interventions, sabotage, ceiling, dry plans, preset) is refused by name', () => {
    for (const leg of [
      ['--pair', 'off'],
      ['--local-own'],
      ['--intervene', 'chain-a'],
      ['--sabotage', 'drop-ref'],
      ['--mech-ceiling'],
      ['--dry-mech-plan'],
      ['--dry-cli-route'],
      ['--preset', 'solo'],
    ])
      assert.match(
        refused(['--repo-task', 'd', ...leg]),
        new RegExp(`--repo-task не идёт с ${leg[0]}`),
        leg.join(' '),
      );
  });

  it('--dry-dir-plan without --repo-task, or with --real, is refused', () => {
    assert.match(
      refused(['--task', 'ts-s-01', '--dry-dir-plan']),
      /--dry-dir-plan — только у --repo-task/,
    );
    assert.match(refused(['--dry-dir-plan']), /--dry-dir-plan — только у --repo-task/);
    assert.match(
      refused(['--real', '--repo-task', 'd', '--dry-dir-plan']),
      /--dry-dir-plan — только у сухого прогона/,
    );
  });
});

describe('proof pair: the dry road can show lowering at all', () => {
  it("taskRouteOf: the dry road pins stub-model by default (a human pin — never lowered); dryRoute:'cli' sets neither route nor model", () => {
    const stub = taskRouteOf({ dry: true });
    assert.equal(stub.model, 'stub-model');
    assert.equal(stub.allowedRoutes[0].route.kind, 'stub');
    assert.equal(taskRouteOf({ dry: true, dryRoute: 'cli' }), null);
    assert.equal(taskRouteOf({ dry: false }), null);
    const local = taskRouteOf({ dry: true, dryRoute: 'cli', local: { modelId: 'm' } });
    assert.equal(local.model, 'm', 'the own-model arm keeps its route under the cli dry road');
  });

  it('runMinutesOf: the cli dry road waits an hour (a real CLI per step), the stub dry road 15 min, real = budget ×2, own model ×3', () => {
    assert.equal(pair.runMinutesOf({ dry: true, budgetMinutes: 300 }), 15);
    assert.equal(pair.runMinutesOf({ dry: true, dryCliRoute: true, budgetMinutes: 300 }), 60);
    assert.equal(pair.runMinutesOf({ dry: false, dryCliRoute: true, budgetMinutes: 300 }), 600);
    assert.equal(pair.runMinutesOf({ dry: false, local: true, budgetMinutes: 300 }), 900);
  });

  it('checkOf reads the registry from the decoded brief: a quoted {units} row is not a fixed check', () => {
    const body = (content) => JSON.stringify({ messages: [{ content }] });
    assert.equal(
      dry.checkOf(
        body(
          'Checks of repo-1:\n- pkg:test = pnpm --filter "{units}" run test\n- js:lint = pnpm run lint\n',
        ),
      ),
      'js:lint',
    );
    assert.equal(
      dry.checkOf(body('Checks of repo-1:\n- pkg:test = pnpm --filter "{units}" test\n')),
      null,
    );
    assert.equal(dry.checkOf(body('no registry\n- js:lint = pnpm run lint')), null);
  });

  // Файлы настоящего эталона каждой задачи с парой из библиотеки, тексты — как в ref.json сухого прогона.
  for (const taskId of pair.PAIRED_TASKS)
    it(`the dry plan cut (${taskId}): ≥3 parallel mechanical pieces, disjoint files, the reference whole in ONE piece, helpers in a TS package of the reference, each piece writes only its own files`, async () => {
      const body = (content) => JSON.stringify({ messages: [{ content }] });
      const brief = body(
        'R1 id 01a1defb-610b-7000-a442-daf948839d74\nChecks of repo-1 — a piece\'s "check" is one of these ids, never a command:\n- pkg:test = pnpm --filter={units} run test\n- js:lint = pnpm run lint\n',
      );
      assert.equal(dry.checkOf(brief), 'js:lint');
      const lib = await import(
        pathToFileURL(join(REPO, 'apps/core/src/stub-tasks/__fixtures__/proof/library/library.ts'))
          .href
      );
      const refPaths = lib.patchPaths(lib.loadTask(taskId).reference);
      assert.ok(refPaths.length >= 4, `${taskId} reference: ${refPaths.length} files`);
      const files = refPaths.map((path) => ({ path, text: `// ${path}\n`, existed: true }));
      assert.equal(dry.cutRefusal(files), null);
      const cut = dry.dryCut(files);
      const units = dry.cutUnits(cut, brief);
      assert.ok(units.length >= 3, `parent plan: ${units.length} pieces`);
      // Помощник: модуль и тест в одном TS-пакете эталона; пакеты кусков — по кругу.
      const pkgOf = (p) => p.split('/').slice(0, 2).join('/');
      const tsPkgs = [...new Set(refPaths.filter((p) => /\/src\/.+\.ts$/.test(p)).map(pkgOf))];
      for (const [i, piece] of cut.entries())
        for (const s of piece.subs) {
          if (s.files.some((f) => refPaths.includes(f.path))) continue;
          const pkgs = [...new Set(s.files.map((f) => pkgOf(f.path)))];
          assert.deepEqual(
            pkgs,
            [tsPkgs[i % tsPkgs.length]],
            `${s.name}: ${s.files.map((f) => f.path)}`,
          );
          assert.ok(
            s.files.some((f) => /\/src\//.test(f.path)) &&
              s.files.some((f) => /\/test\/.+\.test\.ts$/.test(f.path)),
          );
        }
      // Свои пути куска — ровно его файлы, попарно без пересечений.
      const seen = new Map();
      for (const u of units) {
        assert.equal(u.role, 'mechanical');
        assert.equal(u.check, 'js:lint');
        assert.deepEqual(u.acRefs, ['01a1defb-610b-7000-a442-daf948839d74']);
        assert.deepEqual(u.spec.files, u.ownedPaths);
        for (const p of u.ownedPaths) {
          assert.ok(!seen.has(p), `${p}: in ${seen.get(p)} and ${u.name}`);
          seen.set(p, u.name);
        }
      }
      // Переименование целиком в одном куске (и в одном его подкуске).
      const owners = refPaths.map((p) => seen.get(p));
      assert.deepEqual([...new Set(owners)], ['piece-1']);
      const renameSubs = cut
        .flatMap((p) => p.subs)
        .filter((s) => s.files.some((f) => f.path === refPaths[0]));
      assert.equal(renameSubs.length, 1);
      assert.deepEqual(
        renameSubs[0].files
          .filter((f) => refPaths.includes(f.path))
          .map((f) => f.path)
          .sort(),
        [...refPaths].sort(),
      );
      // Прочие файлы — помощники без старого имени, каждый модуль с тестом в своём пакете.
      for (const f of cut.flatMap((p) => p.subs.flatMap((s) => s.files))) {
        if (refPaths.includes(f.path)) continue;
        assert.ok(!f.text.includes('amountMinor'), f.path);
        assert.ok(f.existed === false, f.path);
      }
      // Дочерняя задача: подкуски своей части, ≥2 (роль mechanical), только в путях части.
      // Бриф плана дочерней задачи — как его шлёт ядро: часть только в заголовке раздела task
      // («<заголовок> · piece-N», conductor/split/children.ts), строки «Part …» запроса в нём нет.
      for (const piece of cut) {
        const childBrief = body(
          `<!-- agentdeck:platform -->\n## task\nПереименовать amountMinor в minor · ${piece.name}\n\n## step\nПлан (plan, step plan of lead@2, round 0)\n\n## requirements\nRequirements:\n` +
            '- R1 id 01a1defb-610b-7000-a442-daf948839d74 [open]: rename\n',
        );
        assert.ok(!childBrief.includes('Part '), 'the real child plan brief carries no Part row');
        const subs = dry.cutUnits(cut, childBrief);
        assert.ok(subs.length >= 2, `${piece.name}: ${subs.length} sub-units`);
        const partPaths = dry.pathsOfPiece(piece);
        assert.deepEqual(subs.flatMap((s) => s.ownedPaths).sort(), [...partPaths].sort());
        // Шаг работы подкуска пишет ровно свои файлы; работа без раздела владения — файлы части.
        for (const s of subs) {
          const work = body(
            `## task\\nt\nOwned paths of this unit: ${s.ownedPaths.join(', ')}.\nOther units of this split:\n- x`,
          );
          assert.deepEqual(
            dry
              .workFilesOf(cut, work)
              .map((f) => f.path)
              .sort(),
            [...s.ownedPaths].sort(),
          );
        }
        assert.deepEqual(
          dry
            .workFilesOf(cut, childBrief)
            .map((f) => f.path)
            .sort(),
          [...partPaths].sort(),
        );
      }
      // Без части и без раздела владения — весь эталон, как у ядра; единица интеграции без путей — ничего.
      assert.equal(dry.workFilesOf(cut, brief), null);
      assert.deepEqual(dry.workFilesOf(cut, body('Owned paths of this unit: .')), []);
    });

  it('a reference without a TS package is solo — cutRefusal names it, so proof-run refuses before the stand', () => {
    const files = [{ path: 'services/s/m.go', text: 'package s\n', existed: true }];
    assert.equal(dry.cutUnits(dry.dryCut(files), '{}').length, 1);
    assert.match(dry.cutRefusal(files), /нет TS-пакета/);
  });

  // Этап 18 P229: план D с `--dry-mech-plan --fusion` — судья слияния. Без вердикта суд шага отклонял
  // его план (`fusion-verdict-missing`), и `fusion.judged` в сухом прогоне не появлялся.
  it('the pair dry plan of the fusion judge hands in its cut units with a merge verdict of every proposed candidate; a plain plan carries none', async () => {
    const { fusionPart } = await import(
      pathToFileURL(join(REPO, 'apps/core/src/context/brief/fusion.ts')).href
    );
    const dir = temp();
    const files = [
      { path: 'packages/core-lib/src/money.ts', text: 'export const m = 1;\n', existed: true },
      { path: 'packages/api/src/routes.ts', text: 'export const r = 1;\n', existed: true },
    ];
    const refFile = join(dir, 'ref.json');
    writeFileSync(refFile, JSON.stringify({ taskId: 't', title: 'rename', files }));
    const script = dry.pairDryScript({ refFile });
    const stepLine = '## step\nПлан (plan, step plan of lead@2, round 0)';
    const part = fusionPart({
      candidates: ['C1', 'C2', 'C3'].map((label) => ({
        label,
        adapter: 'claude',
        routeId: 'local:own',
        model: 'qwen3.8:27b',
        units: [{ name: 'dry-root', ownedPaths: ['README.md'] }],
      })),
      failed: [],
    });
    const answer = (content) =>
      script({
        info: { tools: [{ name: 'Bash' }, { name: 'mcp__agentdeck__step_done' }] },
        request: {
          body: { system: 'agentdeck-step: s-1', messages: [{ role: 'user', content }] },
        },
        dialect: 'anthropic-messages',
      });
    const judged = await answer(`${stepLine}\n\n## fusion\n${part.text}`);
    assert.equal(judged.tool.name, 'mcp__agentdeck__step_done');
    const cut = dry.cutUnits(dry.dryCut(files), '{}');
    assert.deepEqual(
      judged.tool.args.units.map((u) => u.name),
      cut.map((u) => u.name),
    );
    assert.deepEqual(judged.tool.args.fusion, {
      verdict: 'merge',
      from: ['C1', 'C2', 'C3'],
      reasons: ['dry judge: its own units, the candidates compared'],
    });
    const plain = await answer(stepLine);
    assert.equal(plain.tool.args.fusion, undefined);
    assert.equal(plain.tool.args.units.length, cut.length);
  });
});

describe('proof pair: the frozen manifest lists both arms per paired task', () => {
  const prov = { coreSha: 'c', treeSha: 'tree-1', dirty: false, claudeVersion: '2', userLayer: {} };
  /** Настоящий прогон на умолчаниях задачи (дорога launch, бюджет 30 → 60 мин), как пишет proof-run. */
  const realRun = {
    mode: 'real',
    preset: 'lead',
    road: 'launch',
    flags: pair.runFlagsOf(
      { dry: false, preset: 'lead' },
      { road: 'launch', minutes: 60, waitMinutes: 20 },
    ),
  };
  /** План механики настоящего прогона без механики: proof-run пишет `pair.rows: []`. */
  const emptyPair = { variant: 'default', reached: false, rows: [], problems: ['нет строк'] };
  const LOWERED = tierLine('m1', {
    role: 'mechanical',
    asked: 'lower-if-mechanical',
    applied: 'lowered',
    roleSource: 'profile',
  });
  /** `mech` — строки механики в журнале задачи (без них у настоящего прогона пара не применима). */
  function fakeRun(dir, task, run = {}, mech = []) {
    write(
      join(dir, 'run.json'),
      JSON.stringify({
        libraryTask: task,
        baseSha: 'b',
        provenance: prov,
        verdict: { passed: true },
        ...realRun,
        ...run,
      }),
    );
    write(
      join(dir, 'task', 'journal.jsonl'),
      [{ seq: 1, task }, ...mech].map((l) => `${JSON.stringify(l)}\n`).join(''),
    );
    return dir;
  }
  const LIBRARY = ['ts-l-01', 'ts-m-01', 'ts-s-01', 'ts-s-02'];
  function fixtures() {
    const root = temp();
    for (const id of LIBRARY)
      write(
        join(root, 'library', id, 'task.json'),
        JSON.stringify({ entry: 'launch', budget: { minutes: 30 } }),
      );
    write(join(root, 'repos', 'manifest.json'), '{}');
    return { root, libraryDir: join(root, 'library'), generatorDir: join(root, 'repos') };
  }
  /** Заморозка с пропуском всех задач библиотеки без прогона (набор задач судит manifest.test). */
  function freeze(opts) {
    const have = new Set(
      (opts.runDirs ?? []).map(
        (d) => JSON.parse(readFileSync(join(d, 'run.json'), 'utf8')).libraryTask,
      ),
    );
    const allowMissing = pair.isBaselineArm(opts.arm) ? LIBRARY.filter((id) => !have.has(id)) : [];
    // Каталог заморозки называется по плечу (R3-2): `<out>/<arm>`.
    const named = opts.outDir.endsWith(`${sep}${opts.arm}`);
    return freezeRuns({
      allowMissing,
      ...opts,
      outDir: named ? opts.outDir : join(opts.outDir, opts.arm),
    });
  }
  /**
   * Сверка с пропуском, названным снаружи, как его считает `freeze` выше: задачи библиотеки без
   * прогона в манифесте (у эталона неполный набор цел только с теми же именами — R4-3).
   */
  function verifyAt(opts) {
    const m = JSON.parse(readFileSync(join(opts.outDir, 'MANIFEST.json'), 'utf8'));
    const have = new Set((m.runs ?? []).map((r) => r.libraryId));
    const allowMissing = pair.isBaselineArm(m.arm) ? LIBRARY.filter((id) => !have.has(id)) : null;
    return verify({ allowMissing, ...opts });
  }
  const reachedPair = { variant: 'mech-ceiling', reached: true, problems: [] };
  const defaultPair = { variant: 'default', reached: true, problems: [] };
  const tierInput = (dir, n) =>
    write(
      join(dir, 'tier-inputs.jsonl'),
      `${JSON.stringify({ v: 1, seq: n, input: { cwd: 'C:\\Users\\me\\Temp\\proof-x\\repo' } })}\n`,
    );

  it('both arms in pairs, the ceiling arm under mech-ceiling/, runs = baseline arm only; verify clean', () => {
    const f = fixtures();
    const a1 = fakeRun(
      join(f.root, 'b', 'ts-l-01-a'),
      'ts-l-01',
      { arm: 'baseline', pair: defaultPair },
      [LOWERED],
    );
    const s1 = fakeRun(join(f.root, 'b', 'ts-s-01-a'), 'ts-s-01', { arm: 'baseline' });
    const a2 = fakeRun(join(f.root, 'c', 'ts-l-01-a'), 'ts-l-01', {
      arm: 'baseline-mech-ceiling',
      pair: reachedPair,
    });
    tierInput(a1, 1);
    tierInput(a2, 2);
    const out = join(f.root, 'frozen', 'baseline');
    const m = freeze({
      ...f,
      outDir: out,
      arm: 'baseline',
      runDirs: [a1, s1],
      pairedRunDirs: [a2],
      requirePairs: true,
    });
    assert.deepEqual(
      m.runs.map((r) => [r.libraryId, r.arm, r.runDir]),
      [
        ['ts-l-01', 'baseline', 'ts-l-01'],
        ['ts-s-01', 'baseline', 'ts-s-01'],
      ],
    );
    assert.deepEqual(m.pairs, [
      {
        libraryId: 'ts-l-01',
        patch: { roles: { mechanical: { tier: 'ceiling' } } },
        arms: [
          { arm: 'baseline', variant: 'default', runDir: 'ts-l-01' },
          { arm: 'baseline-mech-ceiling', variant: 'mech-ceiling', runDir: 'mech-ceiling/ts-l-01' },
        ],
      },
    ]);
    // Лента входов суда: строка плеча эталона без меток, строка «потолка» — с arm и variant.
    const tape = readFileSync(join(out, 'tier-inputs.scrubbed.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    assert.deepEqual(tape, [
      { libraryId: 'ts-l-01', v: 1, seq: 1, input: { cwd: '<abs>/repo' } },
      {
        libraryId: 'ts-l-01',
        arm: 'baseline-mech-ceiling',
        variant: 'mech-ceiling',
        v: 1,
        seq: 2,
        input: { cwd: '<abs>/repo' },
      },
    ]);
    assert.deepEqual(verifyAt({ outDir: out, ...f }), []);
    write(join(out, 'mech-ceiling', 'ts-l-01', 'task', 'journal.jsonl'), 'x\n');
    assert.deepEqual(verifyAt({ outDir: out, ...f }), [
      'mech-ceiling/ts-l-01/task/journal.jsonl: sha256 не сходится',
    ]);
  });

  it('refuses a ceiling run or a foreign-arm run as a main run, a ceiling freeze arm; an entry carries the run arm', () => {
    const f = fixtures();
    // Повтор находки ревью: каталог «потолка» через --from как основные прогоны.
    const ceilingRun = fakeRun(join(f.root, 'c', 'ts-l-01-a'), 'ts-l-01', {
      arm: 'baseline-mech-ceiling',
      pair: reachedPair,
    });
    assert.throws(
      () => freeze({ ...f, outDir: join(f.root, 'm1'), arm: 'baseline', runDirs: [ceilingRun] }),
      /ts-l-01-a: прогон плеча «потолок» \(baseline-mech-ceiling\) — не основной прогон/,
    );
    // Блок пары «потолок» под чужим именем плеча — тоже «потолок».
    const disguised = fakeRun(join(f.root, 'c', 'ts-l-01-b'), 'ts-l-01', {
      arm: 'baseline',
      pair: reachedPair,
    });
    assert.throws(
      () => freeze({ ...f, outDir: join(f.root, 'm2'), arm: 'baseline', runDirs: [disguised] }),
      /ts-l-01-b: прогон плеча «потолок» \(baseline\)/,
    );
    assert.throws(
      () =>
        freeze({
          ...f,
          outDir: join(f.root, 'm3'),
          arm: 'baseline-mech-ceiling',
          runDirs: [ceilingRun],
        }),
      /плечо baseline-mech-ceiling — плечо «потолок»: оно морозится парой \(--paired-from\) при плече baseline/,
    );
    // Сухой прогон в заморозке эталона.
    const dryRun = fakeRun(join(f.root, 'd', 'ts-s-01-a'), 'ts-s-01', {
      arm: 'dry',
      mode: 'dry',
      flags: pair.runFlagsOf({ dry: true }),
    });
    assert.throws(
      () => freeze({ ...f, outDir: join(f.root, 'm4'), arm: 'baseline', runDirs: [dryRun] }),
      /ts-s-01-a: прогон плеча dry, а морозится плечо baseline/,
    );
    const noArm = fakeRun(join(f.root, 'd', 'ts-s-02-a'), 'ts-s-02');
    assert.throws(
      () => freeze({ ...f, outDir: join(f.root, 'm5'), arm: 'baseline', runDirs: [noArm] }),
      /прогон плеча \?, а морозится плечо baseline/,
    );
    const m = freeze({ ...f, outDir: join(f.root, 'm6'), arm: 'dry', runDirs: [dryRun] });
    assert.deepEqual(
      m.runs.map((r) => r.arm),
      ['dry'],
    );
  });

  it('refuses a default run of a pair whose pair block did not show lowering (or has none)', () => {
    const f = fixtures();
    const ceiling = fakeRun(join(f.root, 'c', 'ts-l-01-a'), 'ts-l-01', {
      arm: 'baseline-mech-ceiling',
      pair: reachedPair,
    });
    const KEPT = tierLine('u1', {
      role: 'mechanical',
      asked: 'lower-if-mechanical',
      applied: 'ceiling',
      roleSource: 'profile',
    });
    const flat = fakeRun(
      join(f.root, 'b', 'ts-l-01-a'),
      'ts-l-01',
      {
        arm: 'baseline',
        pair: {
          variant: 'default',
          reached: false,
          problems: ['u1: lower-if-mechanical→ceiling (profile), а не понижен'],
        },
      },
      [KEPT],
    );
    assert.throws(
      () =>
        freeze({
          ...f,
          outDir: join(f.root, 'p1'),
          arm: 'baseline',
          runDirs: [flat],
          pairedRunDirs: [ceiling],
        }),
      /плечо по умолчанию задачи ts-l-01 не показало понижения механики \(u1: lower-if-mechanical→ceiling/,
    );
    // Механика есть, блока пары нет — красный и с requirePairs, и без «потолка» (--allow-unpaired
    // снимает только второе плечо, а не суд понижения плеча эталона).
    const bare = fakeRun(join(f.root, 'b2', 'ts-l-01-a'), 'ts-l-01', { arm: 'baseline' }, [KEPT]);
    for (const [out, requirePairs] of [
      ['p2', true],
      ['p3', false],
    ])
      assert.throws(
        () =>
          freeze({
            ...f,
            outDir: join(f.root, out),
            arm: 'baseline',
            runDirs: [bare],
            requirePairs,
          }),
        /плечо по умолчанию задачи ts-l-01 не показало понижения механики \(нет блока pair\)/,
      );
    // Не плечо эталона, без «потолка» и requirePairs — блок по умолчанию не судится (как было).
    const other = fakeRun(join(f.root, 'b3', 'ts-l-01-a'), 'ts-l-01', { arm: 'other-arm' }, [KEPT]);
    assert.equal(
      freeze({ ...f, outDir: join(f.root, 'p4'), arm: 'other-arm', runDirs: [other] }).runs.length,
      1,
    );
  });

  it('a real default run whose plan has no mechanical piece: pair not applicable, recorded, the task still freezes; a dry one stays red', () => {
    const f = fixtures();
    // Повтор настоящих ts-l-01 (s13-fix-gate): строк tier механики нет ни в журнале, ни в плане.
    const real = fakeRun(join(f.root, 'b', 'ts-l-01-a'), 'ts-l-01', {
      arm: 'baseline',
      pair: emptyPair,
    });
    const m = freeze({
      ...f,
      outDir: join(f.root, 'n1'),
      arm: 'baseline',
      runDirs: [real],
      requirePairs: true,
    });
    assert.deepEqual(m.pairsNotApplicable, [
      {
        libraryId: 'ts-l-01',
        runDir: 'ts-l-01',
        reason: 'not applicable: no mechanical pieces in the real plan',
        ceilingSource: null,
      },
    ]);
    assert.equal(m.pairs, undefined);
    assert.deepEqual(verifyAt({ outDir: join(f.root, 'n1', 'baseline'), ...f }), []);
    // «Потолок» при такой задаче в пару не ложится — запись называет его прогон.
    const ceiling = fakeRun(join(f.root, 'c', 'ts-l-01-c'), 'ts-l-01', {
      arm: 'baseline-mech-ceiling',
      pair: { variant: 'mech-ceiling', reached: false, problems: ['нет строк'] },
    });
    const m2 = freeze({
      ...f,
      outDir: join(f.root, 'n2'),
      arm: 'baseline',
      runDirs: [real],
      pairedRunDirs: [ceiling],
      requirePairs: true,
    });
    assert.equal(m2.pairsNotApplicable[0].ceilingSource, 'ts-l-01-c');
    assert.equal(m2.paired, undefined);
    // Сухой прогон без механики — дефект сухой модели пары, не «не применима».
    const dryRun = fakeRun(join(f.root, 'd', 'ts-l-01-d'), 'ts-l-01', {
      arm: 'dry',
      mode: 'dry',
      flags: pair.runFlagsOf({ dry: true }),
    });
    assert.throws(
      () =>
        freeze({
          ...f,
          outDir: join(f.root, 'n3'),
          arm: 'dry',
          runDirs: [dryRun],
          requirePairs: true,
        }),
      /плечо по умолчанию задачи ts-l-01 не показало понижения механики/,
    );
  });

  it('«not applicable» needs the recorded plan (run.pair.rows) AND the journals, both empty (review R3 ⚪ G2)', () => {
    const f = fixtures();
    const KEPT = {
      unitId: 'u1',
      role: 'mechanical',
      asked: 'lower-if-mechanical',
      applied: 'ceiling',
      roleSource: 'profile',
    };
    const at = (name, run) => {
      const dir = fakeRun(join(f.root, name, 'ts-l-01-a'), 'ts-l-01', { arm: 'baseline', ...run });
      return dir;
    };
    const noJournal = (dir) => rmSync(join(dir, 'task'), { recursive: true, force: true });
    const opts = (out, dir) => ({
      ...f,
      outDir: join(f.root, out),
      arm: 'baseline',
      runDirs: [dir],
      requirePairs: false,
    });
    // G2: план называет непониженную механику, журналов в каталоге нет — не «не применима».
    const g2 = at('g2', {
      pair: { variant: 'default', reached: false, rows: [KEPT], problems: ['u1: не понижен'] },
    });
    noJournal(g2);
    assert.throws(
      () => freeze(opts('x2', g2)),
      /плечо по умолчанию задачи ts-l-01 не показало понижения механики \(u1: не понижен\)/,
    );
    // План пуст, журналов нет — не решить, отказ с причиной.
    const g3 = at('g3', { pair: emptyPair });
    noJournal(g3);
    assert.throws(
      () => freeze(opts('x3', g3)),
      /пара задачи ts-l-01 не решена — «не применима» только по плану и журналам вместе \(нет task\/journal\.jsonl/,
    );
    // Журнал пуст, плана в run.json нет — тоже отказ.
    const g4 = at('g4', {});
    assert.throws(
      () => freeze(opts('x4', g4)),
      /пара задачи ts-l-01 не решена — «не применима» только по плану и журналам вместе \(в run\.json нет pair\.rows/,
    );
    // Записи расходятся: план пуст, журнал с механикой — механика есть, судится понижение.
    const split = fakeRun(
      join(f.root, 'g5', 'ts-l-01-a'),
      'ts-l-01',
      { arm: 'baseline', pair: emptyPair },
      [tierLine('u1', KEPT)],
    );
    assert.throws(
      () => freeze(opts('x5', split)),
      /плечо по умолчанию задачи ts-l-01 не показало понижения механики/,
    );
    // Сверка решает «не применима» заново по копии: журнал, подложенный после заморозки, — красный.
    const ok = at('g6', { pair: emptyPair });
    freeze(opts('x6', ok));
    const frozen = join(f.root, 'x6', 'baseline');
    assert.deepEqual(verifyAt({ ...f, outDir: frozen }), []);
    write(
      join(frozen, 'ts-l-01', 'task', 'journal.jsonl'),
      `${JSON.stringify(tierLine('u1', KEPT))}\n`,
    );
    assert.ok(
      verifyAt({ ...f, outDir: frozen }).includes(
        'пара ts-l-01: записана «не применима», а механика в плане или журналах есть',
      ),
    );
  });

  it('a paired ceiling run of the wrong kind is refused before the pair is judged (review S7b: dry ceiling half)', () => {
    const f = fixtures();
    const a1 = fakeRun(
      join(f.root, 'b', 'ts-l-01-a'),
      'ts-l-01',
      { arm: 'baseline', pair: defaultPair },
      [LOWERED],
    );
    const dryCeiling = fakeRun(join(f.root, 'c', 'ts-l-01-c'), 'ts-l-01', {
      arm: 'baseline-mech-ceiling',
      mode: 'dry',
      flags: pair.runFlagsOf({ dry: true }),
      provenance: { ...prov, claudeVersion: null, userLayer: null },
      pair: reachedPair,
    });
    assert.throws(
      () =>
        freeze({
          ...f,
          outDir: join(f.root, 'k1'),
          arm: 'baseline',
          runDirs: [a1],
          pairedRunDirs: [dryCeiling],
        }),
      /ts-l-01-c: режим dry, а эталон — только настоящий прогон[\s\S]*прогоны разных режимов: real, dry/,
    );
    const sabotaged = fakeRun(join(f.root, 'c', 'ts-l-01-s'), 'ts-l-01', {
      arm: 'baseline-mech-ceiling',
      flags: pair.runFlagsOf({ dry: false, sabotage: 'drop-ref' }),
      pair: reachedPair,
    });
    assert.throws(
      () =>
        freeze({
          ...f,
          outDir: join(f.root, 'k2'),
          arm: 'baseline',
          runDirs: [a1],
          pairedRunDirs: [sabotaged],
        }),
      /ts-l-01-s: порча --sabotage drop-ref/,
    );
  });

  it('refuses a ceiling run whose patch did not reach routing, a wrong arm, a lone ceiling run, a missing pair', () => {
    const f = fixtures();
    const a1 = fakeRun(
      join(f.root, 'b', 'ts-l-01-a'),
      'ts-l-01',
      { arm: 'baseline', pair: defaultPair },
      [LOWERED],
    );
    const notReached = fakeRun(join(f.root, 'c', 'x'), 'ts-l-01', {
      arm: 'baseline-mech-ceiling',
      pair: {
        variant: 'mech-ceiling',
        reached: false,
        problems: ['u1: понижен под правкой «потолок»'],
      },
    });
    const base = { ...f, arm: 'baseline', runDirs: [a1] };
    assert.throws(
      () => freeze({ ...base, outDir: join(f.root, 'out1'), pairedRunDirs: [notReached] }),
      /не дошла до суда маршрута \(u1: понижен/,
    );
    const wrongArm = fakeRun(join(f.root, 'c', 'y'), 'ts-l-01', { arm: 'dry', pair: reachedPair });
    assert.throws(
      () => freeze({ ...base, outDir: join(f.root, 'out2'), pairedRunDirs: [wrongArm] }),
      /плечо dry, а пара плеча baseline — baseline-mech-ceiling/,
    );
    const lone = fakeRun(join(f.root, 'c', 'z'), 'ts-m-01', {
      arm: 'baseline-mech-ceiling',
      pair: reachedPair,
    });
    assert.throws(
      () => freeze({ ...base, outDir: join(f.root, 'out3'), pairedRunDirs: [lone] }),
      /ts-m-01: плечо «потолок» без прогона плеча baseline/,
    );
    assert.throws(
      () => freeze({ ...base, outDir: join(f.root, 'out4'), requirePairs: true }),
      /ts-l-01: нет второго плеча пары \(baseline-mech-ceiling\)/,
    );
  });
});
