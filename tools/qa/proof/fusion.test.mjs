/**
 * Слияние планов в харнессе доказательства (WP13, `proof/fusion.mjs`, флаг `--fusion`): настройка
 * `lead.fusion` проходит настоящую схему контрактов, отказ без делегата, плечо и флаги, блок `fusion`
 * run.json по журналам в форме настоящих строк ядра (`task.created`, `decision` `classify`,
 * `step.started|claimed|ended`, `session.started`, `fusion.judged`) и порча каждого пункта блока.
 *
 *   node tools/qa/proof/fusion.test.mjs
 *
 * Красные случаи — порча ЭТИХ журналов и блока, а не подставленный вердикт: зелёный проверен тем,
 * что каждая порча его гасит.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Схема контрактов — TS: нужен strip-types.
if (!process.execArgv.includes('--experimental-strip-types')) {
  const self = fileURLToPath(import.meta.url);
  const r = spawnSync(
    process.execPath,
    ['--experimental-strip-types', '--no-warnings', '--test', self, ...process.argv.slice(2)],
    // Под внешним `node --test` вложенный раннер с NODE_TEST_CONTEXT молча пропускает файлы.
    { stdio: 'inherit', env: { ...process.env, NODE_TEST_CONTEXT: undefined } },
  );
  process.exit(r.status ?? 1);
}

const { after, describe, it } = await import('node:test');
const assert = (await import('node:assert/strict')).default;
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
const { addStage18 } = await import('./collect.mjs');
const { tmpdir } = await import('node:os');
const { join } = await import('node:path');
const f = await import('./fusion.mjs');
const d = await import('./delegation.mjs');
const REPO = fileURLToPath(new URL('../../..', import.meta.url));
const { fusionSchema } = await import(
  pathToFileURL(join(REPO, 'packages/contracts/src/core/fusion.ts')).href
);
const { coreConfigSchema } = await import(
  pathToFileURL(join(REPO, 'packages/contracts/src/core/config.ts')).href
);
const { dataSchemaFor } = await import(
  pathToFileURL(join(REPO, 'packages/contracts/src/core/journal.ts')).href
);

const roots = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'proof-fusion-'));
  roots.push(dir);
  return dir;
};

// ── журнал ────────────────────────────────────────────────────────────────────────────────────

const PLANNERS = [{ adapter: 'claude', route: 'local:own' }];
const UNITS = [{ name: 'lib', ownedPaths: ['packages/lib/a.ts'], deps: [], contract: 'c' }];
const ID = (n) => `0190a000-0000-7000-8000-${String(n).padStart(12, '0')}`;

/**
 * Журнал слияния в порядке записи ядра: создание с закреплением → класс → кандидат (шаг, сеанс, заявление,
 * конец) → судья (шаг на D, сеанс, `fusion.judged`, заявление). Каждая часть настраивается.
 */
function journal({
  stray = null,
  pinned = true,
  cls = 'L',
  cand = { outcome: 'done', units: 1, adapter: 'claude', route: 'local:own', reason: '' },
  judge = {
    verdict: 'pick',
    picked: 'C1',
    from: ['C1'],
    adapter: 'claude',
    route: 'cli-login:claude',
    claimed: true,
    judgedBeforeClaim: true,
  },
} = {}) {
  let seq = 0;
  const line = (kind, data, more = {}) => ({ seq: ++seq, kind, data, ...more });
  const out = [
    line('task.created', { lead: pinned ? { fusion: true } : {} }),
    line('unit.created', { unitId: ID(9), name: 'estimate', ownedPaths: ['**'], after: [] }),
    ...(stray
      ? [
          line('unit.created', { unitId: ID(8), name: 'piece-1', ownedPaths: ['a'], after: [] }),
          line('step.started', {
            stepId: ID(7),
            unitId: ID(8),
            stepKind: 'plan',
            stepDefId: 'plan-fusion-1',
            round: 0,
          }),
          line('step.ended', { stepId: ID(7), outcome: stray, reason: 'x', basis: 'core' }),
        ]
      : []),
    ...(cls ? [line('decision', { class: 'classify', output: { class: cls } })] : []),
    line('step.started', {
      stepId: ID(1),
      unitId: ID(9),
      stepKind: 'plan',
      stepDefId: 'plan-fusion-1',
      round: 0,
    }),
  ];
  if (cand.outcome !== 'skipped')
    out.push(
      line('session.started', {
        sessionId: ID(11),
        stepId: ID(1),
        adapter: cand.adapter,
        route: { id: cand.route },
        modelServed: 'qwen3.8:27b',
      }),
    );
  if (cand.outcome === 'done')
    out.push(line('step.claimed', { stepId: ID(1), sessionId: ID(11), claim: { units: UNITS } }));
  out.push(
    line('step.ended', {
      stepId: ID(1),
      outcome: cand.outcome,
      reason: cand.reason,
      basis: cand.outcome === 'skipped' ? 'core' : 'claimed',
    }),
  );
  out.push(
    line('step.started', {
      stepId: ID(2),
      unitId: ID(9),
      stepKind: 'plan',
      stepDefId: 'plan',
      round: 0,
    }),
  );
  if (judge.adapter)
    out.push(
      line('session.started', {
        sessionId: ID(12),
        stepId: ID(2),
        adapter: judge.adapter,
        route: { id: judge.route },
        modelServed: 'opus',
      }),
    );
  const judged = line('fusion.judged', {
    judgeStepId: ID(2),
    verdict: judge.verdict,
    picked: judge.picked,
    from: judge.from,
    reasons: ['C1 делит по пакетам'],
    candidates: [
      {
        label: 'C1',
        stepId: ID(1),
        adapter: 'claude',
        route: { kind: 'local', id: 'local:own' },
        model: 'qwen3.8:27b',
        planHash: 'a'.repeat(64),
        units: 1,
      },
    ],
    failed: [],
  });
  const claim = line('step.claimed', { stepId: ID(2), sessionId: ID(12), claim: { units: UNITS } });
  if (judge.verdict) {
    if (judge.judgedBeforeClaim) {
      out.push(judged);
      if (judge.claimed) out.push(claim);
    } else {
      if (judge.claimed) out.push(claim);
      out.push(judged);
    }
  }
  return out;
}

const run = (lines = journal(), opts = {}) =>
  f.fusionBlockOf(lines, { planners: PLANNERS, libraryClass: 'L', ...opts });
const red = (block) => block.rows.filter((r) => !r.ok && r.measured !== false).map((r) => r.what);

// ── настройка ─────────────────────────────────────────────────────────────────────────────────

describe('fusionSettingOf', () => {
  for (const adapter of ['claude', 'qwen'])
    it(`${adapter}: the planner is this CLI on local:own and the setting passes the real config schema`, () => {
      const setting = f.fusionSettingOf({ adapter, schema: fusionSchema });
      assert.deepEqual(setting, {
        enabled: true,
        planners: [{ adapter, route: 'local:own' }],
      });
      const overlay = d.delegationOverlay({
        delegate: `${adapter}-local`,
        localOverlay: {
          routes: {
            localOwn: {
              server: { command: 'llama-server' },
              models: [{ id: 'm', path: 'm.gguf', sizeBytes: 1 }],
            },
          },
        },
        fusion: setting,
      });
      const parsed = coreConfigSchema.safeParse(overlay);
      assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues));
      assert.deepEqual(parsed.data.lead.defaults.fusion, setting);
      assert.equal(parsed.data.lead.defaults.delegation.enabled, true);
    });
  it('the overlay carries no fusion key without the flag (bytes as before)', () => {
    const overlay = d.delegationOverlay({
      delegate: 'claude-local',
      localOverlay: { routes: { localOwn: { models: [{ id: 'm' }] } } },
    });
    assert.equal('fusion' in overlay.lead.defaults, false);
  });
  it('the own model rides in the planner, so the plan floor cannot pick a model the route lacks', () => {
    const setting = f.fusionSettingOf({
      adapter: 'claude',
      model: 'qwen3.8:27b',
      schema: fusionSchema,
    });
    assert.deepEqual(setting.planners, [
      { adapter: 'claude', route: 'local:own', model: 'qwen3.8:27b' },
    ]);
    assert.equal(
      'model' in f.fusionSettingOf({ adapter: 'claude', schema: fusionSchema }).planners[0],
      false,
    );
  });
  it('a setting the real schema refuses throws instead of writing a switched-off fusion', () => {
    assert.throws(
      () => f.fusionSettingOf({ adapter: 'Not An Id!', schema: fusionSchema }),
      /схему/,
    );
    assert.throws(() => f.fusionSettingOf({ adapter: '', schema: fusionSchema }), /не назван/);
    assert.throws(() => f.fusionSettingOf({ adapter: 'claude', schema: null }), /fusionSchema/);
    // схема, которая теряет планировщиков, тоже не проходит
    const lossy = { safeParse: () => ({ success: true, data: { enabled: true, planners: [] } }) };
    assert.throws(() => f.fusionSettingOf({ adapter: 'claude', schema: lossy }), /потеряла/);
    const off = {
      safeParse: () => ({ success: true, data: { enabled: false, planners: PLANNERS } }),
    };
    assert.throws(() => f.fusionSettingOf({ adapter: 'claude', schema: off }), /выключила/);
  });
});

describe('fusionWarningsOf', () => {
  it('L and XL are silent, any other class is named', () => {
    assert.deepEqual(f.fusionWarningsOf({ libraryClass: 'L' }), []);
    assert.deepEqual(f.fusionWarningsOf({ libraryClass: 'XL' }), []);
    assert.match(f.fusionWarningsOf({ libraryClass: 'M' })[0], /класс задачи M.*L, XL/);
    assert.match(f.fusionWarningsOf({ libraryClass: undefined })[0], /не назван/);
  });
});

// ── флаги, отказы, плечо ──────────────────────────────────────────────────────────────────────

describe('--fusion flag and refusals', () => {
  it('is extracted like the other stage-18 flags and no longer refused by name', () => {
    const got = d.extractDelegationFlags(['--task', 'x', '--fusion', '--delegate', 'qwen-local']);
    assert.deepEqual(got.argv, ['--task', 'x']);
    assert.deepEqual(got.flags, { delegate: 'qwen-local', forceHandoff: false, fusion: true });
    assert.equal('refused' in got, false);
    assert.equal('FUSION_REFUSAL' in d, false);
  });
  it('twice is refused', () =>
    assert.match(d.extractDelegationFlags(['--fusion', '--fusion']).refused, /дважды/));
  const ok = {
    flags: { delegate: 'claude-local', forceHandoff: false, fusion: true },
    opts: {},
    stop: 'mr',
    kind: 'code',
  };
  it('with a delegate on a code task it is not refused', () =>
    assert.equal(d.delegationRefusal(ok), null));
  it('without a delegate it is refused by name (no second provider on the stand)', () => {
    const why = d.delegationRefusal({ ...ok, flags: { ...ok.flags, delegate: null } });
    assert.match(why, /--fusion идёт только с --delegate claude-local\|qwen-local/);
    assert.match(why, /local:own/);
  });
  // Отказ ревью идёт от правила делегата (F-146): у ревью нет куска механики, а `--fusion` без
  // делегата отказан раньше — отдельной ветки ревью у слияния нет.
  it('a review task is refused by the delegate rule, not by a branch of its own', () => {
    const why = d.delegationRefusal({ ...ok, kind: 'review' });
    assert.match(why, /^--delegate: у задачи-ревью нет куска механики/);
  });
  it('every flag combination: delegate × force-handoff × fusion × intervene', () => {
    for (const delegate of [null, 'claude-local', 'qwen-local'])
      for (const forceHandoff of [false, true])
        for (const fusion of [false, true])
          for (const intervene of [undefined, 'chain-a', 'chain-b']) {
            const why = d.delegationRefusal({
              flags: { delegate, forceHandoff, fusion },
              opts: { intervene },
              stop: 'mr',
              kind: 'code',
            });
            // единственный новый отказ — слияние без делегата; остальное — как было
            assert.equal(
              why !== null,
              fusion && !delegate,
              JSON.stringify({ delegate, forceHandoff, fusion, intervene, why }),
            );
          }
  });
  it('the arm directory separates the fusion runs; no fusion keeps the old names', () => {
    assert.equal(
      d.delegateArmOf({ dry: true, delegate: 'claude-local', fusion: true }),
      'delegate-fusion-dry',
    );
    assert.equal(
      d.delegateArmOf({ dry: false, delegate: 'qwen-local', fusion: true }),
      'delegate-fusion',
    );
    assert.equal(d.delegateArmOf({ dry: true, delegate: 'claude-local' }), 'delegate-dry');
    assert.equal(d.delegateArmOf({ dry: false, forceHandoff: true }), 'handoff');
    assert.equal(d.delegateArmOf({ dry: true, fusion: true }), null);
  });
  it('flags of run.json carry `fusion` only when it is on', () => {
    assert.deepEqual(d.delegationFlagsOf({ delegate: 'claude-local', forceHandoff: false }), {
      delegate: 'claude-local',
      forceHandoff: false,
    });
    assert.deepEqual(d.delegationFlagsOf({ delegate: 'claude-local', fusion: true }), {
      delegate: 'claude-local',
      forceHandoff: false,
      fusion: true,
    });
  });
});

// ── журнал в форме контрактов ─────────────────────────────────────────────────────────────────

describe('the fusion.judged fixture is a line the real journal schema accepts', () => {
  it('judged line parses', () => {
    const line = journal().find((l) => l.kind === 'fusion.judged');
    const parsed = dataSchemaFor(1, 'fusion.judged').safeParse(line.data);
    assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues));
  });
  // Те же строки у вердиктов merge и own и у отказавшего кандидата (F-469): подставной вердикт или
  // исход, которого схема ядра не знает, прошёл бы тесты блока и не прошёл бы настоящий журнал.
  it('merge, own and a failed candidate are lines the schema accepts too', () => {
    const variants = [
      journal({ judge: { ...journalJudge(), verdict: 'merge', picked: null, from: ['C1'] } }),
      journal({ judge: { ...journalJudge(), verdict: 'own', picked: null, from: [] } }),
      journal({
        cand: { outcome: 'failed', units: 0, adapter: 'claude', route: 'local:own', reason: 'нет' },
      }),
    ];
    for (const lines of variants)
      for (const line of lines.filter((l) => ['fusion.judged', 'step.ended'].includes(l.kind))) {
        const parsed = dataSchemaFor(1, line.kind).safeParse(line.data);
        assert.equal(
          parsed.success,
          true,
          `${line.kind}: ${parsed.success ? '' : JSON.stringify(parsed.error.issues)}`,
        );
      }
  });
});

// ── блок fusion ───────────────────────────────────────────────────────────────────────────────

describe('fusionBlockOf', () => {
  it('green: pinned, one candidate on its route, judge on D, verdict from fusion.judged', () => {
    const b = run();
    assert.deepEqual(red(b), [], JSON.stringify(b.rows));
    assert.equal(b.passed, true);
    assert.equal(b.class, 'L');
    assert.deepEqual(b.warnings, []);
    assert.deepEqual(b.planners, [{ label: 'C1', adapter: 'claude', route: 'local:own' }]);
    assert.equal(b.candidates[0].outcome, 'done');
    assert.equal(b.candidates[0].units, 1);
    assert.equal(b.candidates[0].route, 'local:own');
    assert.equal(b.judge.verdict, 'pick');
    assert.equal(b.judge.picked, 'C1');
    assert.deepEqual(b.judge.candidates, ['C1']);
  });
  it('merge and own verdicts are read as well', () => {
    const merge = run(
      journal({ judge: { ...journalJudge(), verdict: 'merge', picked: null, from: ['C1'] } }),
    );
    assert.equal(merge.passed, true, JSON.stringify(red(merge)));
    assert.equal(merge.judge.verdict, 'merge');
    const own = run(
      journal({ judge: { ...journalJudge(), verdict: 'own', picked: null, from: [] } }),
    );
    assert.equal(own.passed, true, JSON.stringify(red(own)));
  });
  it('a failed candidate is listed with its reason and the run is red (no plan to judge)', () => {
    const b = run(
      journal({
        cand: {
          outcome: 'failed',
          units: 0,
          adapter: 'claude',
          route: 'local:own',
          reason: 'модель не ответила',
        },
        judge: { ...journalJudge(), verdict: null },
      }),
    );
    assert.equal(b.candidates[0].outcome, 'failed');
    assert.match(b.candidates[0].reason, /модель не ответила/);
    assert.equal(b.passed, false);
    assert.ok(red(b).includes('хоть один кандидат сдал план'));
  });
  it('class M: the skip is named, candidate and judge rows are "not measured", never silent', () => {
    const b = run(
      journal({
        cls: 'M',
        cand: {
          outcome: 'skipped',
          units: 0,
          reason: 'fusion: task class M: candidate plans run only for L, XL',
        },
        judge: { ...journalJudge(), verdict: null },
      }),
      { libraryClass: 'M' },
    );
    assert.equal(b.passed, true);
    assert.equal(b.class, 'M');
    assert.ok(
      b.warnings.some((w) => /M/.test(w) && /L, XL/.test(w)),
      JSON.stringify(b.warnings),
    );
    const unmeasured = b.rows.filter((r) => r.measured === false).map((r) => r.what);
    assert.ok(unmeasured.includes('хоть один кандидат сдал план'));
    assert.match(
      b.rows.find((r) => r.what === 'хоть один кандидат сдал план').detail,
      /кандидаты только для L, XL/,
    );
    assert.equal(b.candidates[0].outcome, 'skipped');
  });
  it('a library class L that the core decided as M still warns by the core class', () => {
    const b = run(
      journal({
        cls: 'M',
        cand: { outcome: 'skipped', units: 0, reason: 'fusion: task class M' },
        judge: { ...journalJudge(), verdict: null },
      }),
    );
    assert.ok(b.warnings.some((w) => /ядро назвало класс M/.test(w)));
  });
  const undecided = () =>
    journal({
      cls: null,
      cand: { outcome: 'skipped', units: 0, reason: 'fusion: task class not decided' },
      judge: { ...journalJudge(), verdict: null },
    });
  it('an undecided class with a library class that is not L/XL warns, candidate rows not measured', () => {
    const b = run(undecided(), { libraryClass: 'M' });
    assert.ok(b.warnings.some((w) => /класс задачи ядро не назвало/.test(w)));
    assert.equal(b.passed, true);
  });
  it('F-90: an undecided class while the library says L/XL is red, never a quiet pass', () => {
    for (const libraryClass of ['L', 'XL']) {
      const b = run(undecided(), { libraryClass });
      assert.equal(b.passed, false, libraryClass);
      assert.ok(red(b).includes('ядро назвало класс задачи'), libraryClass);
      assert.ok(red(b).includes('хоть один кандидат сдал план'), libraryClass);
    }
  });
  it('F-468: a judge step with a second session on a planner route is red, not judged by its first', () => {
    const lines = journal();
    const judgeStepId = lines.find((l) => l.kind === 'fusion.judged').data.judgeStepId;
    assert.deepEqual(red(run(lines)), []);
    lines.push({
      seq: 900,
      kind: 'session.started',
      data: {
        sessionId: ID(40),
        stepId: judgeStepId,
        adapter: 'claude',
        route: { id: 'local:own' },
      },
    });
    assert.ok(red(run(lines)).includes('судья — шаг плана на D, не на планировщике'));
  });
  it('F-160: every session of the candidate step must be on its own route, the first one too', () => {
    const sessionOf = (id, route) => ({
      seq: 800 + id,
      kind: 'session.started',
      data: { sessionId: ID(id), stepId: ID(1), adapter: 'claude', route: { id: route } },
    });
    const ROUTE = 'cli-login:claude';
    const withSessions = (...routes) => {
      const lines = journal();
      const at = lines.findIndex((l) => l.kind === 'session.started' && l.data.stepId === ID(1));
      lines.splice(at, 1, ...routes.map((r, i) => sessionOf(60 + i, r)));
      return lines;
    };
    assert.deepEqual(red(run(withSessions('local:own'))), []);
    assert.deepEqual(red(run(withSessions('local:own', 'local:own'))), []);
    for (const routes of [[ROUTE], [ROUTE, 'local:own'], ['local:own', ROUTE]])
      assert.ok(
        red(run(withSessions(...routes))).includes(
          'кандидат идёт на своём маршруте (планировщик слота)',
        ),
        routes.join('>'),
      );
  });
  it('F-461: the library class defaults to null — an undecided core class stays quiet without it', () => {
    const b = f.fusionBlockOf(undecided(), { planners: PLANNERS });
    assert.equal(b.passed, true);
    assert.equal('libraryClass' in b, false);
    assert.ok(b.warnings.some((w) => /класс задачи ядро не назвало/.test(w)));
    assert.equal(red(b).length, 0);
  });
  it('F-467: a verdict written after the judge claim is not a verdict of that step (row is red)', () => {
    const b = run(journal({ judge: { ...journalJudge(), judgedBeforeClaim: false } }));
    assert.ok(red(b).includes('судья вынес вердикт до заявления своего шага'));
  });

  describe('sabotage of the journal: every row goes red', () => {
    const cases = [
      [
        'fusion not pinned in task.created',
        journal({ pinned: false }),
        'слияние закреплено при создании задачи',
      ],
      [
        'candidate ran on another route than its planner',
        journal({
          cand: {
            outcome: 'done',
            units: 1,
            adapter: 'claude',
            route: 'cli-login:claude',
            reason: '',
          },
        }),
        'кандидат идёт на своём маршруте (планировщик слота)',
      ],
      [
        'candidate handed in no units',
        journal({
          cand: { outcome: 'done', units: 0, adapter: 'claude', route: 'local:own', reason: '' },
        }).filter((l) => !(l.kind === 'step.claimed' && l.data.stepId === ID(1))),
        'хоть один кандидат сдал план',
      ],
      [
        'no verdict line at all',
        journal({ judge: { ...journalJudge(), verdict: null } }),
        'судья вынес вердикт до заявления своего шага',
      ],
      [
        'verdict written after the judge claim',
        journal({ judge: { ...journalJudge(), judgedBeforeClaim: false } }),
        'судья вынес вердикт до заявления своего шага',
      ],
      [
        'verdict with no claim of its step (void line)',
        journal({ judge: { ...journalJudge(), claimed: false } }),
        'судья вынес вердикт до заявления своего шага',
      ],
      [
        'pick names a label the verdict does not know',
        journal({ judge: { ...journalJudge(), picked: 'C3' } }),
        'вердикт согласован с кандидатами',
      ],
      [
        'merge with an empty from',
        journal({ judge: { ...journalJudge(), verdict: 'merge', picked: null, from: [] } }),
        'вердикт согласован с кандидатами',
      ],
      [
        'own that still names a pick',
        journal({ judge: { ...journalJudge(), verdict: 'own', picked: 'C1', from: [] } }),
        'вердикт согласован с кандидатами',
      ],
      [
        'the judge ran on the planner route, not on D',
        journal({ judge: { ...journalJudge(), adapter: 'claude', route: 'local:own' } }),
        'судья — шаг плана на D, не на планировщике',
      ],
      [
        'the judge step has no session',
        journal({ judge: { ...journalJudge(), adapter: null } }),
        'судья — шаг плана на D, не на планировщике',
      ],
    ];
    for (const [name, lines, row] of cases)
      it(name, () => {
        const b = run(lines);
        assert.ok(red(b).includes(row), `${row}: ${JSON.stringify(red(b))}`);
        assert.equal(b.passed, false);
      });
    it('a candidate attempt on a piece unit (a plan session per piece) is red; a skipped one is not', () => {
      const bad = run(journal({ stray: 'failed' }));
      assert.ok(red(bad).includes('кандидаты только у корневой единицы (не на каждый кусок)'));
      assert.equal(bad.strays.length, 1);
      // кандидат корня при этом остаётся своим: его берут по корневой единице, не по последней попытке
      assert.equal(bad.candidates[0].outcome, 'done');
      assert.deepEqual(red(run(journal({ stray: 'skipped' }))), []);
    });
    it('a verdict line with no claim of its step is void: the block shows no judge at all', () => {
      const b = run(journal({ judge: { ...journalJudge(), claimed: false } }));
      assert.equal(b.judge, null);
      assert.equal(f.judgedOf(journal({ judge: { ...journalJudge(), claimed: false } })), null);
    });
    it('the candidate list of the verdict differs from the journal', () => {
      const lines = journal().map((l) =>
        l.kind === 'fusion.judged'
          ? {
              ...l,
              data: {
                ...l.data,
                candidates: [{ ...l.data.candidates[0], label: 'C2' }],
                picked: 'C2',
              },
            }
          : l,
      );
      assert.ok(red(run(lines)).includes('кандидаты вердикта совпадают с журналом'));
    });
    it('no planner in the setting', () => {
      assert.ok(red(run(journal(), { planners: [] })).includes('планировщики названы'));
    });
    it('a planner slot with no candidate step', () => {
      const lines = journal().filter(
        (l) => !(l.kind === 'step.started' && l.data.stepId === ID(1)),
      );
      assert.ok(red(run(lines)).includes('слот на планировщика: шаг кандидата начат'));
    });
  });
});

function journalJudge() {
  return {
    verdict: 'pick',
    picked: 'C1',
    // Схема контракта: у `pick` поле `from` — ровно `[picked]` (F-469 ловит расхождение фикстуры).
    from: ['C1'],
    adapter: 'claude',
    route: 'cli-login:claude',
    claimed: true,
    judgedBeforeClaim: true,
  };
}

// ── сборка run.json из каталога прогона ───────────────────────────────────────────────────────

describe('addStage18: the fusion block assembled from a run directory', () => {
  const dirWith = (lines) => {
    const dir = temp();
    mkdirSync(join(dir, 'task'), { recursive: true });
    writeFileSync(
      join(dir, 'task', 'journal.jsonl'),
      `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`,
    );
    return dir;
  };
  const assemble = (lines, fusion, prepared = { class: 'L' }) => {
    const out = { flags: { dry: true } };
    addStage18({
      run: out,
      stage18: {
        flags: { delegate: 'claude-local', forceHandoff: false, fusion: true },
        fusion,
        ledger: null,
      },
      runDir: dirWith(lines),
      meta: { mode: 'dry' },
      prepared,
      policy: { log: [] },
    });
    return out;
  };
  it('planners and the library class reach the block; the flag lands in run.flags', () => {
    const out = assemble(journal(), { planners: PLANNERS });
    assert.equal(out.flags.fusion, true);
    assert.equal(out.flags.dry, true);
    assert.deepEqual(out.fusion.planners, [{ label: 'C1', adapter: 'claude', route: 'local:own' }]);
    assert.equal(out.fusion.libraryClass, 'L');
    assert.equal(out.fusion.judge.verdict, 'pick');
    assert.equal(
      out.stage18.rows.filter((r) => r.block === 'fusion').length,
      out.fusion.rows.length,
    );
  });
  it('a library class M is carried into the block as a named warning', () => {
    const out = assemble(journal(), { planners: PLANNERS }, { class: 'M' });
    assert.equal(out.fusion.libraryClass, 'M');
    assert.ok(out.fusion.warnings.some((w) => /класс задачи M/.test(w)));
  });
  it('without fusion info the planners row is red and the run fails (never a silent pass)', () => {
    const out = assemble(journal(), null);
    assert.equal(out.fusion.planners.length, 0);
    assert.equal(out.stage18.passed, false);
  });
  it('without the flag no fusion block and no fusion key in flags', () => {
    const out = { flags: {} };
    addStage18({
      run: out,
      stage18: {
        flags: { delegate: 'claude-local', forceHandoff: false, fusion: false },
        ledger: null,
      },
      runDir: dirWith(journal()),
      meta: { mode: 'dry' },
      prepared: { class: 'L' },
      policy: { log: [] },
    });
    assert.equal('fusion' in out, false);
    assert.equal('fusion' in out.flags, false);
  });
});

// ── блоки run.json и суд готового файла ───────────────────────────────────────────────────────

describe('proofBlocksOf and verifyRun with the fusion block', () => {
  const flags = { delegate: 'claude-local', forceHandoff: false, fusion: true };
  const blocks = (lines, extra = {}) =>
    d.proofBlocksOf(lines, {
      flags,
      real: false,
      ledger: null,
      topEstimate: null,
      forced: null,
      diffPaths: null,
      fusion: { planners: PLANNERS, libraryClass: 'L' },
      ...extra,
    });
  it('the block appears only with the flag, beside the others', () => {
    assert.ok('fusion' in blocks(journal()));
    assert.deepEqual(Object.keys(blocks(journal())).sort(), ['delegation', 'fusion', 'parts']);
    const off = d.proofBlocksOf(journal(), {
      flags: { delegate: 'claude-local', forceHandoff: false },
      real: false,
      ledger: null,
      topEstimate: null,
      forced: null,
      diffPaths: null,
    });
    assert.equal('fusion' in off, false);
  });
  const greenRun = () => ({ flags, fusion: run() });
  it('green fusion block passes verifyRun', () => {
    const v = d.verifyRun(greenRun());
    assert.deepEqual(
      v.rows.filter((r) => r.block === 'fusion' && !r.ok && r.measured !== false),
      [],
    );
  });
  describe('sabotage of the fusion block in run.json', () => {
    const mutate = (fn) => {
      const r = greenRun();
      fn(r.fusion, r);
      return d
        .verifyRun(r)
        .rows.filter((x) => x.block === 'fusion' && !x.ok && x.measured !== false);
    };
    it('block removed', () => assert.ok(mutate((_, r) => delete r.fusion).length > 0));
    it('rows emptied', () => assert.ok(mutate((b) => (b.rows = [])).length > 0));
    it('a row turned red', () => assert.ok(mutate((b) => (b.rows[0].ok = false)).length > 0));
    it('a row turned red and `passed` rewritten to true', () =>
      assert.ok(mutate((b) => ((b.rows[0].ok = false), (b.passed = true))).length > 0));
    it('`passed` flipped with every row green', () =>
      assert.ok(mutate((b) => (b.passed = false)).length > 0));
    it('flag erased but the block stays', () =>
      assert.ok(mutate((_, r) => (r.flags = {})).length > 0));
  });
  it('a block without the flag is red, the flag without a block is red', () => {
    const fused = { flags: { delegate: null, forceHandoff: false }, fusion: run() };
    assert.equal(d.verifyRun(fused).passed, false);
    assert.equal(d.verifyRun({ flags }).passed, false);
  });
  describe('CLI verify: exit 1 when the fusion block is broken', () => {
    const cli = (args) =>
      spawnSync(process.execPath, [join(REPO, 'tools/qa/proof/delegation.mjs'), ...args], {
        encoding: 'utf8',
      });
    const write = (r) => {
      const file = join(temp(), 'run.json');
      writeFileSync(file, JSON.stringify({ version: 1, ...r }));
      return file;
    };
    it('green: exit 0 on the fusion rows alone', () => {
      const r = { flags: { delegate: null, forceHandoff: false, fusion: true }, fusion: run() };
      // флаг без делегата в run.json (журнал синтетический): блок судится, а не отбрасывается
      assert.equal(cli(['verify', write(r)]).status, 0);
    });
    it('red row in the block: exit 1 and the row is named', () => {
      const r = { flags: { delegate: null, forceHandoff: false, fusion: true }, fusion: run() };
      r.fusion.rows[0].ok = false;
      const got = cli(['verify', write(r)]);
      assert.equal(got.status, 1);
      assert.match(got.stdout, /✗ fusion:/);
    });
    it('block removed: exit 1', () => {
      const r = { flags: { delegate: null, forceHandoff: false, fusion: true } };
      assert.equal(cli(['verify', write(r)]).status, 1);
    });
  });
});
