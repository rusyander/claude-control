/**
 * Дорога «один агент» харнесса доказательства (этап 13, P7): сценарий `solo@1`, ссылка в оценке,
 * отказы до стенда, засев библиотеки и пункты `solo:` по журналу и сеансам.
 *
 *   node tools/qa/proof/solo.test.mjs
 *
 * Сценарий сверяется с НАСТОЯЩЕЙ схемой контрактов (`scenarioSchema`, `scenarioProblems`), а засеянный
 * файл читает НАСТОЯЩАЯ библиотека сценариев ядра (`readLibraryScenario`): имя файла и схема судятся
 * там, а не здесь. Журнал и `core-io.jsonl` собраны в форме настоящего прогона.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Схема и библиотека — TS ядра и контрактов: нужен strip-types.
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
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } =
  await import('node:fs');
const { tmpdir } = await import('node:os');
const { join } = await import('node:path');
const solo = await import('./solo.mjs');
const { launchFields } = await import('./roads.mjs');
const REPO = fileURLToPath(new URL('../../..', import.meta.url));
const { scenarioProblems, scenarioSchema } = await import(
  pathToFileURL(join(REPO, 'packages/contracts/src/core/scenario.ts')).href
);
const { readLibraryScenario } = await import(
  pathToFileURL(join(REPO, 'apps/core/src/conductor/scenario/library.ts')).href
);

const roots = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
function temp() {
  const d = mkdtempSync(join(tmpdir(), 'proof-solo-'));
  roots.push(d);
  return d;
}

const PROMPT = 'Запятая как десятичный разделитель для ru.\nВторая строка просьбы.';
const prepared = { title: 'Задача', prompt: PROMPT, repoDir: 'C:/x/repo' };

describe('solo scenario', () => {
  it('parses with the real scenario schema and has no problems', () => {
    const parsed = scenarioSchema.safeParse(solo.soloScenario(prepared));
    assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues));
    assert.deepEqual(scenarioProblems(parsed.data), []);
    assert.deepEqual(
      parsed.data.steps.map((s) => s.id),
      ['work', 'final-gate', 'publish', 'answer-reviewers'],
    );
    // final-gate без ворот: разбора запроса нет, `requirements-covered` не открылись бы никогда
    assert.deepEqual(parsed.data.steps.find((s) => s.id === 'final-gate').gate, []);
  });

  it('work step carries the prompt verbatim', () => {
    const work = solo.soloScenario(prepared).steps.find((s) => s.id === 'work');
    assert.equal(work.knowledge.text, PROMPT);
    assert.equal(work.kind, 'work');
    assert.deepEqual(work.after, []);
  });

  it('solo-no-text sabotage drops the prompt and the scenario stays valid', () => {
    const s = solo.soloScenario(prepared, { sabotage: 'solo-no-text' });
    assert.equal(s.steps.find((x) => x.id === 'work').knowledge.text, undefined);
    assert.equal(scenarioSchema.safeParse(s).success, true);
  });
});

describe('launch fields', () => {
  it('solo goes as a library ref {id, version}; lead stays a preset', () => {
    assert.deepEqual(launchFields(prepared, 'solo').scenario, { id: 'solo', version: 1 });
    assert.deepEqual(launchFields(prepared, 'lead').scenario, { preset: 'lead' });
    assert.equal(launchFields(prepared, 'solo').request, PROMPT);
  });
});

describe('soloRefusal', () => {
  const ok = { preset: 'solo', dry: true };
  const table = [
    ['solo on launch', { opts: ok, road: 'launch' }, null],
    ['lead is not judged', { opts: { preset: 'lead', dry: true }, road: 'queue' }, null],
    ['solo off the launch road', { opts: ok, road: 'queue' }, /launch/],
    ['solo with --pair', { opts: { ...ok, pair: 'on' }, road: 'launch' }, /--pair/],
    ['solo with --local-own', { opts: { ...ok, localOwn: true }, road: 'launch' }, /--local-own/],
    [
      'solo with --intervene',
      { opts: { ...ok, intervene: 'chain-a' }, road: 'launch' },
      /--intervene/,
    ],
    [
      'solo-no-text on a real run',
      { opts: { preset: 'solo', dry: false, sabotage: 'solo-no-text' }, road: 'launch' },
      /--dry/,
    ],
    [
      'solo-no-text without the solo preset',
      { opts: { preset: 'lead', dry: true, sabotage: 'solo-no-text' }, road: 'launch' },
      /--preset solo/,
    ],
    [
      'solo-no-text dry solo',
      { opts: { preset: 'solo', dry: true, sabotage: 'solo-no-text' }, road: 'launch' },
      null,
    ],
  ];
  for (const [name, input, want] of table)
    it(name, () => {
      const got = solo.soloRefusal(input);
      if (want === null) assert.equal(got, null);
      else assert.match(String(got), want);
    });
});

describe('seedScenarios', () => {
  it('writes <home>/scenarios/<id>@<v>.json that the real library reads as a value', async () => {
    const home = temp();
    const files = solo.seedScenarios(home, [solo.soloScenario(prepared)]);
    assert.equal(files.length, 1);
    assert.equal(existsSync(join(home, 'scenarios', 'solo@1.json')), true);
    const got = await readLibraryScenario(join(home, 'scenarios'), { id: 'solo', version: 1 });
    assert.equal(got.kind, 'value', JSON.stringify(got));
    assert.equal(got.scenario.steps[0].knowledge.text, PROMPT);
  });

  it('writes nothing for an empty list', () => {
    const home = temp();
    assert.deepEqual(solo.seedScenarios(home, []), []);
    assert.equal(existsSync(join(home, 'scenarios')), false);
  });
});

// ── пункты solo: ────────────────────────────────────────────────────────────────────────────────

const MARKER = '(work, step work of solo@1, round 0)';
/** Строка журнала в форме настоящего прогона: `step.started` называет шаг сценария `stepDefId`. */
const stepStarted = (stepId, stepDefId, stepKind) => ({
  kind: 'step.started',
  at: 1,
  data: {
    stepId,
    unitId: 'u1',
    stepKind,
    stepDefId,
    round: 0,
    scenario: { id: 'solo', version: 1 },
  },
});
const sessionStarted = (stepId, modelAsked, modelServed, effort = 'high') => ({
  kind: 'session.started',
  at: 2,
  stepId,
  data: { sessionId: `sess-${stepId}`, stepId, modelAsked, modelServed, effort },
});
const unitCreated = (unitId) => ({ kind: 'unit.created', at: 0, data: { unitId } });
const goodLines = (over = {}) => [
  unitCreated('u1'),
  stepStarted('s1', 'work', 'work'),
  sessionStarted(
    's1',
    over.asked ?? 'opus',
    over.served ?? 'claude-opus-5-5',
    over.effort ?? 'high',
  ),
  stepStarted('s2', 'final-gate', 'final-gate'),
  stepStarted('s3', 'publish', 'publish'),
  ...(over.extra ?? []),
];
/** Сеансы задачи с одной отправкой CLI: `data` — JSON хода, как его пишет ядро в `core-io.jsonl`. */
function sessionsWith(text) {
  const dir = join(temp(), 'sessions');
  mkdirSync(join(dir, 'sid-1'), { recursive: true });
  const turn = JSON.stringify({
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text }] },
  });
  writeFileSync(
    join(dir, 'sid-1', 'core-io.jsonl'),
    `${JSON.stringify({ t: 'recv', data: '{}' })}\n${JSON.stringify({ t: 'send', data: turn })}\n`,
  );
  return dir;
}
const brief = (prompt) => `## task\nЗадача\n\n## step\nРабота ${MARKER}\n\n${prompt}\n`;
const by = (checks, what) => checks.find((c) => c.what === what);
const run = (over = {}) =>
  solo.soloChecks({
    lines: over.lines ?? goodLines(),
    sessionsDir: over.sessionsDir ?? sessionsWith(brief(PROMPT)),
    prompt: PROMPT,
    mode: over.mode ?? 'real',
    cliRoute: over.cliRoute ?? false,
  });

describe('soloChecks', () => {
  it('a faithful real run passes every check', async () => {
    const checks = await run();
    assert.deepEqual(
      checks.map((c) => [c.what, c.ok]),
      [
        ['prompt', true],
        ['one unit', true],
        ['steps', true],
        ['model', true],
      ],
      JSON.stringify(checks),
    );
    assert.equal(solo.soloOk(checks), true);
  });

  it('the prompt is found after CRLF normalisation and trimming', async () => {
    const crlf = brief(PROMPT).replaceAll('\n', '\r\n');
    const checks = await run({ sessionsDir: sessionsWith(crlf) });
    assert.equal(by(checks, 'prompt').ok, true);
  });

  it('a brief without the prompt is red', async () => {
    const checks = await run({ sessionsDir: sessionsWith(brief('совсем другой текст')) });
    assert.equal(by(checks, 'prompt').ok, false);
    assert.equal(solo.soloOk(checks), false);
  });

  it('no send of the work step at all is red', async () => {
    const checks = await run({ sessionsDir: sessionsWith('## task\nнет шага') });
    assert.equal(by(checks, 'prompt').ok, false);
    assert.match(by(checks, 'prompt').detail, /нет отправки/);
  });

  it('a missing sessions dir is red, not a crash', async () => {
    const checks = await run({ sessionsDir: join(temp(), 'нет') });
    assert.equal(by(checks, 'prompt').ok, false);
  });

  it('one unit passes, two units are red', async () => {
    assert.equal(by(await run(), 'one unit').ok, true);
    const two = await run({ lines: [...goodLines(), unitCreated('u2')] });
    assert.equal(by(two, 'one unit').ok, false);
    assert.match(by(two, 'one unit').detail, /2/);
  });

  it('a plan step of another scenario is red and named', async () => {
    const checks = await run({ lines: [...goodLines(), stepStarted('s9', 'plan', 'plan')] });
    assert.equal(by(checks, 'steps').ok, false);
    assert.match(by(checks, 'steps').detail, /plan/);
  });

  it('a sonnet request in a real run is red', async () => {
    const checks = await run({ lines: goodLines({ asked: 'sonnet' }) });
    assert.equal(by(checks, 'model').ok, false);
  });

  it('a lower effort or a non-opus served model in a real run is red', async () => {
    assert.equal(by(await run({ lines: goodLines({ effort: 'medium' }) }), 'model').ok, false);
    assert.equal(
      by(await run({ lines: goodLines({ served: 'claude-sonnet-5-5' }) }), 'model').ok,
      false,
    );
  });

  it('the real Claude CLI never names modelServed: the main session turns decide, subagent turns do not count', async () => {
    // P7 29.11: modelServed null на каждом настоящем сеансе — три прогона «один Opus» на opus были
    // красными на пункте model; поданная модель видна только в `turn.usage`.
    const usage = (model, subagent = false) => ({
      kind: 'turn.usage',
      at: 3,
      stepId: 's1',
      data: { sessionId: 'sess-s1', model, subagent },
    });
    const unnamed = (...extra) =>
      goodLines({ extra }).map((l) =>
        l.kind === 'session.started' ? { ...l, data: { ...l.data, modelServed: null } } : l,
      );
    const model = async (lines) => by(await run({ lines }), 'model');
    assert.equal((await model(unnamed(usage('claude-opus-5-5')))).ok, true);
    assert.equal(
      (await model(unnamed(usage('claude-opus-5-5'), usage('claude-haiku-5-5', true)))).ok,
      true,
    );
    const sonnet = await model(unnamed(usage('claude-opus-5-5'), usage('claude-sonnet-5-5')));
    assert.equal(sonnet.ok, false);
    assert.match(sonnet.detail, /claude-opus-5-5\+claude-sonnet-5-5/);
    assert.equal((await model(unnamed(usage('claude-opus-5-5', true)))).ok, false);
    const silent = await model(unnamed());
    assert.equal(silent.ok, false);
    assert.match(silent.detail, /opus\/high\/\?/);
  });

  it('a real run with no session at all is red on model', async () => {
    const lines = goodLines().filter((l) => l.kind !== 'session.started');
    assert.equal(by(await run({ lines }), 'model').ok, false);
  });

  it('the stub route does not judge the model (○), the CLI route does', async () => {
    const sonnet = goodLines({ asked: 'sonnet', served: null });
    assert.equal(by(await run({ lines: sonnet, mode: 'dry' }), 'model').ok, null);
    assert.equal(by(await run({ lines: sonnet, mode: 'dry', cliRoute: true }), 'model').ok, false);
    const opus = goodLines({ served: null });
    assert.equal(by(await run({ lines: opus, mode: 'dry', cliRoute: true }), 'model').ok, true);
    assert.equal(solo.soloOk(await run({ lines: sonnet, mode: 'dry' })), true);
  });
});

describe('recordSolo', () => {
  it('writes solo-scenario.json and the solo block into run.json', async () => {
    const dir = temp();
    const scenario = solo.soloScenario(prepared);
    const runJson = { arm: 'extras-solo' };
    writeFileSync(join(dir, 'run.json'), JSON.stringify(runJson));
    const checks = await run();
    const block = solo.recordSolo(dir, runJson, {
      scenario,
      prompt: PROMPT,
      pin: solo.SOLO_PIN,
      checks,
    });
    const saved = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
    assert.equal(saved.solo.scenario, 'solo@1');
    assert.equal(saved.solo.promptBytes, Buffer.byteLength(PROMPT, 'utf8'));
    assert.deepEqual(saved.solo.pin, { model: 'opus', effort: 'high' });
    assert.equal(saved.solo.checks.length, 4);
    assert.match(block.scenarioSha256, /^[0-9a-f]{64}$/);
    assert.equal(existsSync(join(dir, 'solo-scenario.json')), true);
  });
});

describe('rejudgeSolo', () => {
  const previous = [
    { what: 'prompt', ok: true },
    { what: 'one unit', ok: true },
    { what: 'steps', ok: true },
    { what: 'model', ok: false, detail: 'work: opus/high/?' },
  ];
  // Каталог настоящего прогона, как его пишет proof-run: run.json, task/request.md, журнал, сеансы.
  function runDir({ mode = 'real', request = PROMPT, served = 'claude-opus-5-5' } = {}) {
    const dir = temp();
    mkdirSync(join(dir, 'task', 'sessions', 'sid-1'), { recursive: true });
    writeFileSync(
      join(dir, 'run.json'),
      JSON.stringify({
        mode,
        solo: { scenario: 'solo@1', promptBytes: Buffer.byteLength(PROMPT), checks: previous },
      }),
    );
    writeFileSync(join(dir, 'task', 'request.md'), request);
    const lines = goodLines({
      extra: [
        { kind: 'turn.usage', at: 3, stepId: 's1', data: { sessionId: 'sess-s1', model: served } },
      ],
    }).map((l) =>
      l.kind === 'session.started' ? { ...l, data: { ...l.data, modelServed: null } } : l,
    );
    writeFileSync(
      join(dir, 'task', 'journal.jsonl'),
      `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`,
    );
    const turn = JSON.stringify({
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: brief(PROMPT) }] },
    });
    writeFileSync(
      join(dir, 'task', 'sessions', 'sid-1', 'core-io.jsonl'),
      `${JSON.stringify({ t: 'send', data: turn })}\n`,
    );
    return dir;
  }

  it('re-judges from the run own journal and sessions; the previous checks and the reason stay in solo.rejudged', async () => {
    const dir = runDir();
    const block = await solo.rejudgeSolo(dir, { reason: 'served из turn.usage', now: () => 'T' });
    assert.equal(solo.soloOk(block.checks), true, JSON.stringify(block.checks));
    const saved = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
    assert.deepEqual(saved.solo.rejudged, [{ at: 'T', reason: 'served из turn.usage', previous }]);
    assert.equal(saved.solo.scenario, 'solo@1');
    // Пересуд не делает зелёным то, что было красным по делу: sonnet в ходах остаётся красным.
    const red = await solo.rejudgeSolo(runDir({ served: 'claude-sonnet-5-5' }), { reason: 'r' });
    assert.equal(solo.soloOk(red.checks), false);
  });

  it('refuses a dry run, a request that is not the recorded prompt, a missing reason', async () => {
    await assert.rejects(solo.rejudgeSolo(runDir({ mode: 'dry' }), { reason: 'r' }), /настоящего/);
    await assert.rejects(
      solo.rejudgeSolo(runDir({ request: 'другое' }), { reason: 'r' }),
      /promptBytes/,
    );
    await assert.rejects(solo.rejudgeSolo(runDir(), { reason: '' }), /причина/);
  });
});
