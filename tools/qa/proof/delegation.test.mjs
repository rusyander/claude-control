/**
 * Плечо этапа 18 харнесса (WP13, `proof/delegation.mjs`): флаги `--delegate` / `--force-handoff` /
 * `--fusion` (слияние — свой блок, `fusion.test.mjs`), отказы до стенда, наложение настройки (настоящая схема настройки ядра), правка деления
 * для передачи между частями, ответ политики, три блока run.json по журналам и суд готового run.json
 * (`verifyRun`, CLI `verify`).
 *
 *   node tools/qa/proof/delegation.test.mjs
 *
 * Журналы собраны в форме настоящих строк ядра (`decision` классов `delegate`/`tier`, `unit.created`,
 * `step.started|ended`, `session.started`); красные случаи — порча ЭТИХ журналов и блоков, а не
 * подставленный вердикт: зелёный проверен тем, что каждая порча его гасит.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Схема настройки и счёт экономии ядра — TS: нужен strip-types.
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
const { tmpdir } = await import('node:os');
const { join } = await import('node:path');
const d = await import('./delegation.mjs');
const { decide } = await import('./policy.mjs');
const { localRows, routeCoverage } = await import('./local-own.mjs');
const REPO = fileURLToPath(new URL('../../..', import.meta.url));
const { coreConfigSchema } = await import(
  pathToFileURL(join(REPO, 'packages/contracts/src/core/config.ts')).href
);
const ledger = await import(
  pathToFileURL(join(REPO, 'apps/core/src/economy/delegate/ledger.ts')).href
);

const viewModule = await import(
  pathToFileURL(join(REPO, 'apps/core/src/economy/delegate/view.ts')).href
);

const roots = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'proof-delegation-'));
  roots.push(dir);
  return dir;
};

// ── журнал ────────────────────────────────────────────────────────────────────────────────────

/** Журнал с одним куском, отданным делегату: delegate → tier → session подряд, как пишет ядро. */
function journal({
  adapter = 'claude',
  route = 'local:own',
  role = 'mechanical',
  returned = null,
  extra = [],
} = {}) {
  let seq = 0;
  const line = (kind, data, more = {}) => ({ seq: ++seq, kind, data, ...more });
  const out = [
    line('unit.created', {
      unitId: 'u1',
      name: 'lib',
      ownedPaths: ['packages/lib/a.ts'],
      after: [],
    }),
    line('step.started', {
      stepId: 's1',
      unitId: 'u1',
      stepKind: 'work',
      stepDefId: 'work',
      round: 1,
    }),
    line(
      'decision',
      {
        class: 'delegate',
        reasons: ['механика'],
        output: { verdict: 'delegate', difficulty: 'routine', floor: 'light' },
      },
      { unitId: 'u1', stepId: 's1' },
    ),
    line(
      'decision',
      {
        class: 'tier',
        output: { adapter, route, model: 'qwen3.8:27b', role, delegated: true, cause: null },
      },
      { unitId: 'u1', stepId: 's1' },
    ),
    line('session.started', {
      sessionId: 'x1',
      stepId: 's1',
      adapter,
      route: { id: route },
      modelServed: 'qwen3.8:27b',
    }),
  ];
  if (returned) {
    out.push(line('check.failed', { why: `${returned} не сошёлся (L2)` }));
    out.push(line('step.ended', { stepId: 's1', outcome: 'failed' }));
    out.push(
      line('step.started', {
        stepId: 's2',
        unitId: 'u1',
        stepKind: 'work',
        stepDefId: 'work',
        round: 2,
      }),
    );
    out.push(
      line(
        'decision',
        {
          class: 'tier',
          output: {
            adapter: 'claude',
            route: 'cli-login:claude',
            model: 'opus',
            role: 'work',
            delegated: false,
            cause: { stepId: 's1', seq: out.length, why: 'delegated-failure', recordId: 'r1' },
          },
        },
        { unitId: 'u1', stepId: 's2' },
      ),
    );
    out.push(
      line('session.started', {
        sessionId: 'x2',
        stepId: 's2',
        adapter: 'claude',
        route: { id: 'cli-login:claude' },
        modelServed: 'opus',
      }),
    );
    out.push(line('step.ended', { stepId: 's2', outcome: 'done' }));
  } else out.push(line('step.ended', { stepId: 's1', outcome: 'done' }));
  return [...out, ...extra];
}

/** Журнал двух частей: B (`after` A) начинает работу, когда A кончила. */
function partsJournal({ aDone = true, paths = [['packages/lib/a.ts'], ['apps/web/b.ts']] } = {}) {
  let seq = 0;
  const line = (kind, data) => ({ seq: ++seq, kind, data });
  return [
    line('unit.created', { unitId: 'a', name: 'lib', ownedPaths: paths[0], after: [] }),
    line('unit.created', { unitId: 'b', name: 'lib-callers', ownedPaths: paths[1], after: ['a'] }),
    line('step.started', {
      stepId: 'sa',
      unitId: 'a',
      stepKind: 'work',
      stepDefId: 'work',
      round: 1,
    }),
    ...(aDone ? [line('step.ended', { stepId: 'sa', outcome: 'done' })] : []),
    line('step.started', {
      stepId: 'sb',
      unitId: 'b',
      stepKind: 'work',
      stepDefId: 'work',
      round: 1,
    }),
    line('step.ended', { stepId: 'sb', outcome: 'done' }),
    line('session.started', {
      sessionId: 'x',
      stepId: 'sa',
      adapter: 'claude',
      route: { id: 'cli-login:claude' },
    }),
    line('session.started', {
      sessionId: 'y',
      stepId: 'sb',
      adapter: 'qwen',
      route: { id: 'local:own' },
    }),
  ];
}

const forced = { applied: true, from: 'lib', to: 'lib-callers', callers: ['apps/web/b.ts'] };
const DIFF = ['packages/lib/a.ts', 'apps/web/b.ts'];

// ── флаги ─────────────────────────────────────────────────────────────────────────────────────

describe('extractDelegationFlags', () => {
  it('pulls the stage-18 flags out and leaves the rest untouched', () => {
    const got = d.extractDelegationFlags([
      '--task',
      'x',
      '--delegate',
      'qwen-local',
      '--force-handoff',
      '--dry',
    ]);
    assert.deepEqual(got.argv, ['--task', 'x', '--dry']);
    assert.deepEqual(got.flags, { delegate: 'qwen-local', forceHandoff: true, fusion: false });
  });
  it('no stage-18 flags: argv unchanged, nothing on', () => {
    const got = d.extractDelegationFlags(['--task', 'x']);
    assert.deepEqual(got.argv, ['--task', 'x']);
    assert.equal(got.flags.delegate, null);
    assert.equal(got.flags.forceHandoff, false);
  });
  for (const [name, argv, re] of [
    ['unknown value', ['--delegate', 'gemini-local'], /claude-local или qwen-local/],
    ['missing value', ['--delegate'], /нет значения/],
    ['value is a flag', ['--delegate', '--dry'], /нет значения/],
    ['duplicate --delegate', ['--delegate', 'claude-local', '--delegate', 'qwen-local'], /дважды/],
    ['duplicate --force-handoff', ['--force-handoff', '--force-handoff'], /дважды/],
  ])
    it(`refuses: ${name}`, () => assert.match(d.extractDelegationFlags(argv).refused, re));
});

describe('delegationRefusal', () => {
  const ok = {
    flags: { delegate: 'claude-local', forceHandoff: false },
    opts: {},
    stop: 'mr',
    kind: 'code',
  };
  it('a clean delegate run is not refused', () => assert.equal(d.delegationRefusal(ok), null));
  it('no stage-18 flags: never refuses', () =>
    assert.equal(
      d.delegationRefusal({
        flags: { delegate: null, forceHandoff: false },
        opts: { localOwn: true, pair: 'x' },
        stop: 'plan',
        kind: 'review',
      }),
      null,
    ));
  for (const [name, opts, kind, re] of [
    ['--local-own', { localOwn: true }, 'code', /--local-own/],
    ['--pair', { pair: 'ceiling' }, 'code', /--pair/],
    ['--mech-ceiling', { mechCeiling: true }, 'code', /--mech-ceiling/],
    ['--preset solo', { preset: 'solo' }, 'code', /solo/],
    ['--repo-task', { 'repo-task': 'x' }, 'code', /--repo-task/],
    ['--sabotage', { sabotage: 'x' }, 'code', /--sabotage/],
    ['a dry run without --dry-mech-plan', { dry: true }, 'code', /--dry-mech-plan/],
    ['a review task', {}, 'review', /ревью/],
  ])
    it(`delegate refused with ${name}`, () =>
      assert.match(d.delegationRefusal({ ...ok, opts, kind }), re));
  it('a dry delegate run with --dry-mech-plan (and the pair CLI route) is allowed', () => {
    assert.equal(d.delegationRefusal({ ...ok, opts: { dry: true, dryMechPlan: true } }), null);
    assert.equal(
      d.delegationRefusal({
        ...ok,
        opts: { dry: true, dryMechPlan: true, dryCliRoute: true },
      }),
      null,
    );
  });
  it('--intervene is allowed with the delegate (R4)', () =>
    assert.equal(d.delegationRefusal({ ...ok, opts: { intervene: 'chain-a' } }), null));
  it('--force-handoff needs a code task stopping at mr', () => {
    const f = { flags: { delegate: null, forceHandoff: true }, opts: {}, stop: 'mr', kind: 'code' };
    assert.equal(d.delegationRefusal(f), null);
    assert.match(d.delegationRefusal({ ...f, stop: 'plan' }), /остановкой mr/);
    assert.match(d.delegationRefusal({ ...f, kind: 'review' }), /остановкой mr/);
    assert.match(d.delegationRefusal({ ...f, opts: { pair: 'ceiling' } }), /--pair/);
  });
  it('arm directory separates the stage-18 runs', () => {
    assert.equal(d.delegateArmOf({ dry: true, delegate: 'claude-local' }), 'delegate-dry');
    assert.equal(d.delegateArmOf({ dry: false, forceHandoff: true }), 'handoff');
    assert.equal(d.delegateArmOf({ dry: true }), null);
  });
});

// ── наложение настройки ───────────────────────────────────────────────────────────────────────

const localOverlay = {
  routes: {
    localOwn: {
      server: { command: 'llama-server' },
      models: [
        { id: 'qwen3.8:27b', path: 'm/a.gguf', sizeBytes: 1 },
        { id: 'other', path: 'm/b.gguf', sizeBytes: 2 },
      ],
    },
  },
};

describe('delegationOverlay', () => {
  for (const [delegate, adapter] of [
    ['claude-local', 'claude'],
    ['qwen-local', 'qwen'],
  ])
    it(`${delegate}: passes the real core config schema, one grant for ${adapter} on local:own`, () => {
      const overlay = d.delegationOverlay({ delegate, localOverlay });
      const parsed = coreConfigSchema.safeParse(overlay);
      assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues));
      const del = parsed.data.lead.defaults.delegation;
      assert.equal(del.enabled, true);
      assert.deepEqual(del.allow, [{ adapter, route: 'local:own', roles: ['mechanical'] }]);
      assert.equal(
        parsed.data.routes.localOwn.models.every((m) => m.capability === 'light'),
        true,
      );
    });
  it('the own model gets the class `light` and no class row is added for the lead', () => {
    const overlay = d.delegationOverlay({ delegate: 'claude-local', localOverlay });
    assert.deepEqual(overlay.lead.defaults.delegation.capabilities, []);
    assert.deepEqual(
      overlay.routes.localOwn.models.map((m) => m.capability),
      ['light', 'light'],
    );
  });
  it('does not mutate the own-model overlay it was given', () => {
    const before = JSON.stringify(localOverlay);
    d.delegationOverlay({ delegate: 'qwen-local', localOverlay });
    assert.equal(JSON.stringify(localOverlay), before);
  });
  it('refuses an unknown delegate and an overlay without own models', () => {
    assert.throws(() => d.delegationOverlay({ delegate: 'x', localOverlay }), /неизвестен/);
    assert.throws(
      () => d.delegationOverlay({ delegate: 'claude-local', localOverlay: {} }),
      /localOwn/,
    );
  });
});

// ── правка деления и политика ─────────────────────────────────────────────────────────────────

// `contract` — булево поле деления (`unitEdit` контрактов, `z.boolean()`): строка отвергла бы команду.
const unit = (name, ownedPaths, deps = [], contract = false) => ({
  name,
  ownedPaths,
  deps,
  contract,
});

describe('splitHandoffEdit', () => {
  it('splits the callers off after the signature part', () => {
    const edit = d.splitHandoffEdit([
      unit('lib', ['packages/core-lib/a.ts', 'apps/web/b.ts', 'apps/web/c.ts'], [], true),
    ]);
    assert.deepEqual(edit.moved, {
      from: 'lib',
      to: 'lib-callers',
      signature: ['packages/core-lib/a.ts'],
      callers: ['apps/web/b.ts', 'apps/web/c.ts'],
    });
    const [a, b] = edit.units;
    assert.deepEqual(a.ownedPaths, ['packages/core-lib/a.ts']);
    assert.deepEqual(b, {
      name: 'lib-callers',
      ownedPaths: ['apps/web/b.ts', 'apps/web/c.ts'],
      deps: ['lib'],
      repo: null,
      contract: true,
    });
  });
  it('a name clash gets a numbered new part', () => {
    const edit = d.splitHandoffEdit([
      unit('lib', ['packages/lib/a.ts', 'apps/x/b.ts']),
      unit('lib-callers', ['tools/z.ts']),
    ]);
    assert.equal(edit.moved.to, 'lib-callers-2');
  });
  it('no edit when the signature and the callers are already apart or in one package', () => {
    assert.equal(
      d.splitHandoffEdit([unit('a', ['packages/lib/a.ts']), unit('b', ['apps/web/b.ts'], ['a'])]),
      null,
    );
    assert.equal(d.splitHandoffEdit([unit('a', ['apps/web/a.ts', 'apps/web/b.ts'])]), null);
    assert.equal(d.splitHandoffEdit([]), null);
  });
  it('does not mutate the units it was given', () => {
    const units = [unit('lib', ['packages/lib/a.ts', 'apps/web/b.ts'])];
    const before = JSON.stringify(units);
    d.splitHandoffEdit(units);
    assert.equal(JSON.stringify(units), before);
  });
});

describe('policy: the handoff edit', () => {
  const ask = { source: 'launch', dedupe: 'split:S1', askId: 'a1' };
  const base = { taskId: 't', stop: 'mr', kind: 'code' };
  it('without the flag the split is approved as before', () =>
    assert.deepEqual(decide(ask, base), { kind: 'approve-split', fields: { splitId: 'S1' } }));
  it('with the flag and a mixed unit the split is edited, not approved', () => {
    const act = decide(ask, {
      ...base,
      handoff: { done: false, units: [unit('lib', ['packages/lib/a.ts', 'apps/web/b.ts'])] },
    });
    assert.equal(act.kind, 'edit-split');
    assert.equal(act.fields.splitId, 'S1');
    assert.equal(act.fields.units.length, 2);
    assert.equal(act.handoff.to, 'lib-callers');
  });
  it('with the flag and nothing to move the split is approved and marked not needed', () => {
    const act = decide(ask, {
      ...base,
      handoff: { done: false, units: [unit('a', ['apps/x/a.ts'])] },
    });
    assert.equal(act.kind, 'approve-split');
    assert.match(act.notNeeded, /одном пакете|разных частях/);
    assert.match(
      decide(ask, { ...base, handoff: { done: false, units: [] } }).notNeeded,
      /не показано/,
    );
  });
  it('once done, later splits are plainly approved', () =>
    assert.deepEqual(decide(ask, { ...base, handoff: { done: true, units: [] } }), {
      kind: 'approve-split',
      fields: { splitId: 'S1' },
    }));
  it('stop=plan still ends the run before any edit', () =>
    assert.deepEqual(decide(ask, { ...base, stop: 'plan', handoff: { done: false, units: [] } }), {
      end: 'plan-stop',
    }));
  it('stop=plan ends the run even where a mixed unit would otherwise be edited (F-461)', () =>
    assert.deepEqual(
      decide(ask, {
        ...base,
        stop: 'plan',
        handoff: { done: false, units: [unit('lib', ['packages/lib/a.ts', 'apps/web/b.ts'])] },
      }),
      { end: 'plan-stop' },
    ));
  it('a split already at the unit limit (20) is not edited: the edit would add a 21st (F-461)', () => {
    const many = Array.from({ length: 19 }, (_, i) => unit(`p${i}`, [`apps/x${i}/a.ts`]));
    const mixed = unit('lib', ['packages/lib/a.ts', 'apps/web/b.ts']);
    assert.equal(
      decide(ask, { ...base, handoff: { done: false, units: [...many] } }).kind,
      'approve-split',
    );
    // 19 + mixed = 20 units: the edit adds a 21st and `edit-split` (max 20) would refuse it
    const full = decide(ask, { ...base, handoff: { done: false, units: [...many, mixed] } });
    assert.equal(full.kind, 'approve-split');
    assert.match(full.notNeeded, /20/);
    // 18 + mixed = 19 units: the edit makes 20, still allowed
    const room = decide(ask, {
      ...base,
      handoff: { done: false, units: [...many.slice(1), mixed] },
    });
    assert.equal(room.kind, 'edit-split');
  });
});

// ── журналы и блоки ───────────────────────────────────────────────────────────────────────────

const claude = { delegate: 'claude-local', real: false, ledger, topEstimate: () => 500 };

describe('delegationBlockOf', () => {
  it('green on a delegated piece: one judge row, one piece, one ledger piece with its saving', () => {
    const b = d.delegationBlockOf(journal(), claude);
    assert.equal(b.passed, true, JSON.stringify(b.rows.filter((r) => !r.ok)));
    assert.equal(b.judge.length, 1);
    assert.equal(b.pieces.length, 1);
    assert.equal(b.pieces[0].adapter, 'claude');
    assert.equal(b.ledger.pieces.length, 1);
    assert.equal(b.ledger.total, 500);
  });
  it('without a top estimate the saving is not computed and the block stays green', () => {
    const b = d.delegationBlockOf(journal(), { ...claude, topEstimate: null });
    assert.equal(b.passed, true);
    assert.equal(b.ledger.topEstimateKnown, false);
    assert.equal(b.ledger.total, undefined);
  });
  const red = (name, lines, opts, re) =>
    it(`red: ${name}`, () => {
      const b = d.delegationBlockOf(lines, opts ?? claude);
      assert.equal(b.passed, false);
      assert.match(
        b.rows
          .filter((r) => !r.ok)
          .map((r) => r.what)
          .join('|'),
        re,
      );
    });
  red(
    'no judge lines (the setting never reached the judge)',
    journal().filter((l) => l.data?.class !== 'delegate'),
    null,
    /суд delegate/,
  );
  red(
    'the piece never went to the delegate',
    journal().map((l) =>
      l.data?.class === 'tier'
        ? { ...l, data: { ...l.data, output: { ...l.data.output, delegated: false } } }
        : l,
    ),
    null,
    /кусок отдан/,
  );
  red('the wrong CLI carries the piece', journal({ adapter: 'qwen' }), null, /названный CLI/);
  red(
    'the right CLI on a route other than local:own',
    journal({ route: 'cli-login:claude' }),
    null,
    /названный CLI/,
  );
  red('a lead role handed to the delegate', journal({ role: 'plan' }), null, /только свои роли/);
  red(
    'the session starts before the tier row',
    (() => {
      const j = journal();
      const i = j.findIndex((l) => l.kind === 'session.started');
      const k = j.findIndex((l) => l.data?.class === 'tier');
      [j[i], j[k]] = [j[k], j[i]];
      return j;
    })(),
    null,
    /раньше строки tier/,
  );
  red(
    'a returned piece that names no failed rung',
    (() => {
      const j = journal({ returned: 'гейт' });
      return j.map((l) =>
        l.kind === 'check.failed' ? { ...l, kind: 'check.noted', data: { why: 'x' } } : l,
      );
    })(),
    null,
    /ступень/,
  );
  red(
    'no ledger handed to the collector',
    journal(),
    { ...claude, ledger: null },
    /счёт экономии прочитан/,
  );
  it('after a core kill the order is judged per step: another step re-judged in between, no new session (reattach)', () => {
    const j = journal();
    const k = j.findIndex((l) => l.data?.class === 'tier');
    const foreign = {
      seq: 900,
      kind: 'decision',
      stepId: 'other-step',
      data: {
        class: 'tier',
        output: { adapter: 'claude', route: 'cli-login:claude', delegated: false },
      },
    };
    const replayed = [
      ...j.slice(0, k + 1),
      foreign,
      ...j.slice(k + 1).filter((l) => l.kind !== 'session.started'),
    ];
    const b = d.delegationBlockOf(replayed, claude);
    assert.equal(b.rows.find((r) => r.what.startsWith('решение записано')).ok, true);
  });
  it('red: a delegate row whose step never gets a tier row, and one with no step at all', () => {
    const noTier = journal().filter((l) => l.data?.class !== 'tier');
    assert.equal(
      d.delegationBlockOf(noTier, claude).rows.find((r) => r.what.startsWith('решение записано'))
        .ok,
      false,
    );
    const noStep = journal().map((l) =>
      l.data?.class === 'delegate' ? { ...l, stepId: undefined } : l,
    );
    assert.equal(
      d.delegationBlockOf(noStep, claude).rows.find((r) => r.what.startsWith('решение записано'))
        .ok,
      false,
    );
  });
  it('a returned piece names its rung from the (L2) mark and is green', () => {
    const b = d.delegationBlockOf(journal({ returned: 'гейт' }), claude);
    assert.equal(b.pieces[0].returned, true);
    assert.equal(b.pieces[0].failedRung.rung, 'L2');
    assert.equal(b.passed, true, JSON.stringify(b.rows.filter((r) => !r.ok)));
  });
  it('an offline-route piece that cost window tokens is red (fake ledger)', () => {
    const fake = {
      ledgerPiecesOf: () => [
        {
          unitId: 'u1',
          route: 'claude/local:own/m',
          delegateCost: 7,
          redoCost: 0,
          reviewCost: 0,
          returned: false,
        },
      ],
      savingLedger: (p) => ({
        pieces: p.map((x) => ({ unitId: x.unitId, saving: 1 })),
        total: 1,
        lines: [],
      }),
    };
    const b = d.delegationBlockOf(journal(), { ...claude, ledger: fake });
    assert.equal(b.passed, false);
    assert.match(b.rows.filter((r) => !r.ok)[0].what, /счёт экономии/);
  });
  it('a negative cost and a missing piece are red (fake ledger)', () => {
    const mk = (pieces) => ({
      ledgerPiecesOf: () => pieces,
      savingLedger: () => ({ pieces: [], total: 0, lines: [] }),
    });
    const piece = {
      unitId: 'u1',
      route: 'claude/cli/m',
      delegateCost: 1,
      redoCost: -1,
      reviewCost: 0,
      returned: false,
    };
    assert.equal(d.delegationBlockOf(journal(), { ...claude, ledger: mk([piece]) }).passed, false);
    assert.equal(d.delegationBlockOf(journal(), { ...claude, ledger: mk([]) }).passed, false);
  });
  it('a real plan that gave no mechanical piece is "not measured", not red', () => {
    const noPiece = journal().filter((l) => l.data?.class !== 'tier');
    const b = d.delegationBlockOf(noPiece, { ...claude, real: true });
    const row = b.rows.find((r) => r.what.startsWith('кусок отдан'));
    assert.equal(row.ok, false);
    assert.equal(row.measured, false);
    // а в сухом прогоне та же пустота — красная
    assert.equal(d.delegationBlockOf(noPiece, claude).passed, false);
  });
});

describe('handoffBlockOf', () => {
  const run = (lines, o = {}) =>
    d.handoffBlockOf(lines, { forced, diffPaths: DIFF, requested: true, ...o });
  it('green: B after A, A done first, disjoint paths, the diff carries both', () => {
    const b = run(partsJournal());
    assert.equal(b.passed, true, JSON.stringify(b.rows.filter((r) => !r.ok)));
    assert.equal(b.consumed, true);
    assert.equal(b.pairs.length, 1);
  });
  it('red: the edit never applied', () =>
    assert.equal(
      run(partsJournal(), { forced: { applied: false, reason: 'edit-split: rejected' } }).passed,
      false,
    ));
  it('red: no unit has an `after` (the split stayed flat)', () =>
    assert.equal(
      run(
        partsJournal().map((l) =>
          l.kind === 'unit.created' ? { ...l, data: { ...l.data, after: [] } } : l,
        ),
      ).passed,
      false,
    ));
  it('red: A has not finished before B starts', () => {
    const b = run(partsJournal({ aDone: false }));
    assert.equal(b.consumed, false);
    assert.equal(b.passed, false);
  });
  it('red: A finished only AFTER B had started its work (done is not enough, the order decides)', () => {
    const base = partsJournal();
    const endA = base.findIndex((l) => l.kind === 'step.ended' && l.data.stepId === 'sa');
    const startB = base.findIndex((l) => l.kind === 'step.started' && l.data.stepId === 'sb');
    assert.ok(endA >= 0 && endA < startB, 'the fixture starts green');
    const late = base.filter((_, i) => i !== endA);
    late.splice(startB, 0, base[endA]); // A ends right after B's work step started
    const b = run(late);
    assert.equal(b.pairs[0].aDoneBeforeB, false);
    assert.equal(b.consumed, false);
    assert.match(
      b.rows.find((r) => r.what.startsWith('часть B взяла')).detail,
      /A не кончила раньше B/,
    );
  });
  it('red: one of two B parts is missing from the final diff although the other pair is in it', () => {
    const lines = [
      ...partsJournal(),
      {
        seq: 100,
        kind: 'unit.created',
        data: { unitId: 'c', name: 'cli', ownedPaths: ['apps/cli/c.ts'], after: ['a'] },
      },
      {
        seq: 101,
        kind: 'step.started',
        data: { stepId: 'sc', unitId: 'c', stepKind: 'work', stepDefId: 'work', round: 1 },
      },
    ];
    const green = run(lines, { diffPaths: [...DIFF, 'apps/cli/c.ts'] });
    assert.equal(green.pairs.length, 2);
    assert.equal(green.consumed, true, 'both pairs are in the diff: green');
    const red = run(lines, { diffPaths: DIFF }); // pair a→b is in the diff, a→c is not
    assert.deepEqual(
      red.pairs.map((p) => p.diffHasBoth),
      [true, false],
    );
    assert.equal(red.consumed, false);
    assert.match(
      red.rows.find((r) => r.what.startsWith('часть B взяла')).detail,
      /cli: в диффе нет путей обеих/,
    );
  });
  it('red: overlapping paths', () =>
    assert.equal(
      run(partsJournal({ paths: [['packages/lib/a.ts'], ['packages/lib/a.ts']] })).consumed,
      false,
    ));
  it('red: the final diff lacks the path of one part', () => {
    assert.equal(run(partsJournal(), { diffPaths: ['packages/lib/a.ts'] }).consumed, false);
    assert.equal(run(partsJournal(), { diffPaths: ['apps/web/b.ts'] }).consumed, false);
  });
  it('a real plan whose split needs no edit is "not measured"; a dry run or a rejected edit stays red', () => {
    const flat = [
      {
        kind: 'unit.created',
        data: { unitId: 'u', name: 'estimate', ownedPaths: ['**'], after: [] },
      },
    ];
    const notNeeded = { applied: false, notNeeded: true, reason: 'всё в одном пакете' };
    const real = run(flat, { forced: notNeeded, real: true });
    assert.equal(real.passed, true);
    assert.equal(
      real.rows.every((r) => r.measured === false),
      true,
    );
    assert.equal(run(flat, { forced: notNeeded, real: false }).passed, false);
    assert.equal(
      run(flat, { forced: { applied: false, reason: 'edit-split: rejected' }, real: true }).passed,
      false,
    );
    // правка не нужна, но связанные части всё же есть — связки судятся как обычно, а пункт правки —
    // «не измерено» (F-88: прежде он краснел при зелёной передаче)
    const natural = run(partsJournal(), { forced: notNeeded, real: true });
    assert.deepEqual(
      natural.rows.filter((r) => r.measured === false).map((r) => r.what),
      ['правка деления: вызывающие вынесены в часть после подписи'],
    );
    assert.equal(natural.passed, true, JSON.stringify(natural.rows.filter((r) => !r.ok)));
  });
  it('a unit without own paths (integration) is not judged by the diff, but a diff with no pair seen is red', () => {
    const withIntegration = [
      ...partsJournal(),
      {
        kind: 'unit.created',
        data: { unitId: 'u-int', name: 'integration', ownedPaths: [], after: ['a'] },
      },
      {
        kind: 'step.started',
        data: { stepId: 'si', unitId: 'u-int', stepKind: 'work', stepDefId: 'work', round: 1 },
      },
    ];
    const ok = run(withIntegration);
    assert.equal(ok.consumed, true, JSON.stringify(ok.rows.filter((r) => !r.ok)));
    assert.equal(ok.pairs.find((p) => p.b.name === 'integration').diffHasBoth, null);
    // единственная связка — со сборкой: дифф не судился ни по одной, это не зелёное
    const onlyIntegration = withIntegration.map((l) =>
      l.kind === 'unit.created' && l.data.unitId !== 'u-int'
        ? { ...l, data: { ...l.data, after: [] } }
        : l,
    );
    assert.equal(run(onlyIntegration).consumed, false);
  });
  it('a star path matches by its literal prefix', () =>
    assert.equal(
      run(partsJournal({ paths: [['packages/lib/**'], ['apps/web/*']] }), {
        diffPaths: ['packages/lib/x/y.ts', 'apps/web/q.ts'],
      }).consumed,
      true,
    ));
  it('unknown diff (no final.diff): the row is "not measured", never green (F-87)', () => {
    const b = run(partsJournal(), { diffPaths: null });
    assert.equal(b.consumed, false);
    const row = b.rows.find((r) => r.what.startsWith('часть B взяла'));
    assert.equal(row.measured, false);
    assert.match(row.detail, /итогового диффа нет/);
    assert.equal(b.passed, true, 'not measured does not redden the block');
    // …но порядок и пересечение путей судятся и без диффа: порча остаётся красной
    const broken = run(partsJournal({ aDone: false }), { diffPaths: null });
    const brokenRow = broken.rows.find((r) => r.what.startsWith('часть B взяла'));
    assert.equal(brokenRow.measured, undefined);
    assert.equal(broken.passed, false);
  });
});

describe('partsBlockOf', () => {
  it('green: every session names its CLI and route', () => {
    const b = d.partsBlockOf(partsJournal(), {});
    assert.equal(b.passed, true);
    assert.deepEqual(b.clis.sort(), ['claude', 'qwen']);
    assert.equal(b.units.length, 2);
  });
  it('red: a session without a CLI or a route; no sessions at all', () => {
    const noAdapter = partsJournal().map((l) =>
      l.kind === 'session.started' ? { ...l, data: { ...l.data, adapter: null } } : l,
    );
    assert.equal(d.partsBlockOf(noAdapter, {}).passed, false);
    const noRoute = partsJournal().map((l) =>
      l.kind === 'session.started' ? { ...l, data: { ...l.data, route: {} } } : l,
    );
    assert.equal(d.partsBlockOf(noRoute, {}).passed, false);
    assert.equal(d.partsBlockOf([], {}).passed, false);
  });
  it('qwen-local demands both CLIs in the task', () => {
    assert.equal(d.partsBlockOf(partsJournal(), { delegate: 'qwen-local' }).passed, true);
    const onlyClaude = partsJournal().filter(
      (l) => !(l.kind === 'session.started' && l.data.adapter === 'qwen'),
    );
    assert.equal(d.partsBlockOf(onlyClaude, { delegate: 'qwen-local' }).passed, false);
    assert.equal(d.partsBlockOf(onlyClaude, { delegate: 'claude-local' }).passed, true);
  });
});

describe('proofBlocksOf and forcedFactsOf', () => {
  it('blocks follow the flags', () => {
    const o = { real: false, ledger, topEstimate: () => 1, forced, diffPaths: DIFF };
    assert.deepEqual(
      Object.keys(
        d.proofBlocksOf(journal(), {
          ...o,
          flags: { delegate: 'claude-local', forceHandoff: false },
        }),
      ),
      ['delegation', 'parts'],
    );
    assert.deepEqual(
      Object.keys(
        d.proofBlocksOf(partsJournal(), { ...o, flags: { delegate: null, forceHandoff: true } }),
      ),
      ['handoff', 'parts'],
    );
    assert.deepEqual(
      Object.keys(
        d.proofBlocksOf(partsJournal(), {
          ...o,
          flags: { delegate: 'qwen-local', forceHandoff: true },
        }),
      ),
      ['delegation', 'handoff', 'parts'],
    );
    assert.deepEqual(
      d.proofBlocksOf(partsJournal(), { ...o, flags: { delegate: null, forceHandoff: false } }),
      {},
    );
  });
  it('forced facts come from the policy log', () => {
    assert.deepEqual(
      d.forcedFactsOf([
        { act: 'edit-split', status: 'applied', handoff: { from: 'a', to: 'b', callers: ['x'] } },
      ]),
      { applied: true, status: 'applied', from: 'a', to: 'b', callers: ['x'] },
    );
    const rejected = d.forcedFactsOf([{ act: 'edit-split', status: 'rejected' }]);
    assert.equal(rejected.applied, false);
    assert.match(rejected.reason, /rejected/);
    assert.match(
      d.forcedFactsOf([{ act: 'handoff-not-needed', why: 'уже врозь' }]).reason,
      /уже врозь/,
    );
    assert.equal(d.forcedFactsOf([{ act: 'handoff-not-needed', why: 'x' }]).notNeeded, true);
    assert.equal(d.forcedFactsOf([]).notNeeded, undefined);
    assert.equal(d.forcedFactsOf(undefined).applied, false);
  });
  it('diffPathsOf reads the paths from a unified diff', () =>
    assert.deepEqual(
      d.diffPathsOf('diff --git a/x/y.ts b/x/y.ts\n--- a\n+++ b\ndiff --git a/z b/z\n'),
      ['x/y.ts', 'z'],
    ));
});

// ── суд готового run.json ─────────────────────────────────────────────────────────────────────

function greenRun(flags = { delegate: 'qwen-local', forceHandoff: true }) {
  const lines = [
    ...partsJournal(),
    ...journal({ adapter: 'qwen' }).map((l) => ({ ...l, seq: l.seq + 100 })),
  ];
  const run = { flags };
  Object.assign(
    run,
    d.proofBlocksOf(lines, {
      flags,
      real: false,
      ledger,
      topEstimate: () => 5,
      forced,
      diffPaths: DIFF,
    }),
  );
  return run;
}

describe('verifyRun', () => {
  it('green run.json with all three blocks', () => {
    const v = d.verifyRun(greenRun());
    assert.equal(v.passed, true, JSON.stringify(v.rows.filter((r) => !r.ok)));
    assert.deepEqual([...new Set(v.rows.map((r) => r.block))], ['delegation', 'handoff', 'parts']);
  });
  it('a run with no stage-18 flags and no blocks has nothing to judge and passes', () =>
    assert.deepEqual(d.verifyRun({ flags: {} }), { rows: [], passed: true }));
  for (const block of ['delegation', 'handoff', 'parts'])
    describe(`sabotage of block ${block}`, () => {
      const mutate = (fn) => {
        const run = greenRun();
        fn(run[block], run);
        return d.verifyRun(run);
      };
      it('block removed', () => assert.equal(mutate((_, run) => delete run[block]).passed, false));
      it('rows emptied', () => assert.equal(mutate((b) => (b.rows = [])).passed, false));
      it('a row turned red', () =>
        assert.equal(mutate((b) => (b.rows[0].ok = false)).passed, false));
      it('a row turned red and `passed` rewritten to true (the mismatch is caught)', () =>
        assert.equal(mutate((b) => ((b.rows[0].ok = false), (b.passed = true))).passed, false));
      it('`passed` flipped with every row green', () =>
        assert.equal(mutate((b) => (b.passed = false)).passed, false));
      // Стирается флаг ИМЕННО этого блока (F-463): красным становится он один, а не все блоки разом.
      // Блок `parts` назван любым из двух флагов — его не стереть отдельно, стираются оба.
      const erased = {
        delegation: { delegate: null, forceHandoff: true },
        handoff: { delegate: 'qwen-local', forceHandoff: false },
        parts: {},
      };
      it('flag erased but the block stays', () => {
        const v = mutate((_, run) => (run.flags = erased[block]));
        assert.equal(v.passed, false);
        const red = v.rows.filter((r) => !r.ok && r.measured !== false);
        assert.ok(red.some((r) => r.block === block && /флага нет/.test(r.detail)));
        if (block !== 'parts') assert.deepEqual([...new Set(red.map((r) => r.block))], [block]);
      });
    });
  it('a "not measured" row does not redden the block', () => {
    const run = greenRun();
    run.delegation.rows[1] = { ...run.delegation.rows[1], ok: false, measured: false };
    assert.equal(d.verifyRun(run).passed, true);
  });
  it('specific breakages: handoff not consumed, a part without a CLI, a ledger cost on the offline route', () => {
    const lines = [...partsJournal({ aDone: false })];
    const flags = { delegate: null, forceHandoff: true };
    const run = {
      flags,
      ...d.proofBlocksOf(lines, {
        flags,
        real: false,
        ledger: null,
        topEstimate: null,
        forced,
        diffPaths: DIFF,
      }),
    };
    assert.equal(d.verifyRun(run).passed, false);
    const noCli = {
      flags,
      ...d.proofBlocksOf(
        partsJournal().map((l) =>
          l.kind === 'session.started' ? { ...l, data: { ...l.data, adapter: null } } : l,
        ),
        { flags, real: false, ledger: null, topEstimate: null, forced, diffPaths: DIFF },
      ),
    };
    assert.equal(d.verifyRun(noCli).passed, false);
  });
  it('rowLine marks ✓ ✗ and ○', () => {
    assert.match(d.rowLine({ ok: true, what: 'w', block: 'b' }), /✓ b: w/);
    assert.match(d.rowLine({ ok: false, what: 'w', detail: 'x' }), /✗ w — x/);
    assert.match(d.rowLine({ ok: true, measured: false, what: 'w' }), /○ w/);
  });
});

describe('CLI verify', () => {
  const cli = (args) =>
    spawnSync(process.execPath, [join(REPO, 'tools/qa/proof/delegation.mjs'), ...args], {
      encoding: 'utf8',
    });
  // run.json сборщика всегда несёт `version: 1` (F-173): без неё файл — не run.json.
  const write = (run) => {
    const file = join(temp(), 'run.json');
    writeFileSync(file, JSON.stringify({ version: 1, ...run }));
    return file;
  };
  it('exit 0 on a green run.json', () =>
    assert.equal(cli(['verify', write(greenRun())]).status, 0));
  for (const block of ['delegation', 'handoff', 'parts'])
    it(`exit 1 when the ${block} block is broken`, () => {
      const run = greenRun();
      run[block].rows[0].ok = false;
      const got = cli(['verify', write(run)]);
      assert.equal(got.status, 1);
      assert.match(got.stdout, new RegExp(`✗ ${block}:`));
    });
  it('exit 2 on a missing file and on bad usage', () => {
    assert.equal(cli(['verify', join(temp(), 'none.json')]).status, 2);
    assert.equal(cli([]).status, 2);
  });
  it('a run.json with no stage-18 blocks says there is nothing to judge', () => {
    const got = cli(['verify', write({ flags: {} })]);
    assert.equal(got.status, 0);
    assert.match(got.stdout, /судить нечего/);
  });
});

describe('journalLinesOf', () => {
  it('reads the task journal and then the children by directory order', () => {
    const dir = temp();
    mkdirSync(join(dir, 'task'));
    mkdirSync(join(dir, 'children', 'b'), { recursive: true });
    mkdirSync(join(dir, 'children', 'a'), { recursive: true });
    writeFileSync(join(dir, 'task', 'journal.jsonl'), '{"n":1}\n{"n":2}\n');
    writeFileSync(join(dir, 'children', 'b', 'journal.jsonl'), '{"n":4}\n');
    writeFileSync(join(dir, 'children', 'a', 'journal.jsonl'), '{"n":3}\n');
    assert.deepEqual(
      d.journalLinesOf(dir).map((l) => l.n),
      [1, 2, 3, 4],
    );
    assert.deepEqual(d.journalLinesOf(join(dir, 'nowhere')), []);
  });
});

// ── цена верха на кусок из вида задачи ядра ───────────────────────────────────────────────────

describe('topEstimateOf: the top price of a delegated piece comes from the core task view', () => {
  const { delegationViewOf } = viewModule;
  const usage = (sessionId, input, output) => ({
    kind: 'turn.usage',
    data: { sessionId, routeId: 'cli-login:claude', input, output, cacheRead: 0, cacheWrite: 0 },
  });
  /** Собственный шаг D другой единицы: по его расходу вид оценивает верх принятого куска. */
  const own = (seq0) => [
    {
      seq: seq0,
      kind: 'step.started',
      data: { stepId: 's9', unitId: 'u9', stepKind: 'work', stepDefId: 'work', round: 1 },
    },
    {
      seq: seq0 + 1,
      kind: 'session.started',
      data: { sessionId: 'x9', stepId: 's9', adapter: 'claude', route: { id: 'cli-login:claude' } },
    },
    { seq: seq0 + 2, ...usage('x9', 300, 500) },
  ];
  const deps = { ledger, viewOf: delegationViewOf };

  it('a returned piece: the top is the measured redo, equal to what the view prices it at', () => {
    const lines = journal({ returned: 'L2', extra: [{ seq: 90, ...usage('x2', 1000, 500) }] });
    const top = d.topEstimateOf(lines, deps);
    assert.equal(typeof top, 'function');
    assert.equal(top('u1'), 1500);
    const b = d.delegationBlockOf(lines, { ...claude, topEstimate: top });
    assert.equal(b.ledger.topEstimateKnown, true);
    assert.equal(b.ledger.total, delegationViewOf(lines, d.isOfflineRoute).saving.total);
  });
  it('an accepted piece is priced by the average own work step of D', () => {
    const lines = journal({ extra: own(80) });
    const top = d.topEstimateOf(lines, deps);
    assert.equal(top('u1'), 800);
    assert.equal(d.delegationBlockOf(lines, { ...claude, topEstimate: top }).ledger.total, 800);
  });
  it('a piece the view could not price leaves no function, so no partial total', () => {
    const lines = journal();
    const view = delegationViewOf(lines, d.isOfflineRoute);
    assert.equal(view.saving.unpriced, 1);
    // why topEstimateOf needs no `unpriced` or count check of its own: the view lists only priced pieces,
    // so an unpriced one is absent from it and the `shown` lookup refuses
    assert.equal(view.saving.pieces.length, 0);
    assert.equal(ledger.ledgerPiecesOf(lines, () => 0, d.isOfflineRoute).length, 1);
    assert.equal(d.topEstimateOf(lines, deps), null);
  });
  it('no ledger or no view function, or no delegated piece: null', () => {
    const lines = journal({ extra: own(80) });
    assert.equal(d.topEstimateOf(lines, { ledger: null, viewOf: delegationViewOf }), null);
    assert.equal(d.topEstimateOf(lines, { ledger, viewOf: null }), null);
    assert.equal(d.topEstimateOf([], deps), null);
  });
});

// ── строки своей модели у делегата ────────────────────────────────────────────────────────────

describe('local rows in delegate mode', () => {
  const usage = (routeId, out = 5) => ({
    kind: 'turn.usage',
    data: { routeId, sessionId: 's', output: out, input: 1, cacheRead: 0, cacheWrite: 0 },
  });
  it('routeCoverage with `only` ignores the lead turns on other routes', () => {
    const lines = [usage('local:own'), usage('cli-login:claude')];
    assert.equal(routeCoverage(lines).ok, false);
    const only = routeCoverage(lines, undefined, { only: true });
    assert.equal(only.empty, 0);
    assert.equal(only.ok, true);
  });
  const facts = (over = {}) => ({
    mode: 'fake',
    frontPort: 1111,
    front: { port: 1111, listening: true },
    coverage: { ok: true, turns: 1, empty: 0, detail: 'x' },
    trapRequests: 3,
    release: { ok: true, detail: 'r', servers: [{ port: 2222 }], loads: 1 },
    left: { ok: true, detail: 'l' },
    vram: { ok: true, detail: 'v' },
    ctx: { ok: true, detail: 'c' },
    slots: { ok: true, detail: 's' },
    feed: { ok: true, detail: 'f' },
    ...over,
  });
  it('the delegate rows replace "whole task" and the CLI trap; a trap hit does not redden', () => {
    const rows = localRows(facts(), { delegated: true });
    assert.equal(
      rows.some((r) => r.what === 'вся задача на local:own'),
      false,
    );
    assert.equal(
      rows.some((r) => r.what === 'мимо local:own запросов нет'),
      false,
    );
    assert.equal(rows.find((r) => r.what.startsWith('каждый ход делегата')).ok, true);
    // Строка с ходом на своей модели — зелёная, а все остальные строки не краснеют от ловушки (F-464).
    for (const r of localRows(facts({ trapRequests: 3 }), { delegated: true, pieces: 1 }))
      assert.equal(r.ok, true, r.what);
  });
  it('a delegate turn that got no model answer is red', () => {
    const rows = localRows(
      facts({ coverage: { ok: false, turns: 1, empty: 1, detail: 'пустой ход' } }),
      { delegated: true },
    );
    assert.equal(rows.find((r) => r.what.startsWith('каждый ход делегата')).ok, false);
  });
  const noServer = { front: null, release: { ok: false, detail: '', servers: [], loads: 0 } };
  const noTurns = { ok: false, turns: 0, empty: 0, detail: 'в журнале нет ни одного хода' };
  it('no piece was delegated and no server started: not measured, never red', () => {
    const rows = localRows(facts({ ...noServer, coverage: noTurns }), {
      delegated: true,
      pieces: 0,
    });
    for (const what of ['порты свободные', 'ядро освободило модель', 'каждый ход делегата']) {
      const row = rows.find((r) => r.what.startsWith(what));
      assert.equal(row.ok, true, what);
      assert.equal(row.measured, false, what);
    }
  });
  it('F-112/F-92: a piece WAS delegated but its model server never started: red, with the true cause', () => {
    const rows = localRows(facts({ ...noServer, coverage: noTurns }), {
      delegated: true,
      pieces: 1,
    });
    for (const what of ['порты свободные', 'ядро освободило модель', 'каждый ход делегата']) {
      const row = rows.find((r) => r.what.startsWith(what));
      assert.equal(row.ok, false, what);
      assert.notEqual(row.measured, false, what);
      assert.doesNotMatch(row.detail ?? '', /кусок не отдан/, what);
    }
  });
  it('F-93: server up and loaded but zero turns on local:own is red, not "every turn answered"', () => {
    const rows = localRows(facts({ coverage: noTurns }), { delegated: true, pieces: 1 });
    const row = rows.find((r) => r.what.startsWith('каждый ход делегата'));
    assert.equal(row.ok, false);
    assert.notEqual(row.measured, false);
  });
  it('F-113: the same zero-turn facts are red when the piece count is unknown too', () => {
    const rows = localRows(facts({ coverage: noTurns }), { delegated: true });
    assert.equal(rows.find((r) => r.what.startsWith('каждый ход делегата')).ok, false);
  });
  it('without the delegate flag the same facts stay as strict as before', () => {
    const rows = localRows(
      facts({ front: null, release: { ok: false, detail: '', servers: [], loads: 0 } }),
    );
    assert.equal(rows[0].ok, false);
    assert.equal(rows.find((r) => r.what === 'мимо local:own запросов нет').ok, false);
  });
});

// ── ревью s18: проход фикс-цикла (F-85…F-459) ──────────────────────────────────────────────────

const { matchesGlob } = await import(
  pathToFileURL(join(REPO, 'apps/core/src/lib/glob/glob.ts')).href
);

describe('F-85: the return cause is looked up in its own journal', () => {
  const jl = (rows) => `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;
  it('a child journal cause is not resolved against the task journal by a foreign seq', () => {
    const dir = temp();
    mkdirSync(join(dir, 'task'));
    mkdirSync(join(dir, 'children', 'k1'), { recursive: true });
    // У журнала задачи на месте seq 6 — ход (`turn.usage`), у журнала ребёнка — провал проверки L1.
    writeFileSync(
      join(dir, 'task', 'journal.jsonl'),
      jl([1, 2, 3, 4, 5, 6].map((seq) => ({ seq, kind: 'turn.usage', data: {} }))),
    );
    const own = [
      {
        seq: 1,
        kind: 'unit.created',
        data: { unitId: 'u1', name: 'lib', ownedPaths: [], after: [] },
      },
      {
        seq: 2,
        kind: 'step.started',
        data: { stepId: 's1', unitId: 'u1', stepKind: 'work', stepDefId: 'work', round: 1 },
      },
      {
        seq: 3,
        kind: 'decision',
        unitId: 'u1',
        stepId: 's1',
        data: { class: 'tier', output: { adapter: 'claude', route: 'local:own', delegated: true } },
      },
      { seq: 4, kind: 'session.started', data: { stepId: 's1', adapter: 'claude' } },
      { seq: 5, kind: 'step.ended', data: { stepId: 's1', outcome: 'failed' } },
      { seq: 6, kind: 'check.finished', data: { ok: false } },
      {
        seq: 7,
        kind: 'step.started',
        data: { stepId: 's2', unitId: 'u1', stepKind: 'work', stepDefId: 'work', round: 2 },
      },
      {
        seq: 8,
        kind: 'decision',
        unitId: 'u1',
        stepId: 's2',
        data: {
          class: 'tier',
          output: {
            adapter: 'claude',
            route: 'cli-login:claude',
            delegated: false,
            cause: { stepId: 's1', seq: 6, why: 'delegated-failure' },
          },
        },
      },
    ];
    writeFileSync(join(dir, 'children', 'k1', 'journal.jsonl'), jl(own));
    const pieces = d.delegatedPiecesOf(d.journalLinesOf(dir));
    assert.equal(pieces.length, 1);
    assert.equal(pieces[0].failedRung.causeKind, 'check.finished');
    assert.equal(pieces[0].failedRung.rung, 'L1');
  });
});

describe('F-86 / F-453: own paths are masks of the core, not strings', () => {
  const pair = (pa, pb, diff = DIFF) =>
    d.handoffBlockOf(partsJournal({ paths: [pa, pb] }), {
      forced,
      diffPaths: diff,
      requested: true,
      real: false,
    });
  it('nested masks overlap, sibling masks and different file names do not', () => {
    assert.equal(pair(['src/**'], ['src/a/**']).pairs[0].disjoint, false);
    assert.equal(pair(['src'], ['src/a.ts']).pairs[0].disjoint, false);
    assert.equal(pair(['src/a/**'], ['src/b/**']).pairs[0].disjoint, true);
    assert.equal(pair(['**/a.ts'], ['**/b.ts']).pairs[0].disjoint, true);
    assert.equal(pair(['packages/lib/a.ts'], ['apps/web/b.ts']).pairs[0].disjoint, true);
    const bad = pair(['src/**'], ['src/a/**']);
    assert.equal(bad.consumed, false);
    assert.match(bad.rows.at(-1).detail, /пути пересекаются/);
  });
  it('the diff is matched by the core glob: a directory covers its files, a star stays in one name', () => {
    assert.equal(pair(['packages/lib'], ['apps/web']).pairs[0].diffHasBoth, true);
    assert.equal(pair(['packages/lib/**'], ['apps/**/*.ts']).pairs[0].diffHasBoth, true);
    // `apps/*.ts` не доходит до `apps/web/b.ts` — раньше литеральный префикс `apps/` его засчитывал
    assert.equal(pair(['packages/lib/**'], ['apps/*.ts']).pairs[0].diffHasBoth, false);
  });
  it('rootedGlobRe agrees with the core glob (rooted mode) on a sample of masks and paths', () => {
    const globs = [
      'src',
      'src/',
      '/src',
      'src/**',
      'src/*',
      'src/*.ts',
      '**/a.ts',
      'src/**/a.ts',
      'a?c',
      'a[bc]d',
      'a[!b]d',
      '**',
      'apps/*/b.ts',
      'x.y',
      'a+b',
      'a(b)',
      './src/a',
      'a[b',
    ];
    const paths = [
      'src',
      'src/a.ts',
      'src/a/b.ts',
      'src/a/a.ts',
      'a.ts',
      'x/a.ts',
      'abc',
      'abd',
      'acd',
      'a/c',
      'apps/web/b.ts',
      'apps/b.ts',
      'xzy',
      'x.y',
      'a+b',
      'aab',
      'a(b)',
      'a[b',
      'pkg/src/a',
    ];
    for (const g of globs)
      for (const p of paths)
        assert.equal(d.rootedGlobRe(g).test(p), matchesGlob(p, g, false, 'rooted'), `${g} vs ${p}`);
  });
});

describe('F-89: parts rows when the plan kept every piece on the lead', () => {
  const kept = () =>
    journal({ adapter: 'claude' }).map((l) =>
      l.kind === 'decision'
        ? {
            ...l,
            data: {
              ...l.data,
              output: { ...l.data.output, delegated: false, verdict: 'keep' },
            },
          }
        : l,
    );
  const verdictOf = (lines, o) => {
    const flags = { delegate: 'qwen-local', forceHandoff: false };
    const blocks = d.proofBlocksOf(lines, {
      flags,
      ledger,
      topEstimate: () => 500,
      forced: null,
      diffPaths: null,
      ...o,
    });
    return { blocks, verify: d.verifyRun({ flags, ...blocks }) };
  };
  it('real run, nothing delegated: the two-CLI row is "not measured", the block holds', () => {
    const { blocks } = verdictOf(kept(), { real: true });
    const row = blocks.parts.rows.find((r) => r.what.startsWith('части на разных CLI'));
    assert.equal(row.measured, false);
    assert.equal(blocks.parts.passed, true);
  });
  it('a dry run and a delegated piece without the qwen session stay red', () => {
    assert.equal(verdictOf(kept(), { real: false }).blocks.parts.passed, false);
    assert.equal(
      verdictOf(journal({ adapter: 'claude' }), { real: true }).blocks.parts.passed,
      false,
    );
  });
});

describe('F-129: --delegate only on single-task roads', () => {
  const ok = {
    flags: { delegate: 'claude-local', forceHandoff: false, fusion: false },
    opts: {},
    stop: 'mr',
    kind: 'code',
  };
  it('group and inbox roads are refused, launch roads are not', () => {
    for (const road of ['group', 'queue', 'plan'])
      assert.match(d.delegationRefusal({ ...ok, road }), /только дорогами launch, backend-launch/);
    for (const road of ['launch', 'backend-launch', undefined])
      assert.equal(d.delegationRefusal({ ...ok, road }), null);
  });
});

describe('F-454: --force-handoff has the same conflicts as --delegate', () => {
  const only = {
    flags: { delegate: null, forceHandoff: true, fusion: false },
    stop: 'mr',
    kind: 'code',
  };
  for (const [name, opts, re] of [
    ['--local-own', { localOwn: true }, /--force-handoff не идёт с --local-own/],
    ['--mech-ceiling', { mechCeiling: true }, /--mech-ceiling/],
    ['--preset solo', { preset: 'solo' }, /--preset solo/],
    ['--repo-task', { 'repo-task': 'x' }, /--repo-task/],
    ['--sabotage', { sabotage: 'a' }, /--sabotage/],
  ])
    it(`refuses ${name}`, () => assert.match(d.delegationRefusal({ ...only, opts }), re));
  it('together with --delegate and clean flags it is allowed', () =>
    assert.equal(
      d.delegationRefusal({
        ...only,
        flags: { ...only.flags, delegate: 'claude-local' },
        opts: {},
      }),
      null,
    ));
});

describe('F-130 / F-131 / F-145 / F-455 / F-456 / F-457 / F-458 / F-459 / F-95', () => {
  it('F-130: a redo of A after B started means B did not take the final A (pinned)', () => {
    const redo = [
      ...partsJournal(),
      {
        kind: 'step.started',
        data: { stepId: 'sa2', unitId: 'a', stepKind: 'work', stepDefId: 'work', round: 2 },
      },
      { kind: 'step.ended', data: { stepId: 'sa2', outcome: 'done' } },
    ];
    const b = d.handoffBlockOf(redo, { forced, diffPaths: DIFF, requested: true, real: false });
    assert.equal(b.pairs[0].aDoneBeforeB, false);
    assert.equal(b.consumed, false);
  });

  it('F-131: a torn last line is skipped, a broken middle line is a named error', () => {
    const dir = temp();
    mkdirSync(join(dir, 'task'));
    const file = join(dir, 'task', 'journal.jsonl');
    writeFileSync(file, '{"n":1}\n{"n"');
    assert.deepEqual(
      d.journalLinesOf(dir).map((l) => l.n),
      [1],
    );
    writeFileSync(file, '{"n":1}\n{"n"\n{"n":3}\n');
    assert.throws(() => d.journalLinesOf(dir), /строка 2 не разобрана/);
  });

  it('F-145: names from the prototype are not a delegate choice', () => {
    for (const v of ['constructor', '__proto__', 'toString', 'hasOwnProperty'])
      assert.match(d.extractDelegationFlags(['--delegate', v]).refused ?? '', /нужно/, v);
    assert.throws(
      () => d.delegationOverlay({ delegate: 'constructor', localOverlay: {} }),
      /неизвестен/,
    );
  });

  it('F-455 / F-109 / F-110: the edit keeps the repo of every unit, units come in the real view shape', async () => {
    const { JOURNAL_DATA_V1 } = await import(
      pathToFileURL(join(REPO, 'packages/contracts/src/core/journal-data.ts')).href
    );
    const { COMMAND_FIELDS } = await import(
      pathToFileURL(join(REPO, 'packages/contracts/src/core/commands.ts')).href
    );
    const estimate = { minutes: null, tokens: null };
    // Единицы разобраны настоящей схемой `split.proposed`: она строгая, поля `repo` у вида нет — `repoKey`.
    const proposed = JOURNAL_DATA_V1['split.proposed'].parse({
      splitId: '0190a000-0000-7000-8000-000000000001',
      stepId: null,
      by: 'plan',
      units: [
        {
          name: 'lib',
          repoKey: 'r1',
          ownedPaths: ['packages/lib/a.ts', 'apps/web/b.ts'],
          deps: [],
          contract: false,
          estimate,
        },
        {
          name: 'other',
          repoKey: 'r2',
          ownedPaths: ['tools/x.ts'],
          deps: [],
          contract: false,
          estimate,
        },
      ],
    });
    const edit = d.splitHandoffEdit(proposed.units);
    const repoOf = (name) => edit.units.find((u) => u.name === name).repo;
    assert.equal(repoOf('lib'), 'r1');
    assert.equal(repoOf('other'), 'r2');
    assert.equal(repoOf('lib-callers'), 'r1');
    // Правка проходит схему команды ядра как есть.
    const parsed = COMMAND_FIELDS['edit-split'].safeParse({
      splitId: proposed.splitId,
      units: edit.units,
    });
    assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues));
  });

  it('F-456: diff paths with spaces, renames and git-quoted names', () => {
    const text = [
      'diff --git a/dir with space/x y.ts b/dir with space/x y.ts',
      'diff --git a/old/name.ts b/new/name.ts',
      'diff --git "a/\\303\\251t\\303\\251.ts" "b/\\303\\251t\\303\\251.ts"',
      'diff --git a/plain.ts b/plain.ts',
    ].join('\n');
    assert.deepEqual(d.diffPathsOf(text), [
      'dir with space/x y.ts',
      'new/name.ts',
      'été.ts',
      'plain.ts',
    ]);
  });

  it('FP-7: a git-quoted name ending in a backslash or holding an escaped quote is read whole', () => {
    const text = [
      'diff --git "a/src/x\\\\" "b/src/x\\\\"',
      'diff --git "a/src/q\\"u.ts" "b/src/q\\"u.ts"',
      'diff --git "a/src/t\\tb.ts" "b/src/t\\tb.ts"',
      'diff --git a/plain.ts b/plain.ts',
    ].join('\n');
    assert.deepEqual(d.diffPathsOf(text), ['src/x\\', 'src/q"u.ts', 'src/t\tb.ts', 'plain.ts']);
  });

  it('F-457: only the own model route is offline', () => {
    assert.equal(d.isOfflineRoute('local:own'), true);
    assert.equal(d.isOfflineRoute('local:other'), false);
    assert.equal(d.isOfflineRoute('cli-login:claude'), false);
  });

  it('F-458: a unit.created without ownedPaths or after does not break the block', () => {
    const lines = [
      { kind: 'unit.created', data: { unitId: 'a', name: 'a' } },
      { kind: 'unit.created', data: { unitId: 'b', name: 'b', after: ['a'] } },
    ];
    assert.doesNotThrow(() =>
      d.handoffBlockOf(lines, { forced, diffPaths: DIFF, requested: true, real: false }),
    );
  });

  it('F-459: verify of a broken or non-object run.json is "not checked" (2), not a stack', () => {
    const cli = (file) =>
      spawnSync(process.execPath, [join(REPO, 'tools/qa/proof/delegation.mjs'), 'verify', file], {
        encoding: 'utf8',
      });
    for (const text of ['{broken', 'null', '[]', '7']) {
      const file = join(temp(), 'run.json');
      writeFileSync(file, text);
      const got = cli(file);
      assert.equal(got.status, 2, text);
      assert.match(got.stderr, /Не проверено/, text);
      assert.doesNotMatch(got.stderr, /at .*\.mjs/, text);
    }
  });

  it('F-95: the refusal code and reason of the core travel into the handoff row', () => {
    const log = [
      { act: 'edit-split', status: 'rejected', handoff: { from: 'lib', to: 'lib-callers' } },
      { act: 'handoff-refused', code: 'split-refused', reason: 'too many units' },
    ];
    const f = d.forcedFactsOf(log);
    assert.equal(f.applied, false);
    assert.match(f.reason, /rejected.*split-refused: too many units/);
  });

  it('F-463: a retried edit is judged by its last answer, not by the first (503) one', () => {
    const log = [
      { act: 'edit-split', status: 503, handoff: { from: 'lib', to: 'lib-callers' } },
      { act: 'handoff-retry', status: 503 },
      { act: 'edit-split', status: 'applied', handoff: { from: 'lib', to: 'lib-callers' } },
    ];
    const f = d.forcedFactsOf(log);
    assert.equal(f.applied, true);
    assert.equal(f.reason, undefined);
  });

  it('F-462: a split at the schema limit is a red edit row on a real run, not a vacuous pass', () => {
    const limit = d.forcedFactsOf([
      { act: 'handoff-not-needed', why: 'в делении уже 20 единиц', limit: true },
    ]);
    assert.equal(limit.notNeeded, false);
    assert.match(limit.reason, /20/);
    const flat = [
      { kind: 'unit.created', data: { unitId: 'a', name: 'a', ownedPaths: ['x/a.ts'], after: [] } },
    ];
    const block = d.handoffBlockOf(flat, {
      forced: limit,
      diffPaths: null,
      requested: true,
      real: true,
    });
    assert.equal(block.passed, false);
    // Правка в самом деле не нужна — прежний «не измерено» остаётся.
    const natural = d.forcedFactsOf([{ act: 'handoff-not-needed', why: 'в одном пакете' }]);
    assert.equal(natural.notNeeded, true);
  });
});

describe('wave 3: proof delegation helpers', () => {
  const header = (a, b = a) => `diff --git "a/${a}" "b/${b}"`;

  it('F-02 / F-448 / F-454: git-quoted paths decode by code points and bytes, with every escape', () => {
    const text = [
      header('src/a\\t😀.ts'),
      header('\\320\\277\\321\\200\\320\\270\\320\\262\\320\\265\\321\\202/\\321\\204.txt'),
      header('x\\r\\a\\b\\f\\vy'),
      header('dir/\\t\\360\\237\\230\\200.ts'),
      header('q\\qz'),
    ].join('\n');
    assert.deepEqual(d.diffPathsOf(text), [
      'src/a\t😀.ts',
      'привет/ф.txt',
      'x\r\x07\b\f\vy',
      'dir/\t😀.ts',
      'qqz',
    ]);
  });

  it('F-451: --force-handoff alone is refused on a road that puts many tasks', () => {
    const base = {
      flags: { delegate: null, forceHandoff: true, fusion: false },
      opts: {},
      stop: 'mr',
      kind: 'code',
    };
    for (const road of ['group', 'queue'])
      assert.match(
        d.delegationRefusal({ ...base, road }),
        /--force-handoff идёт только дорогами launch, backend-launch/,
        road,
      );
    for (const road of ['launch', 'backend-launch', undefined])
      assert.equal(d.delegationRefusal({ ...base, road }), null, String(road));
  });

  it('F-452: a part name never leaves the 200-char limit of the edit schema', async () => {
    const { COMMAND_FIELDS } = await import(
      pathToFileURL(join(REPO, 'packages/contracts/src/core/commands.ts')).href
    );
    for (const length of [191, 195, 200]) {
      const name = 'n'.repeat(length);
      const edit = d.splitHandoffEdit([
        { name, repoKey: 'r1', ownedPaths: ['packages/lib/a.ts', 'apps/web/b.ts'], deps: [] },
      ]);
      const names = edit.units.map((u) => u.name);
      assert.equal(new Set(names).size, names.length, String(length));
      assert.ok(
        names.every((n) => n.length <= 200),
        String(length),
      );
      const parsed = COMMAND_FIELDS['edit-split'].safeParse({
        splitId: '0190a000-0000-7000-8000-000000000001',
        units: edit.units.map((u) => ({ ...u, contract: false })),
      });
      assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues));
    }
  });

  it('F-453: the line number of a torn journal line counts the blank lines too', () => {
    const dir = temp();
    mkdirSync(join(dir, 'task'), { recursive: true });
    writeFileSync(join(dir, 'task', 'journal.jsonl'), '{"n":1}\n\n\n{"n"\n{"n":3}\n');
    assert.throws(() => d.journalLinesOf(dir), /строка 4 не разобрана/);
  });

  it('F-449 / F-457: pathsOverlap is right in both directions', () => {
    const no = [
      ['src/*.ts', 'src/a/*.ts'],
      ['src/a*.ts', 'src/b*.ts'],
      ['src/a/**', 'src/b/**'],
      ['src/a', 'src/ab'],
      ['**/x.ts', 'src/y.ts'],
      ['src/*.ts', 'lib/*.ts'],
      ['src/*/x.ts', 'src/*/y.ts'],
    ];
    const yes = [
      ['**/x.ts', 'src'],
      ['src/**', 'src/a/**'],
      ['src/*.ts', 'src/a.ts'],
      ['src/*.ts', 'src/a*.ts'],
      ['src', 'src/a.ts'],
      ['src/a', 'src/a'],
      ['**/*.ts', 'src/a/b.ts'],
      ['app/[id]/page.tsx', 'app/[id]/page.tsx'],
    ];
    for (const [a, b] of no) {
      assert.equal(d.pathsOverlap(a, b), false, `${a} | ${b}`);
      assert.equal(d.pathsOverlap(b, a), false, `${b} | ${a}`);
    }
    for (const [a, b] of yes) {
      assert.equal(d.pathsOverlap(a, b), true, `${a} | ${b}`);
      assert.equal(d.pathsOverlap(b, a), true, `${b} | ${a}`);
    }
  });

  it('F-450: repeated `**/` does not build a chain of nested groups', () => {
    const re = d.rootedGlobRe(`${'**/'.repeat(7)}x.ts`);
    assert.doesNotMatch(re.source, /\(\?:\.\*\/\)\?\(\?:\.\*\/\)\?/);
    const path = `${Array.from({ length: 30 }, (_, i) => `d${i}`).join('/')}/y.ts`;
    const t = Date.now();
    assert.equal(re.test(path), false);
    assert.ok(Date.now() - t < 500);
    assert.equal(re.test('a/b/x.ts'), true);
    assert.equal(re.test('x.ts'), true);
  });

  it('F-456: a mask the regex engine refuses is read literally, never thrown', () => {
    assert.doesNotThrow(() => d.rootedGlobRe('a[z-a]b'));
    assert.equal(d.rootedGlobRe('a[z-a]b').test('a[z-a]b'), true);
    assert.equal(d.rootedGlobRe('a[z-a]b').test('azb'), false);
    const lines = [
      {
        kind: 'unit.created',
        data: { unitId: 'a', name: 'a', ownedPaths: ['a[z-a]b'], after: [] },
      },
      {
        kind: 'unit.created',
        data: { unitId: 'b', name: 'b', ownedPaths: ['x.ts'], after: ['a'] },
      },
    ];
    assert.doesNotThrow(() =>
      d.handoffBlockOf(lines, { forced, diffPaths: ['a[z-a]b', 'x.ts'], requested: true }),
    );
  });

  it('F-458: a literal path with brackets finds itself in the diff', () => {
    const lines = [
      {
        kind: 'unit.created',
        data: { unitId: 'a', name: 'a', ownedPaths: ['app/[id]/page.tsx'], after: [] },
      },
      {
        kind: 'unit.created',
        data: { unitId: 'b', name: 'b', ownedPaths: ['lib/x.ts'], after: ['a'] },
      },
    ];
    const got = d.handoffBlockOf(lines, {
      forced,
      diffPaths: ['app/[id]/page.tsx', 'lib/x.ts'],
      requested: true,
    });
    assert.equal(got.pairs[0].diffHasBoth, true);
    const miss = d.handoffBlockOf(lines, { forced, diffPaths: ['lib/x.ts'], requested: true });
    assert.equal(miss.pairs[0].diffHasBoth, false);
  });

  it('F-459: a null or non-object row in a block is a red row, not a TypeError', () => {
    for (const rows of [[null], [7], ['x']]) {
      const run = {
        flags: { delegate: 'claude-local', forceHandoff: false },
        delegation: { rows, passed: false },
      };
      let got;
      assert.doesNotThrow(() => {
        got = d.verifyRun(run);
      });
      assert.equal(got.passed, false);
      assert.ok(got.rows.some((r) => !r.ok && /пункт/.test(r.what)));
    }
  });

  it('F-173: verify of an object that is not a run.json is "not checked" (2)', () => {
    const cli = (file) =>
      spawnSync(process.execPath, [join(REPO, 'tools/qa/proof/delegation.mjs'), 'verify', file], {
        encoding: 'utf8',
      });
    const write = (obj) => {
      const file = join(temp(), 'run.json');
      writeFileSync(file, JSON.stringify(obj));
      return file;
    };
    for (const obj of [{}, { name: 'pkg', version: '1.0.0' }, { version: 2, flags: {} }]) {
      const got = cli(write(obj));
      assert.equal(got.status, 2, JSON.stringify(obj));
      assert.match(got.stderr, /Не проверено.*не run\.json/, JSON.stringify(obj));
    }
    // Настоящий run.json без флагов этапа 18 — судить нечего, но это run.json: 0.
    assert.equal(cli(write({ version: 1, flags: {} })).status, 0);
    assert.equal(cli(write({ version: 1 })).status, 0);
  });
});
