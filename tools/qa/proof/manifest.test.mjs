/**
 * Заморозка и сверка эталона доказательства (этап 13, план §6) и происхождение прогона:
 *
 *   node --test tools/qa/proof/manifest.test.mjs
 *
 * Деревья — во временном каталоге; git — настоящий (временный репозиторий), не подмена.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  admissionProblems,
  baselineProblems,
  extrasProblems,
  freeze as freezeRaw,
  gitTreeDiff,
  libraryDefaultsOf,
  libraryTasks,
  manifestNotes,
  parseFreezeFlags,
  pickRunDirs,
  scrubLine,
  treeProblems,
  verify,
} from './manifest.mjs';
import { isPairedTask, parseRunFlags, runFlagsOf, runMetaOf } from './pair.mjs';
import { layerHash, workTreeSha } from './provenance.mjs';

const QA = fileURLToPath(new URL('..', import.meta.url));

const roots = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
function temp() {
  const d = mkdtempSync(join(tmpdir(), 'proof-manifest-'));
  roots.push(d);
  return d;
}
function write(path, text) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
}
const prov = (over = {}) => ({
  coreSha: 'c0ffee',
  treeSha: 'tree-1',
  dirty: false,
  dirtyPaths: 0,
  claudeVersion: '2.1.322',
  userLayer: { sha256: 'layer', files: 3 },
  ...over,
});
/** Умолчания задач библиотеки фикстуры: дорога launch, бюджет 30 мин → прогон 60, ожидание 20. */
const LIB_TASK = { entry: 'launch', budget: { minutes: 30 } };
const RUN_PARAMS = { road: 'launch', minutes: 60, waitMinutes: 20 };
/** Блок `flags` настоящего прогона на умолчаниях задачи, как его пишет proof-run (`runFlagsOf`). */
const realFlags = (opts = {}, params = {}) =>
  runFlagsOf({ dry: false, preset: 'lead', ...opts }, { ...RUN_PARAMS, ...params });
/** Настоящий прогон, как его пишет proof-run: `mode: real`, пресет и дорога, блок `flags`. */
const REAL = { mode: 'real', preset: 'lead', road: 'launch', flags: realFlags() };
const EMPTY_PAIR = { variant: 'default', reached: false, rows: [], problems: ['нет строк'] };
/** Каталог заморозки называется по плечу: `<out>/<arm>`, если имя каталога ещё не плечо. */
const armOut = (outDir, arm) => (basename(outDir) === arm ? outDir : join(outDir, arm));
const freezeRuns = (opts) => freezeRaw({ ...opts, outDir: armOut(opts.outDir, opts.arm) });
function fakeRun(armDir, task, stamp, run = {}) {
  const dir = join(armDir, `${task}-${stamp}`);
  write(
    join(dir, 'run.json'),
    JSON.stringify({
      libraryTask: task,
      arm: 'baseline',
      baseSha: 'b1',
      provenance: prov(),
      verdict: { passed: true },
      ...REAL,
      // Задача с парой: proof-run пишет её план механики (`run.pair.rows`); здесь — пустой.
      ...(isPairedTask(task) ? { pair: EMPTY_PAIR } : {}),
      ...run,
    }),
  );
  write(join(dir, 'task', 'journal.jsonl'), `{"seq":1,"task":"${task}"}\n`);
  write(
    join(dir, 'tier-inputs.jsonl'),
    `${JSON.stringify({ v: 1, seq: 1, input: { cwd: 'C:\\Users\\me\\AppData\\Local\\Temp\\proof-x\\repo' } })}\n`,
  );
  return dir;
}
const LIBRARY = ['go-s-01', 'py-s-01', 'ts-m-01', 'ts-s-01', 'ts-s-02'];
/** Пропуск эталона из прогонов ts-s-01 и go-s-01 — его сверке называют снаружи (`allowMissing`). */
const GAP = ['py-s-01', 'ts-m-01', 'ts-s-02'];
function fixtures() {
  const root = temp();
  const library = join(root, 'library');
  const generator = join(root, 'repos');
  for (const id of LIBRARY)
    write(join(library, id, 'task.json'), JSON.stringify({ id, ...LIB_TASK }));
  write(join(generator, 'manifest.json'), '{"repos":[]}');
  return { root, library, generator, arm: join(root, 'runs') };
}
/**
 * Заморозка с пропуском всех задач библиотеки без прогона — для проверок не о наборе задач
 * (набор судят свои проверки ниже, через `freezeRuns`).
 */
function freeze(opts) {
  const have = new Set(
    (opts.runDirs ?? []).map(
      (d) => JSON.parse(readFileSync(join(d, 'run.json'), 'utf8')).libraryTask,
    ),
  );
  const allowMissing = /^baseline/.test(opts.arm) ? LIBRARY.filter((id) => !have.has(id)) : [];
  return freezeRuns({ allowMissing, ...opts });
}

describe('proof baseline freeze + verify (stage 13 §6)', () => {
  it('a frozen baseline verifies clean; one changed byte, an extra file and a moved library are each named', () => {
    const f = fixtures();
    const dirs = [
      fakeRun(f.arm, 'ts-s-01', 'a'),
      fakeRun(f.arm, 'go-s-01', 'a', { verdict: { passed: false } }),
    ];
    const out = join(f.root, 'baseline');
    const m = freeze({
      runDirs: dirs,
      outDir: out,
      arm: 'baseline',
      libraryDir: f.library,
      generatorDir: f.generator,
    });
    assert.equal(m.treeSha, 'tree-1');
    assert.deepEqual(
      m.runs.map((r) => [r.libraryId, r.outcome]),
      [
        ['ts-s-01', 'passed'],
        ['go-s-01', 'failed'],
      ],
    );
    assert.deepEqual(
      verify({ outDir: out, libraryDir: f.library, generatorDir: f.generator, allowMissing: GAP }),
      [],
    );

    write(join(out, 'ts-s-01', 'task', 'journal.jsonl'), '{"seq":1,"task":"ts-s-0X"}\n');
    write(join(out, 'go-s-01', 'stray.txt'), 'x');
    write(join(f.library, 'ts-s-01', 'task.json'), '{"id":"ts-s-01","moved":true}');
    const problems = verify({
      outDir: out,
      libraryDir: f.library,
      generatorDir: f.generator,
      allowMissing: GAP,
    });
    assert.ok(
      problems.includes('ts-s-01/task/journal.jsonl: sha256 не сходится'),
      problems.join('\n'),
    );
    assert.ok(problems.includes('go-s-01/stray.txt: лишний файл'), problems.join('\n'));
    assert.ok(problems.includes('библиотека задач сдвинулась (librarySha)'), problems.join('\n'));
  });

  it('F-78: the core log of a run (local absolute paths, note texts) stays out of the frozen baseline and its manifest', () => {
    const f = fixtures();
    const dir = fakeRun(f.arm, 'ts-s-01', 'a');
    write(join(dir, 'core.jsonl'), '{"note":"C:/Users/someone/work/x"}\n');
    write(
      join(dir, 'task', 'core.jsonl'),
      'вложенный файл с тем же именем не журнал ядра стенда\n',
    );
    const out = join(f.root, 'baseline');
    const m = freeze({
      runDirs: [dir, fakeRun(f.arm, 'go-s-01', 'a')],
      outDir: out,
      arm: 'baseline',
      libraryDir: f.library,
      generatorDir: f.generator,
    });
    assert.equal(existsSync(join(out, 'ts-s-01', 'core.jsonl')), false);
    assert.equal(existsSync(join(out, 'ts-s-01', 'task', 'core.jsonl')), true);
    assert.equal('core.jsonl' in m.runs[0].files, false);
    assert.deepEqual(
      verify({ outDir: out, libraryDir: f.library, generatorDir: f.generator, allowMissing: GAP }),
      [],
    );
  });

  it('the scrubbed tier feed carries libraryId and no absolute path', () => {
    const f = fixtures();
    const out = join(f.root, 'baseline');
    freeze({
      runDirs: [fakeRun(f.arm, 'ts-s-01', 'a')],
      outDir: out,
      arm: 'baseline',
      libraryDir: f.library,
      generatorDir: f.generator,
    });
    const line = JSON.parse(readFileSync(join(out, 'tier-inputs.scrubbed.jsonl'), 'utf8').trim());
    assert.equal(line.libraryId, 'ts-s-01');
    assert.equal(line.input.cwd, '<abs>/repo');
    assert.equal(
      scrubLine('{"p":"/tmp/proof-1/repo/a.ts"}', 'x'),
      '{"libraryId":"x","p":"<abs>/a.ts"}',
    );
  });

  it('refuses runs on different code, a run without provenance, a dirty tree and a second freeze', () => {
    const f = fixtures();
    const base = {
      outDir: join(f.root, 'b1'),
      arm: 'baseline',
      libraryDir: f.library,
      generatorDir: f.generator,
    };
    const a = fakeRun(f.arm, 'ts-s-01', 'a');
    const other = fakeRun(f.arm, 'go-s-01', 'a', { provenance: prov({ treeSha: 'tree-2' }) });
    assert.throws(
      () => freeze({ ...base, runDirs: [a, other] }),
      /прогоны на разном коде: tree-1, tree-2/,
    );
    const bare = fakeRun(f.arm, 'py-s-01', 'a', { provenance: undefined });
    assert.throws(() => freeze({ ...base, runDirs: [bare] }), /нет provenance/);
    const dirty = fakeRun(f.arm, 'ts-m-01', 'a', {
      provenance: prov({ dirty: true, dirtyPaths: 4 }),
    });
    assert.throws(() => freeze({ ...base, runDirs: [dirty] }), /грязном дереве/);
    // Эталон — один коммит: --allow-dirty у плеча эталона отказан (review R3 ⚪), у сухого — можно.
    assert.throws(
      () => freeze({ ...base, runDirs: [dirty], allowDirty: true }),
      /--allow-dirty не у плеча эталона \(baseline\)[\s\S]*ts-m-01-a: прогон на грязном дереве — эталон только на коммите/,
    );
    const dryDirty = fakeRun(f.arm, 'ts-m-01', 'd', {
      arm: 'dry',
      mode: 'dry',
      flags: runFlagsOf({ dry: true }),
      provenance: prov({ dirty: true, dirtyPaths: 4 }),
    });
    const dryBase = { ...base, arm: 'dry', outDir: join(f.root, 'd1') };
    const m = freeze({ ...dryBase, runDirs: [dryDirty], allowDirty: true });
    assert.equal(m.dirty, true);
    assert.match(manifestNotes(m)[0], /^заморожено на грязном дереве \(dirty, --allow-dirty\)/);
    assert.throws(() => freeze({ ...dryBase, runDirs: [dryDirty] }), /уже заморожен/);
  });

  it('refuses the interventions arm and any run carrying an interventions block (P9)', () => {
    const f = fixtures();
    const base = { libraryDir: f.library, generatorDir: f.generator };
    const plain = fakeRun(f.arm, 'ts-s-01', 'a');
    assert.throws(
      () => freeze({ ...base, outDir: join(f.root, 'i1'), arm: 'interventions', runDirs: [plain] }),
      /плечо interventions в эталон не замораживается/,
    );
    const byArm = fakeRun(f.arm, 'ts-s-02', 'a', { arm: 'interventions' });
    const byBlock = fakeRun(f.arm, 'go-s-01', 'a', {
      arm: 'baseline',
      interventions: { chain: 'chain-a', rows: [] },
    });
    for (const dir of [byArm, byBlock])
      assert.throws(
        () => freeze({ ...base, outDir: join(f.root, 'b2'), arm: 'baseline', runDirs: [dir] }),
        /с вмешательствами \(P9\)/,
      );
    // Обычный прогон того же стенда по-прежнему замораживается.
    const ok = freeze({ ...base, outDir: join(f.root, 'b3'), arm: 'baseline', runDirs: [plain] });
    assert.equal(ok.runs.length, 1);
  });

  it('pickRunDirs: the latest ADMISSIBLE run per task — a newer dry run never displaces an older real one (review S5); two admissible = the latest, the other named', () => {
    const f = fixtures();
    const real = fakeRun(f.arm, 'ts-s-01', '2026-11-10T10-00-00');
    fakeRun(f.arm, 'ts-s-01', '2026-11-11T10-00-00', {
      mode: 'dry',
      flags: runFlagsOf({ dry: true }),
      provenance: prov({ claudeVersion: null, userLayer: null }),
    });
    const goOld = fakeRun(f.arm, 'go-s-01', '2026-11-10T09-00-00');
    const goNew = fakeRun(f.arm, 'go-s-01', '2026-11-12T09-00-00');
    fakeRun(f.arm, 'py-s-01', '2026-11-10T09-00-00', { flags: undefined });
    const pick = pickRunDirs(f.arm, { arm: 'baseline', libraryDir: f.library });
    assert.deepEqual(pick.dirs.sort(), [goNew, real].sort());
    const ts = pick.selection.find((s) => s.libraryId === 'ts-s-01');
    assert.equal(ts.chosen, 'ts-s-01-2026-11-10T10-00-00');
    assert.match(ts.refused[0].reasons.join('; '), /режим dry/);
    const go = pick.selection.find((s) => s.libraryId === 'go-s-01');
    assert.deepEqual(go.alsoAdmissible, ['go-s-01-2026-11-10T09-00-00']);
    assert.ok(goOld);
    const py = pick.selection.find((s) => s.libraryId === 'py-s-01');
    assert.equal(py.chosen, null);
    // Задача без годного прогона — отказ заморозки с причинами её прогонов, а не молчаливый пропуск.
    assert.throws(
      () =>
        freezeRuns({
          runDirs: pick.dirs,
          selection: pick.selection,
          outDir: join(f.root, 'pk'),
          arm: 'baseline',
          libraryDir: f.library,
          generatorDir: f.generator,
          allowMissing: ['ts-m-01', 'ts-s-02'],
        }),
      /py-s-01: нет годного прогона \(отвергнуты — py-s-01-2026-11-10T09-00-00: в run\.json нет flags/,
    );
    // С пропуском — заморожено, выбор записан в манифест и показан.
    const m = freezeRuns({
      runDirs: pick.dirs,
      selection: pick.selection,
      outDir: join(f.root, 'pk2'),
      arm: 'baseline',
      libraryDir: f.library,
      generatorDir: f.generator,
      allowMissing: ['py-s-01', 'ts-m-01', 'ts-s-02'],
    });
    assert.deepEqual(m.selection, pick.selection);
    const notes = manifestNotes(m).join('\n');
    assert.match(
      notes,
      /go-s-01: годных прогонов несколько — взят последний go-s-01-2026-11-12T09-00-00/,
    );
    assert.match(notes, /ts-s-01: отвергнут ts-s-01-2026-11-11T10-00-00 — режим dry/);
  });
});

describe('proof baseline admission: only real CLI runs freeze into a baseline arm (review NEW-1)', () => {
  const variants = [
    ['dry mode (S3)', { mode: 'dry' }, /режим dry, а эталон — только настоящий прогон/],
    ['no mode', { mode: undefined }, /нет mode/],
    ['local-own (S4)', { local: { mode: 'real' } }, /прогон своей модели \(local-own, real\)/],
    ['sabotage', { flags: realFlags({ sabotage: 'drop-ref' }) }, /порча --sabotage drop-ref/],
    ['old run without flags', { flags: undefined }, /нет flags — прогон до записи флагов/],
    ['flags record missing a key', { flags: { dry: false } }, /в flags нет dryCliRoute/],
    ['dry flags', { flags: realFlags({ dryCliRoute: true }) }, /сухие флаги dryCliRoute/],
    [
      'config overlay',
      { flags: realFlags({ 'config-overlay': 'C:\\x\\solo.json' }) },
      /--config-overlay solo\.json/,
    ],
    ['intervene flag', { flags: realFlags({ intervene: 'chain-a' }) }, /--intervene chain-a/],
    // Этап 18: флаги плеч делегата и передачи сборщик дописывает в flags сам (`delegationFlagsOf`).
    [
      'delegate flag (stage 18)',
      { flags: { ...realFlags(), delegate: 'claude-local', forceHandoff: false } },
      /--delegate claude-local — прогон плеча делегата/,
    ],
    [
      'force-handoff flag (stage 18)',
      { flags: { ...realFlags(), delegate: null, forceHandoff: true } },
      /--force-handoff — прогон плеча передачи/,
    ],
    [
      'fusion flag (stage 18, WP13)',
      { flags: { ...realFlags(), delegate: null, forceHandoff: false, fusion: true } },
      /--fusion — прогон плеча слияния/,
    ],
    // R3-1: пресет, дорога и время прогона — против умолчаний задачи в библиотеке.
    [
      'preset other than the library preset (R3-1 B)',
      { preset: 'solo', flags: realFlags({ preset: 'solo' }) },
      /пресет solo, а у задачи в библиотеке lead/,
    ],
    [
      'road other than the library entry (R3-1 C)',
      { road: 'queue', flags: realFlags({}, { road: 'queue' }) },
      /дорога queue, а у задачи в библиотеке launch/,
    ],
    [
      'cut --minutes (R3-1)',
      { flags: realFlags({}, { minutes: 5 }) },
      /--minutes 5 меньше умолчания задачи 60 — урезанный прогон/,
    ],
    [
      'cut --wait-minutes (R3-1)',
      { flags: realFlags({}, { waitMinutes: 1 }) },
      /--wait-minutes 1 меньше умолчания задачи 20 — урезанный прогон/,
    ],
    [
      'flags without preset/road/minutes/waitMinutes (round-2 run)',
      { flags: runFlagsOf({ dry: false }) },
      /в flags нет preset, road, minutes/,
    ],
    [
      'run.road differs from flags.road',
      { road: 'queue' },
      /run\.road queue и flags\.road launch расходятся/,
    ],
    ['dirty tree', { provenance: prov({ dirty: true }) }, /прогон на грязном дереве/],
    [
      'no claudeVersion',
      { provenance: prov({ claudeVersion: null }) },
      /нет provenance\.claudeVersion/,
    ],
    ['no userLayer', { provenance: prov({ userLayer: null }) }, /нет provenance\.userLayer/],
    ['null treeSha (S6)', { provenance: prov({ treeSha: null }) }, /нет provenance\.treeSha/],
  ];
  for (const [name, patch, reason] of variants)
    it(`refuses: ${name}`, () => {
      const f = fixtures();
      const dir = fakeRun(f.arm, 'ts-s-01', 'a', { arm: 'baseline-r2', ...patch });
      assert.throws(
        () =>
          freeze({
            runDirs: [dir],
            outDir: join(f.root, 'out'),
            arm: 'baseline-r2',
            libraryDir: f.library,
            generatorDir: f.generator,
          }),
        reason,
      );
    });

  it('runFlagsOf records every disqualifying proof-run flag; a plain --real run passes baselineProblems', () => {
    assert.deepEqual(
      runFlagsOf({ dry: true, sabotage: 'drop-ref', 'config-overlay': '/a/b/o.json' }),
      {
        dry: true,
        dryCliRoute: false,
        dryMechPlan: false,
        localOwn: false,
        sabotage: 'drop-ref',
        intervene: null,
        configOverlay: 'o.json',
        preset: null,
        road: null,
        minutes: null,
        waitMinutes: 5,
      },
    );
    // Действующие значения прогона (после умолчаний) — в блок; явный --minutes — без них.
    assert.deepEqual(
      runFlagsOf(
        { dry: false, preset: 'lead', minutes: '9', 'wait-minutes': '30' },
        { road: 'group', minutes: 9 },
      ),
      {
        ...runFlagsOf({ dry: false }),
        preset: 'lead',
        road: 'group',
        minutes: 9,
        waitMinutes: 30,
      },
    );
    assert.equal(runFlagsOf({ dry: false, minutes: '7' }).minutes, 7);
    const f = fixtures();
    const lib = libraryDefaultsOf(f.library, 'ts-s-01');
    assert.deepEqual(lib, { preset: 'lead', road: 'launch', minutes: 60, waitMinutes: 20 });
    assert.equal(libraryDefaultsOf(f.library, 'zz-x-01'), null);
    assert.deepEqual(baselineProblems({ ...REAL, provenance: prov() }, lib), []);
    // Прогон длиннее умолчания — не урезан, годен; без записи библиотеки — не сверить, отказ.
    assert.deepEqual(
      baselineProblems(
        { ...REAL, flags: realFlags({}, { minutes: 900 }), provenance: prov() },
        lib,
      ),
      [],
    );
    assert.match(
      baselineProblems({ ...REAL, libraryTask: 'zz-x-01', provenance: prov() }, null).join('; '),
      /нет записи задачи zz-x-01 в библиотеке — пресет, дорогу и время не сверить/,
    );
  });

  it('proof-run argv → run.json meta (parseRunFlags + runMetaOf) → admission: --real passes, the default dry, --sabotage, --local-own, --dry-cli-route and --config-overlay are refused', () => {
    const provenance = prov();
    const f = fixtures();
    const lib = libraryDefaultsOf(f.library, 'ts-s-01');
    // Как proof-run: дорога — --road или entry задачи, время — --minutes или бюджет ×2 (60).
    const metaOf = (argv, local = null) => {
      const { opts } = parseRunFlags(['--task', 'ts-s-01', '--arm', 'baseline', ...argv]);
      return runMetaOf({
        arm: 'baseline',
        opts,
        road: opts.road ?? 'launch',
        minutes: Number(opts.minutes ?? 60),
        started: 1,
        now: 5,
        provenance,
        local,
      });
    };
    const real = metaOf(['--real']);
    assert.equal(real.wallMs, 4);
    assert.deepEqual(
      admissionProblems(
        { ...real, libraryTask: 'ts-s-01' },
        { arm: 'baseline', libraryDir: f.library },
      ),
      [],
    );
    const cases = [
      [[], /режим dry/],
      [['--real', '--sabotage', 'drop-ref'], /порча --sabotage drop-ref/],
      [['--dry', '--dry-cli-route'], /сухие флаги dry, dryCliRoute/],
      [['--real', '--config-overlay', 'C:/o/solo.json'], /--config-overlay solo\.json/],
      [['--real', '--preset', 'solo'], /пресет solo, а у задачи в библиотеке lead/],
      [['--real', '--road', 'queue'], /дорога queue, а у задачи в библиотеке launch/],
      [['--real', '--minutes', '5'], /--minutes 5 меньше умолчания задачи 60/],
      [['--real', '--wait-minutes', '1'], /--wait-minutes 1 меньше умолчания задачи 20/],
    ];
    for (const [argv, reason] of cases)
      assert.match(baselineProblems(metaOf(argv), lib).join('; '), reason, argv.join(' '));
    const own = metaOf(['--real', '--local-own'], { mode: 'real', modelId: 'm' });
    assert.match(baselineProblems(own, lib).join('; '), /прогон своей модели \(local-own, real\)/);
  });

  it('a run whose wait timed out because the machine slept it away (awake < wait budget) is refused; no sleep field, a short stall, a task that ended or a timeout with the whole budget awake still freeze', () => {
    const f = fixtures();
    const base = { arm: 'baseline', libraryDir: f.library, generatorDir: f.generator };
    // ts-l-01 baseline: 17,3 ч стенных, из них 12,7 ч сна; ожидание 600 мин сработало на пробуждении,
    // бодрствовал прогон 277 мин из 600 — срок съел сон.
    const sleptAway = {
      policy: { end: 'timeout' },
      wallMs: 62_280_000,
      suspendedMs: 45_681_303,
      awakeMs: 16_598_697,
      flags: realFlags({}, { minutes: 600 }),
    };
    const slept = fakeRun(f.arm, 'ts-s-01', 'a', sleptAway);
    assert.throws(
      () => freeze({ ...base, runDirs: [slept], outDir: join(f.root, 's1') }),
      /ts-s-01-a: задача кончилась по сроку \(timeout\), а машина спала 761 мин и бодрствовала 277 мин из 600 — срок истёк во сне: обрыв стенда/,
    );
    // Новый негодный прогон не вытесняет старый годный: выбран прогон без сна.
    const good = fakeRun(f.arm, 'ts-s-01', 'b', { startedAt: 1, policy: { end: 'ended' } });
    const late = fakeRun(f.arm, 'ts-s-01', 'c', { ...sleptAway, startedAt: 2 });
    const picked = pickRunDirs(f.arm, { arm: 'baseline', libraryDir: f.library });
    assert.ok(picked.dirs.includes(good) && !picked.dirs.includes(late));
    const controls = [
      ['old run without the field', { policy: { end: 'timeout' } }],
      // Бодрствования меньше срока, но «сон» ниже порога — застой цикла, не сон.
      ['16.7 s stall below the threshold', { ...sleptAway, suspendedMs: 59_999 }],
      ['slept but the task ended', { ...sleptAway, policy: { end: 'ended' } }],
      // Тот же сон, но срок 60 мин: 277 мин бодрствования покрыли его — тайм-аут задачи настоящий.
      ['slept but stayed awake the whole wait', { ...sleptAway, flags: realFlags() }],
      // Ровно на границе: бодрствования столько же, сколько срок, — годен.
      [
        'awake exactly the wait budget',
        { ...sleptAway, awakeMs: 600 * 60_000, wallMs: 600 * 60_000 + 45_681_303 },
      ],
    ];
    for (const [name, patch] of controls) {
      const g = fixtures();
      const dir = fakeRun(g.arm, 'ts-s-01', 'a', patch);
      const m = freeze({
        ...base,
        libraryDir: g.library,
        generatorDir: g.generator,
        runDirs: [dir],
        outDir: join(g.root, 'o'),
      });
      assert.equal(m.runs.length, 1, name);
    }
  });

  it('a dry run still freezes into a dry arm (not a baseline arm); null treeSha is refused on any arm; mixed modes are refused', () => {
    const f = fixtures();
    const dryFlags = { mode: 'dry', flags: runFlagsOf({ dry: true }), arm: 'dry' };
    const d1 = fakeRun(f.arm, 'ts-s-01', 'a', {
      ...dryFlags,
      provenance: prov({ claudeVersion: null }),
    });
    const base = { arm: 'dry', libraryDir: f.library, generatorDir: f.generator };
    assert.equal(freeze({ ...base, runDirs: [d1], outDir: join(f.root, 'd1') }).runs.length, 1);
    const noTree = fakeRun(f.arm, 'go-s-01', 'a', {
      ...dryFlags,
      provenance: prov({ treeSha: null }),
    });
    assert.throws(
      () => freeze({ ...base, runDirs: [noTree], outDir: join(f.root, 'd2') }),
      /нет provenance\.treeSha/,
    );
    const r1 = fakeRun(f.arm, 'py-s-01', 'a', { arm: 'dry' });
    assert.throws(
      () => freeze({ ...base, runDirs: [d1, r1], outDir: join(f.root, 'd3') }),
      /прогоны разных режимов: dry, real/,
    );
  });
});

describe('proof baseline task set: every library task, or the missing ones named (review NEW-2)', () => {
  const opts = (f, out, more = {}) => ({
    outDir: join(f.root, out),
    arm: 'baseline',
    libraryDir: f.library,
    generatorDir: f.generator,
    ...more,
  });
  it('refuses a partial baseline (S0c) unless --allow-missing names exactly the missing tasks; the names land in the manifest and verify shows them', () => {
    const f = fixtures();
    const dirs = [fakeRun(f.arm, 'ts-s-01', 'a'), fakeRun(f.arm, 'go-s-01', 'a')];
    assert.throws(
      () => freezeRuns({ ...opts(f, 'b0'), runDirs: dirs }),
      /py-s-01: нет годного прогона[\s\S]*эталон без 3 из 5 задач библиотеки — неполный эталон только с --allow-missing py-s-01,ts-m-01,ts-s-02/,
    );
    assert.throws(
      () => freezeRuns({ ...opts(f, 'b1'), runDirs: dirs, allowMissing: ['py-s-01', 'ts-m-01'] }),
      /ts-s-02: нет годного прогона/,
    );
    assert.throws(
      () =>
        freezeRuns({
          ...opts(f, 'b2'),
          runDirs: dirs,
          allowMissing: ['py-s-01', 'ts-m-01', 'ts-s-02', 'ts-s-01', 'zz-x-01'],
        }),
      /--allow-missing ts-s-01: прогон задачи есть — не пропуск[\s\S]*--allow-missing zz-x-01: нет такой задачи в библиотеке/,
    );
    const m = freezeRuns({
      ...opts(f, 'b3'),
      runDirs: dirs,
      allowMissing: ['ts-s-02', 'py-s-01', 'ts-m-01'],
    });
    assert.deepEqual(m.missing, ['py-s-01', 'ts-m-01', 'ts-s-02']);
    const out = join(f.root, 'b3', 'baseline');
    assert.deepEqual(
      verify({ outDir: out, libraryDir: f.library, generatorDir: f.generator, allowMissing: GAP }),
      [],
    );
    assert.deepEqual(manifestNotes(m), [
      'неполный эталон: без py-s-01, ts-m-01, ts-s-02 (названо при заморозке)',
    ]);
    // Якорь снаружи манифеста: неполный эталон без тех же имён у сверки — расхождение.
    const anchorOf = (given) =>
      `эталон записан неполным (без py-s-01, ts-m-01, ts-s-02), а сверке ${given} — неполный эталон принимается только с тем же --allow-missing py-s-01,ts-m-01,ts-s-02`;
    assert.deepEqual(verify({ outDir: out, libraryDir: f.library, generatorDir: f.generator }), [
      anchorOf('пропуски не названы'),
    ]);
    assert.deepEqual(
      verify({
        outDir: out,
        libraryDir: f.library,
        generatorDir: f.generator,
        allowMissing: ['py-s-01', 'ts-m-01'],
      }),
      [anchorOf('дано --allow-missing py-s-01,ts-m-01')],
    );
    // Запись пропуска стёрта из манифеста — сверка краснеет на каждой задаче без прогона.
    const file = join(out, 'MANIFEST.json');
    const edited = JSON.parse(readFileSync(file, 'utf8'));
    delete edited.missing;
    writeFileSync(file, JSON.stringify(edited));
    assert.deepEqual(verify({ outDir: out, libraryDir: f.library, generatorDir: f.generator }), [
      'py-s-01: задачи нет в эталоне, и пропуск не записан (missing)',
      'ts-m-01: задачи нет в эталоне, и пропуск не записан (missing)',
      'ts-s-02: задачи нет в эталоне, и пропуск не записан (missing)',
    ]);
    // Пропущенной записана задача, прогон которой в эталоне есть, — тоже расхождение.
    writeFileSync(
      file,
      JSON.stringify({ ...edited, missing: ['py-s-01', 'ts-m-01', 'ts-s-02', 'go-s-01'] }),
    );
    assert.deepEqual(
      verify({
        outDir: out,
        libraryDir: f.library,
        generatorDir: f.generator,
        allowMissing: ['py-s-01', 'ts-m-01', 'ts-s-02', 'go-s-01'],
      }),
      ['missing: go-s-01 записан пропущенным, а прогон в эталоне есть'],
    );
    // Полный эталон, а сверке назван пропуск, — тоже расхождение (имена снаружи не те).
    writeFileSync(file, JSON.stringify({ ...edited, missing: [] }));
    assert.deepEqual(
      verify({ outDir: out, libraryDir: f.library, generatorDir: f.generator, allowMissing: GAP }),
      [
        'py-s-01: задачи нет в эталоне, и пропуск не записан (missing)',
        'ts-m-01: задачи нет в эталоне, и пропуск не записан (missing)',
        'ts-s-02: задачи нет в эталоне, и пропуск не записан (missing)',
        'эталон записан полным, а сверке дано --allow-missing py-s-01,ts-m-01,ts-s-02',
      ],
    );
  });

  it('verify re-checks admission of frozen runs: a dry run frozen by an older freeze does not verify clean', () => {
    const f = fixtures();
    const dirs = LIBRARY.map((id) => fakeRun(f.arm, id, 'a'));
    const m = freezeRuns({ ...opts(f, 'v1'), runDirs: dirs });
    assert.deepEqual(m.missing, []);
    const out = join(f.root, 'v1', 'baseline');
    assert.deepEqual(verify({ outDir: out, libraryDir: f.library, generatorDir: f.generator }), []);
    // Подмена файла прогона — расхождение sha и причина негодности, обе названы.
    const runFile = join(out, 'ts-s-01', 'run.json');
    writeFileSync(
      runFile,
      JSON.stringify({ ...JSON.parse(readFileSync(runFile, 'utf8')), mode: 'dry' }),
    );
    const problems = verify({ outDir: out, libraryDir: f.library, generatorDir: f.generator });
    assert.ok(problems.includes('ts-s-01/run.json: sha256 не сходится'), problems.join('\n'));
    assert.ok(
      problems.includes('ts-s-01: режим dry, а эталон — только настоящий прогон (--real)'),
      problems.join('\n'),
    );
    // Эталон с dirty в манифесте (старая заморозка с --allow-dirty) — расхождение, не запись.
    const manifestFile = join(out, 'MANIFEST.json');
    writeFileSync(
      manifestFile,
      JSON.stringify({ ...JSON.parse(readFileSync(manifestFile, 'utf8')), dirty: true }),
    );
    assert.ok(
      verify({ outDir: out, libraryDir: f.library, generatorDir: f.generator }).includes(
        'эталон заморожен на грязном дереве (dirty) — эталон только на коммите',
      ),
    );
  });

  it('a run of a task outside the library is refused on any arm; --allow-missing on a non-baseline arm is refused', () => {
    const f = fixtures();
    const stray = fakeRun(f.arm, 'xx-s-09', 'a', { arm: 'extras-solo' });
    assert.throws(
      () => freezeRuns({ ...opts(f, 'e1'), arm: 'extras-solo', runDirs: [stray] }),
      /xx-s-09: задачи нет в библиотеке/,
    );
    // Плечо extras-solo (P7) принимает только прогон одного агента: пресет solo и пройденные пункты.
    const ok = fakeRun(f.arm, 'ts-s-01', 'a', {
      arm: 'extras-solo',
      preset: 'solo',
      flags: realFlags({ preset: 'solo' }),
      solo: { scenario: 'solo@1', checks: [{ what: 'prompt', ok: true }] },
    });
    assert.throws(
      () =>
        freezeRuns({
          ...opts(f, 'e2'),
          arm: 'extras-solo',
          runDirs: [ok],
          allowMissing: ['go-s-01'],
        }),
      /--allow-missing только у плеча эталона, а плечо extras-solo/,
    );
    assert.equal(
      freezeRuns({ ...opts(f, 'e3'), arm: 'extras-solo', runDirs: [ok] }).missing,
      undefined,
    );
  });
});

describe('proof-freeze / proof-verify CLI flags', () => {
  it('parseFreezeFlags: known flags parse, --allow-missing is a list; an unknown, repeated or valueless flag and a missing --arm are refused', () => {
    assert.deepEqual(
      parseFreezeFlags([
        '--arm',
        'baseline',
        '--from',
        'a',
        '--paired-from',
        'b',
        '--out',
        'c/s13/baseline',
        '--allow-missing',
        'ts-l-02, ts-m-01',
        '--allow-unpaired',
        '--allow-dirty',
      ]),
      {
        opts: {
          arm: 'baseline',
          from: 'a',
          pairedFrom: 'b',
          out: 'c/s13/baseline',
          allowMissing: ['ts-l-02', 'ts-m-01'],
          allowUnpaired: true,
          allowDirty: true,
        },
      },
    );
    assert.deepEqual(parseFreezeFlags(['--arm', 'baseline', '--paired-form', 'x']), {
      refused: 'неизвестный аргумент --paired-form',
    });
    assert.deepEqual(parseFreezeFlags(['--arm', 'a', '--arm', 'b']), {
      refused: '--arm назван дважды',
    });
    assert.deepEqual(parseFreezeFlags(['--arm', '--from', 'x']), {
      refused: '--arm: нет значения',
    });
    assert.deepEqual(parseFreezeFlags(['--from', 'x']), {
      refused: 'нужен --arm <плечо> (baseline, extras-solo, …)',
    });
    // R3-2: каталог заморозки называется по плечу — сухое плечо в …/baseline не кладётся.
    assert.deepEqual(parseFreezeFlags(['--arm', 'a2-dry', '--out', 'p/s13/baseline']), {
      refused:
        '--out p/s13/baseline: каталог baseline, а --arm a2-dry — каталог заморозки называется по плечу (…/a2-dry)',
    });
    assert.ok('opts' in parseFreezeFlags(['--arm', 'a2-dry', '--out', 'p\\s13\\a2-dry\\']));
  });

  it('R3-2: freeze refuses an out folder not named by the arm and a reserved baseline… arm; verify never trusts the manifest arm', () => {
    const f = fixtures();
    const lib = { libraryDir: f.library, generatorDir: f.generator };
    const dry = fakeRun(f.arm, 'ts-s-01', 'a', {
      arm: 'a2-dry',
      mode: 'dry',
      flags: runFlagsOf({ dry: true }),
      provenance: prov({ claudeVersion: null, userLayer: null }),
    });
    assert.throws(
      () => freezeRaw({ ...lib, runDirs: [dry], arm: 'a2-dry', outDir: join(f.root, 'baseline') }),
      /каталог baseline, а плечо a2-dry — каталог заморозки называется по плечу/,
    );
    const final = fakeRun(f.arm, 'go-s-01', 'a', { arm: 'baseline-final', mode: 'dry' });
    assert.throws(
      () =>
        freezeRaw({
          ...lib,
          runDirs: [final],
          arm: 'baseline-final',
          outDir: join(f.root, 'baseline-final'),
        }),
      /плечо baseline-final: имена baseline… зарезервированы за эталоном/,
    );
    // Сухое плечо, замороженное как следует, — в каталоге своего плеча цело.
    const out = join(f.root, 'w', 'a2-dry');
    freezeRaw({ ...lib, runDirs: [dry], arm: 'a2-dry', outDir: out });
    assert.deepEqual(verify({ ...lib, outDir: out }), []);
    // Сверка его как эталона (--arm baseline) — расхождение плеча и негодность прогона.
    const asBaseline = verify({ ...lib, outDir: out, arm: 'baseline' });
    assert.ok(
      asBaseline.includes(
        'манифест плеча a2-dry, а сверяется плечо baseline — каталог заморозки называется по плечу',
      ),
      asBaseline.join('\n'),
    );
    assert.ok(
      asBaseline.includes('ts-s-01: режим dry, а эталон — только настоящий прогон (--real)'),
      asBaseline.join('\n'),
    );
    // Тот же манифест, перенесённый в …/baseline (как старая заморозка с --out), и манифест
    // с плечом baseline-final: оба судятся правилами эталона по run.json и красные.
    const moved = join(f.root, 'm', 'baseline');
    cpSync(out, moved, { recursive: true });
    const movedProblems = verify({ ...lib, outDir: moved });
    assert.ok(
      movedProblems.includes(
        'манифест плеча a2-dry, а каталог baseline — каталог заморозки называется по плечу',
      ),
      movedProblems.join('\n'),
    );
    assert.ok(movedProblems.includes('ts-s-01: сухие флаги dry'), movedProblems.join('\n'));
    // …и с --arm a2-dry каталог baseline всё равно не даёт сухому манифесту пройти.
    assert.ok(verify({ ...lib, outDir: moved, arm: 'a2-dry' }).length > 0);
    const renamed = join(f.root, 'r', 'baseline-final');
    cpSync(out, renamed, { recursive: true });
    const file = join(renamed, 'MANIFEST.json');
    writeFileSync(
      file,
      JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), arm: 'baseline-final' }),
    );
    const finalProblems = verify({ ...lib, outDir: renamed });
    assert.ok(
      finalProblems.some((p) => /плечо baseline-final: имена baseline… зарезервированы/.test(p)),
      finalProblems.join('\n'),
    );
    assert.ok(
      finalProblems.includes('ts-s-01: режим dry, а эталон — только настоящий прогон (--real)'),
      finalProblems.join('\n'),
    );
  });

  it('R4-1: arm names match without case — Baseline, BASELINE-R2, Interventions and a …-MECH-CEILING arm are refused; a folder in another case is the same arm', () => {
    const f = fixtures();
    const lib = { libraryDir: f.library, generatorDir: f.generator };
    const dryAs = (a) =>
      fakeRun(join(f.arm, a), 'ts-s-01', 'a', {
        arm: a,
        mode: 'dry',
        flags: runFlagsOf({ dry: true }),
        provenance: prov({ claudeVersion: null, userLayer: null }),
      });
    const refusedAs = (a, re) =>
      assert.throws(
        () => freezeRaw({ ...lib, runDirs: [dryAs(a)], arm: a, outDir: join(f.root, 'o', a) }),
        re,
      );
    refusedAs('Baseline', /плечо Baseline: имена baseline… зарезервированы за эталоном/);
    refusedAs('BASELINE-R2', /плечо BASELINE-R2: имена baseline… зарезервированы за эталоном/);
    refusedAs('Interventions', /плечо Interventions в эталон не замораживается/);
    refusedAs('Baseline-MECH-CEILING', /плечо «потолок»: оно морозится парой/);
    // Каталог в другом регистре — тот же каталог на Windows: и заморозка, и сверка его принимают.
    assert.deepEqual(
      parseFreezeFlags(['--arm', 'a2-dry', '--out', 'x/A2-Dry']).opts?.out,
      'x/A2-Dry',
    );
    const out = join(f.root, 'w', 'A2-Dry');
    freezeRaw({ ...lib, runDirs: [dryAs('a2-dry')], arm: 'a2-dry', outDir: out });
    assert.deepEqual(verify({ ...lib, outDir: out }), []);
    assert.deepEqual(verify({ ...lib, outDir: out, arm: 'A2-DRY' }), []);
    // Манифест плеча Baseline (подделка старой заморозки) в каталоге …/Baseline — резерв и правила
    // эталона по run.json, не «цел».
    const forged = join(f.root, 'f', 'Baseline');
    cpSync(out, forged, { recursive: true });
    const file = join(forged, 'MANIFEST.json');
    writeFileSync(
      file,
      JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), arm: 'Baseline' }),
    );
    const problems = verify({ ...lib, outDir: forged });
    assert.ok(
      problems.some((p) => /плечо Baseline: имена baseline… зарезервированы/.test(p)),
      problems.join('\n'),
    );
    assert.ok(
      problems.includes('ts-s-01: режим dry, а эталон — только настоящий прогон (--real)'),
      problems.join('\n'),
    );
    // Настоящий эталон по пути …/BASELINE (тот же каталог) — цел.
    const real = fakeRun(join(f.arm, 'real'), 'ts-s-01', 'a');
    const upper = join(f.root, 'u', 'BASELINE');
    freezeRaw({
      ...lib,
      runDirs: [real],
      arm: 'baseline',
      outDir: upper,
      allowMissing: ['go-s-01', ...GAP],
    });
    assert.deepEqual(verify({ ...lib, outDir: upper, allowMissing: ['go-s-01', ...GAP] }), []);
  });

  it('R4-2: pickRunDirs takes the latest by run.startedAt, the folder name only breaks ties; without startedAt it falls back to the name and says so', () => {
    const f = fixtures();
    // Переименованная копия старого прогона сортируется последней по имени, но начата раньше.
    const renamedOld = fakeRun(f.arm, 'ts-s-01', '2026-11-20T00-00-00', { startedAt: 1000 });
    const newer = fakeRun(f.arm, 'ts-s-01', '2026-11-12T00-00-00', { startedAt: 2000 });
    // Равное время — решает имя.
    fakeRun(f.arm, 'go-s-01', 'a', { startedAt: 5000 });
    const tieLast = fakeRun(f.arm, 'go-s-01', 'b', { startedAt: 5000 });
    // У одного кандидата нет startedAt — порядок по имени, и это записано.
    fakeRun(f.arm, 'py-s-01', 'a', { startedAt: 9000 });
    const byName = fakeRun(f.arm, 'py-s-01', 'b');
    // startedAt строкой (ISO) proof-run не пишет — она считается «нет времени»: порядок по имени,
    // хотя по строке прогон «a» начат позже.
    fakeRun(f.arm, 'ts-m-01', 'a', { startedAt: '2099-01-01T00:00:00Z' });
    const isoByName = fakeRun(f.arm, 'ts-m-01', 'b', { startedAt: 1000 });
    const pick = pickRunDirs(f.arm, { arm: 'baseline', libraryDir: f.library });
    assert.deepEqual(pick.dirs.sort(), [newer, tieLast, byName, isoByName].sort());
    const iso = pick.selection.find((s) => s.libraryId === 'ts-m-01');
    assert.equal(iso.orderedBy, 'name');
    assert.deepEqual(iso.noStartedAt, ['ts-m-01-a']);
    const ts = pick.selection.find((s) => s.libraryId === 'ts-s-01');
    assert.equal(ts.chosen, basename(newer));
    assert.deepEqual(ts.alsoAdmissible, [basename(renamedOld)]);
    assert.equal(ts.orderedBy, undefined);
    const py = pick.selection.find((s) => s.libraryId === 'py-s-01');
    assert.equal(py.orderedBy, 'name');
    assert.deepEqual(py.noStartedAt, ['py-s-01-b']);
    const notes = manifestNotes({ selection: pick.selection });
    assert.ok(
      notes.includes(
        'py-s-01: у py-s-01-b нет run.startedAt числом — «последний» выбран по имени каталога, не по времени начала',
      ),
      notes.join('\n'),
    );
    assert.ok(!notes.some((n) => n.startsWith('ts-s-01: у ')), notes.join('\n'));
  });

  it('R4-3: the scrubbed tape must be exactly what the frozen copies give — a task taken out of runs, a stray line and a lost line are each named', () => {
    const f = fixtures();
    const lib = { libraryDir: f.library, generatorDir: f.generator };
    const dirs = [fakeRun(f.arm, 'ts-s-01', 'a'), fakeRun(f.arm, 'go-s-01', 'a')];
    const out = join(f.root, 't', 'baseline');
    freezeRaw({ ...lib, runDirs: dirs, arm: 'baseline', outDir: out, allowMissing: GAP });
    assert.deepEqual(verify({ ...lib, outDir: out, allowMissing: GAP }), []);
    const file = join(out, 'MANIFEST.json');
    const tape = join(out, 'tier-inputs.scrubbed.jsonl');
    const original = JSON.parse(readFileSync(file, 'utf8'));
    const tapeText = readFileSync(tape, 'utf8');
    // go-s-01 вынут из runs в missing, его каталог удалён — лента выдаёт его строки.
    writeFileSync(
      file,
      JSON.stringify({
        ...original,
        runs: original.runs.filter((r) => r.libraryId !== 'go-s-01'),
        missing: ['go-s-01', ...GAP].sort(),
      }),
    );
    rmSync(join(out, 'go-s-01'), { recursive: true, force: true });
    const moved = verify({ ...lib, outDir: out, allowMissing: ['go-s-01', ...GAP] });
    assert.deepEqual(moved, [
      'tier-inputs.scrubbed.jsonl: задачи go-s-01 нет среди прогонов манифеста (runs, paired), а в ленте её строк 1',
    ]);
    // Лента без строк задачи (sha в манифесте пересчитан) — недостача названа.
    writeFileSync(file, JSON.stringify(original));
    cpSync(dirs[1], join(out, 'go-s-01'), { recursive: true });
    const kept = tapeText.split('\n').filter((l) => l && JSON.parse(l).libraryId !== 'go-s-01');
    writeFileSync(tape, `${kept.join('\n')}\n`);
    const resha = (m) => ({
      ...m,
      extras: {
        'tier-inputs.scrubbed.jsonl': createHash('sha256').update(readFileSync(tape)).digest('hex'),
      },
    });
    writeFileSync(file, JSON.stringify(resha(original)));
    assert.deepEqual(verify({ ...lib, outDir: out, allowMissing: GAP }), [
      'tier-inputs.scrubbed.jsonl: go-s-01 — в ленте строк 0, а в tier-inputs.jsonl замороженной копии 1',
    ]);
    // Подменённая строка при том же числе строк — тоже расхождение.
    writeFileSync(tape, tapeText.replace('"v":1', '"v":2'));
    writeFileSync(file, JSON.stringify(resha(original)));
    assert.deepEqual(verify({ ...lib, outDir: out, allowMissing: GAP }), [
      'tier-inputs.scrubbed.jsonl: строки не совпадают с tier-inputs.jsonl замороженных копий',
    ]);
    // Лента удалена вместе с ключом extras (r5 ⚪1) — обе недостачи названы, не «цел».
    const { extras: _extras, ...bare } = original;
    rmSync(tape);
    writeFileSync(file, JSON.stringify({ ...bare, extras: {} }));
    assert.deepEqual(verify({ ...lib, outDir: out, allowMissing: GAP }), [
      'в манифесте нет extras tier-inputs.scrubbed.jsonl — заморозка записывает sha ленты всегда',
      'tier-inputs.scrubbed.jsonl: нет файла — заморозка пишет ленту всегда',
    ]);
    // Ключ extras убран, лента на месте — нет ключа и лишний файл.
    writeFileSync(tape, tapeText);
    assert.deepEqual(verify({ ...lib, outDir: out, allowMissing: GAP }), [
      'в манифесте нет extras tier-inputs.scrubbed.jsonl — заморозка записывает sha ленты всегда',
      'tier-inputs.scrubbed.jsonl: лишний файл',
    ]);
    // Ключ на месте, файла нет — названо сверкой extras, без повтора.
    writeFileSync(file, JSON.stringify(original));
    rmSync(tape);
    assert.deepEqual(verify({ ...lib, outDir: out, allowMissing: GAP }), [
      'tier-inputs.scrubbed.jsonl: нет файла',
    ]);
    // --allow-missing у сверки не эталонного плеча — расхождение.
    const dry = join(f.root, 'd', 'a2-dry');
    freezeRaw({
      ...lib,
      runDirs: [
        fakeRun(join(f.arm, 'dry'), 'ts-s-01', 'a', {
          arm: 'a2-dry',
          mode: 'dry',
          flags: runFlagsOf({ dry: true }),
          provenance: prov({ claudeVersion: null, userLayer: null }),
        }),
      ],
      arm: 'a2-dry',
      outDir: dry,
    });
    assert.deepEqual(verify({ ...lib, outDir: dry, allowMissing: ['go-s-01'] }), [
      '--allow-missing только у плеча эталона, а плечо a2-dry',
    ]);
  });

  it('the real entries refuse a typo flag with code 2 before touching any directory', () => {
    const f = fixtures();
    const freezeCli = spawnSync(
      process.execPath,
      [join(QA, 'proof-freeze.mjs'), '--arm', 'baseline', '--from', f.arm, '--paired-form', f.arm],
      { encoding: 'utf8' },
    );
    assert.equal(freezeCli.status, 2, freezeCli.stderr);
    assert.match(freezeCli.stderr, /неизвестный аргумент --paired-form/);
    const verifyCli = spawnSync(process.execPath, [join(QA, 'proof-verify.mjs'), '--dri', f.root], {
      encoding: 'utf8',
    });
    assert.equal(verifyCli.status, 2, verifyCli.stderr);
  });

  it('R4-3: proof-verify takes --allow-missing — a partial baseline is intact only with the same names', () => {
    // Сверка CLI читает настоящую библиотеку задач — эталон морозится над ней (только чтение).
    const fx = join(QA, '..', '..', 'apps', 'core', 'src', 'stub-tasks', '__fixtures__', 'proof');
    const lib = { libraryDir: join(fx, 'library', 'v1'), generatorDir: join(fx, 'repos') };
    const task = JSON.parse(readFileSync(join(lib.libraryDir, 'ts-s-01', 'task.json'), 'utf8'));
    const params = { road: task.entry, minutes: task.budget.minutes * 2 };
    const f = fixtures();
    const run = fakeRun(f.arm, 'ts-s-01', 'a', { road: task.entry, flags: realFlags({}, params) });
    const gap = libraryTasks(lib.libraryDir).filter((id) => id !== 'ts-s-01');
    const out = join(f.root, 'cli', 'baseline');
    freezeRaw({ ...lib, runDirs: [run], arm: 'baseline', outDir: out, allowMissing: gap });
    const cli = (...extra) =>
      spawnSync(process.execPath, [join(QA, 'proof-verify.mjs'), '--dir', out, ...extra], {
        encoding: 'utf8',
      });
    const bare = cli();
    assert.equal(bare.status, 1, bare.stdout);
    assert.match(bare.stdout, /эталон записан неполным .* а сверке пропуски не названы/);
    const named = cli('--allow-missing', gap.join(','));
    assert.equal(named.status, 0, named.stdout);
    assert.match(named.stdout, /эталон цел/);
  });
});

describe('run provenance', () => {
  const git = (cwd, ...args) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  it('workTreeSha sees an untracked file and leaves the real index untouched', () => {
    const repo = temp();
    git(repo, 'init', '-q');
    git(
      repo,
      '-c',
      'user.email=a@b',
      '-c',
      'user.name=a',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'base',
    );
    write(join(repo, 'a.txt'), 'one');
    git(repo, 'add', 'a.txt');
    git(repo, '-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'a');
    const clean = workTreeSha(repo);
    assert.equal(clean, git(repo, 'rev-parse', 'HEAD^{tree}'));
    write(join(repo, 'new.txt'), 'untracked');
    const status = git(repo, 'status', '--porcelain');
    const dirty = workTreeSha(repo);
    assert.notEqual(dirty, clean);
    assert.equal(git(repo, 'status', '--porcelain'), status);
    assert.equal(git(repo, 'diff', '--cached', '--name-only'), '');
  });

  it('layerHash changes with a layer file and ignores node_modules', () => {
    const cfg = temp();
    write(join(cfg, 'CLAUDE.md'), '# rules');
    write(join(cfg, 'hooks', 'a.mjs'), 'export {}');
    const one = layerHash(cfg);
    write(join(cfg, 'hooks', 'node_modules', 'x', 'i.js'), 'noise');
    write(join(cfg, 'projects', 'p', 't.jsonl'), 'not a layer file');
    assert.deepEqual(layerHash(cfg), one);
    write(join(cfg, 'hooks', 'a.mjs'), 'export const x = 1');
    assert.notEqual(layerHash(cfg).sha256, one.sha256);
    assert.equal(one.files, 2);
  });
});

describe('extras arms of P7 (extras-solo / extras-fallback / extras-noise): baseline rules with one lawful difference each', () => {
  const lib = { preset: 'lead', road: 'launch', minutes: 60, waitMinutes: 20 };
  /** Шапка run.json как её пишет proof-run для плеча `arm` и аргументов `argv`. */
  const metaOf = (arm, argv, extra = {}) => {
    const { opts } = parseRunFlags(['--task', 'ts-s-01', '--arm', arm, ...argv]);
    const meta = runMetaOf({
      arm,
      opts,
      road: opts.road ?? 'launch',
      minutes: Number(opts.minutes ?? 60),
      started: 1,
      now: 5,
      provenance: prov(),
    });
    return { libraryTask: 'ts-s-01', ...meta, ...extra };
  };
  const SOLO_OK = { solo: { scenario: 'solo@1', checks: [{ what: 'prompt', ok: true }] } };
  const OVERLAY = ['--config-overlay', 'C:/x/overlays/queue-sessionSlots-1.json'];
  const why = (run, arm) => extrasProblems(run, arm, lib).join('; ');

  it('a valid run of each arm is admitted', () => {
    assert.deepEqual(
      extrasProblems(
        metaOf('extras-solo', ['--real', '--preset', 'solo'], SOLO_OK),
        'extras-solo',
        lib,
      ),
      [],
    );
    assert.deepEqual(
      extrasProblems(metaOf('extras-fallback', ['--real', ...OVERLAY]), 'extras-fallback', lib),
      [],
    );
    assert.deepEqual(extrasProblems(metaOf('extras-noise', ['--real']), 'extras-noise', lib), []);
  });

  it('extras-solo: a dry run, preset lead, a missing solo block and a red solo check are each refused', () => {
    assert.match(
      why(metaOf('extras-solo', ['--preset', 'solo'], SOLO_OK), 'extras-solo'),
      /режим dry/,
    );
    assert.match(
      why(metaOf('extras-solo', ['--real'], SOLO_OK), 'extras-solo'),
      /пресет lead, а плечо extras-solo — только прогон --preset solo/,
    );
    assert.match(
      why(metaOf('extras-solo', ['--real', '--preset', 'solo']), 'extras-solo'),
      /нет блока solo/,
    );
    const red = { solo: { checks: [{ what: 'prompt', ok: false, detail: 'нет просьбы' }] } };
    assert.match(
      why(metaOf('extras-solo', ['--real', '--preset', 'solo'], red), 'extras-solo'),
      /пункт solo prompt красный — нет просьбы/,
    );
  });

  it('extras-solo keeps the baseline rules: sabotage and a dirty tree are refused too', () => {
    const run = metaOf('extras-solo', ['--real', '--preset', 'solo'], SOLO_OK);
    assert.match(
      why({ ...run, provenance: prov({ dirty: true }) }, 'extras-solo'),
      /грязном дереве/,
    );
    assert.match(
      why({ ...run, flags: { ...run.flags, sabotage: 'solo-no-text' } }, 'extras-solo'),
      /порча --sabotage solo-no-text/,
    );
  });

  it('extras-fallback: no overlay is refused; a dry run is refused', () => {
    assert.match(
      why(metaOf('extras-fallback', ['--real']), 'extras-fallback'),
      /нет --config-overlay/,
    );
    assert.match(why(metaOf('extras-fallback', [...OVERLAY]), 'extras-fallback'), /режим dry/);
  });

  it('extras-noise: an overlay or preset solo is refused, as for the baseline', () => {
    assert.match(
      why(metaOf('extras-noise', ['--real', ...OVERLAY]), 'extras-noise'),
      /наложение настройки --config-overlay/,
    );
    assert.match(
      why(metaOf('extras-noise', ['--real', '--preset', 'solo']), 'extras-noise'),
      /пресет solo, а у задачи в библиотеке lead/,
    );
  });

  it('other arm names are not judged here, and admissionProblems routes extras arms through the rules', () => {
    assert.deepEqual(
      extrasProblems(metaOf('shake-solo', ['--preset', 'solo']), 'shake-solo', lib),
      [],
    );
    const f = fixtures();
    const ok = metaOf('extras-solo', ['--real', '--preset', 'solo'], SOLO_OK);
    assert.deepEqual(admissionProblems(ok, { arm: 'extras-solo', libraryDir: f.library }), []);
    const dry = metaOf('extras-solo', ['--preset', 'solo'], SOLO_OK);
    assert.match(
      admissionProblems(dry, { arm: 'extras-solo', libraryDir: f.library }).join('; '),
      /режим dry/,
    );
  });

  /** Настоящий репозиторий: дерево до правки, после правки обвязки и после правки кода. */
  function treesRepo() {
    const repo = temp();
    const git = (...args) => {
      const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    git('init', '-q');
    const tree = () => {
      git('add', '-A');
      return git('write-tree');
    };
    write(join(repo, 'tools', 'qa', 'proof', 'solo.mjs'), 'export const v = 1;\n');
    write(join(repo, 'apps', 'core', 'x.ts'), 'export const x = 1;\n');
    const base = tree();
    write(join(repo, 'tools', 'qa', 'proof', 'solo.mjs'), 'export const v = 2;\n');
    const harness = tree();
    write(join(repo, 'apps', 'core', 'x.ts'), 'export const x = 2;\n');
    const core = tree();
    return { repo, base, harness, core };
  }

  it('one code: extras trees that differ only under tools/qa/ are one code, the paths named; core, baseline or unknown trees are refused', () => {
    const t = treesRepo();
    const diffTrees = gitTreeDiff(t.repo);
    assert.deepEqual(treeProblems({ trees: [t.base], arm: 'extras-solo', diffTrees }), {
      problems: [],
      harnessDiff: null,
    });
    assert.deepEqual(treeProblems({ trees: [t.base, t.harness], arm: 'extras-solo', diffTrees }), {
      problems: [],
      harnessDiff: ['tools/qa/proof/solo.mjs'],
    });
    const core = treeProblems({
      trees: [t.base, t.harness, t.core],
      arm: 'extras-noise',
      diffTrees,
    });
    assert.equal(core.harnessDiff, null);
    assert.match(core.problems.join('\n'), /различие вне tools\/qa\/: apps\/core\/x\.ts/);
    assert.match(
      treeProblems({ trees: [t.base, t.harness], arm: 'baseline', diffTrees }).problems.join('\n'),
      /^прогоны на разном коде: \w+, \w+$/,
    );
    const lost = treeProblems({
      trees: [t.base, 'f'.repeat(40)],
      arm: 'extras-fallback',
      diffTrees,
    });
    assert.match(lost.problems.join('\n'), /деревья не сверить/);
  });

  it('freeze of an extras arm on two harness-only trees writes both trees and the paths into the manifest and verifies clean; a core difference refuses the freeze', () => {
    const t = treesRepo();
    const f = fixtures();
    const run = (task, treeSha) =>
      fakeRun(f.arm, task, 'a', {
        ...metaOf('extras-solo', ['--real', '--preset', 'solo'], SOLO_OK),
        libraryTask: task,
        provenance: prov({ treeSha }),
      });
    const dirs = [run('ts-s-01', t.base), run('go-s-01', t.harness)];
    const opts = {
      runDirs: dirs,
      arm: 'extras-solo',
      libraryDir: f.library,
      generatorDir: f.generator,
      diffTrees: gitTreeDiff(t.repo),
    };
    const out = join(f.root, 'frozen');
    const m = freezeRuns({ ...opts, outDir: out });
    assert.equal(m.treeSha, t.base);
    assert.deepEqual(m.treeShas, [t.base, t.harness]);
    assert.deepEqual(m.harnessDiff, ['tools/qa/proof/solo.mjs']);
    assert.deepEqual(
      verify({
        outDir: armOut(out, 'extras-solo'),
        libraryDir: f.library,
        generatorDir: f.generator,
      }),
      [],
    );

    // Тот же прогон go-s-01, переписанный на дерево с правкой ядра: заморозка — отказ.
    const coreDirs = [dirs[0], run('go-s-01', t.core)];
    assert.throws(
      () => freezeRuns({ ...opts, runDirs: coreDirs, outDir: join(f.root, 'frozen-core') }),
      /различие вне tools\/qa\/: apps\/core\/x\.ts/,
    );
  });
});
