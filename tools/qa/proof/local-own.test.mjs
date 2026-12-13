/**
 * Плечо P11 (своя модель) прогона доказательства — чистые части, которые судят прогон:
 *
 *   node --test tools/qa/proof/local-own.test.mjs
 *
 * Наложение проверяется схемой раздела `routes` из контрактов (тот же суд, что у читателя ядра),
 * аргументы модели — кодом панели (`serverArgs` → `presetArgsOf`), не своей копией.
 */
import assert from 'node:assert/strict';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, describe, it } from 'node:test';
import { filetimeFromMs } from '../../../apps/server/src/lib/kill-tree.mjs';
import {
  KIT_REPO,
  liveFakeRunners,
  parseNvidiaVram,
  parseTasklist,
  readCatalog,
} from '../local-model-kit.mjs';
import { writeGguf } from '../stub-llama.mjs';
import { keepLoadLogs, loadLogPath } from './llama-load-logs.mjs';
import {
  cleanupLocalLeg,
  ctxFit,
  eventsFromLlamaLog,
  eventsFromRequestLog,
  feedStaleness,
  frontPortNot,
  idleSlotPolls,
  llamaLeftVerdict,
  localArmOf,
  localOwnFits,
  localOwnOverlay,
  localRows,
  ownAlive,
  ownKnown,
  ownModelOf,
  P11_MODEL,
  p11Shape,
  parseServerRef,
  prepareLocalLeg,
  presetArgsFor,
  releaseFacts,
  routeCoverage,
  slotsFromLoadLogs,
  vramVerdict,
} from './local-own.mjs';
import { taskRouteOf } from './roads.mjs';
import { mergeOverlay } from './stand.mjs';

const roots = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), 'proof-local-'));
  roots.push(d);
  return d;
};

const S1 = '01900000-0000-7000-8000-000000000001';
const S2 = '01900000-0000-7000-8000-000000000002';
const usage = (sessionId, input, extra = {}) => ({
  kind: 'turn.usage',
  data: {
    sessionId,
    messageId: `m-${Math.random()}`,
    input,
    cacheRead: 0,
    cacheWrite: 0,
    output: 5,
    routeId: 'local:own',
    model: 'qwen3.8:27b',
    subagent: false,
    remainder: false,
    ...extra,
  },
});
const created = (rid, kind, ref) => ({
  kind: 'resource.created',
  data: { rid, kind, owner: 'core', release: 'task-end', ref },
});
const verified = (rid) => ({ kind: 'resource.verified', data: { rid, fact: 'ok' } });
const SERVER_REF = 'pid 4242 start 133000000000000000 http://127.0.0.1:53111';

describe('P11 overlay and task route', () => {
  const entry = readCatalog().models.find((m) => m.tag === P11_MODEL.tag);
  const shape = p11Shape({
    entry,
    file: 'C:/models/Qwen3.8-27B-UD-Q4_K_XL.gguf',
    quant: P11_MODEL.quant,
    context: P11_MODEL.context,
    kvCache: P11_MODEL.kvCache,
    // Заголовок настоящего файла (readGgufFacts, замер ревью): qwen35, рекуррентная, nextn 1.
    facts: { recurrent: true, nextn: 1 },
    mtpSafe: true,
  });

  it('the MTP draft only on a build where it does not crash the server: same header, unsafe build — no --spec-type', async () => {
    const unsafe = p11Shape({
      entry,
      file: 'C:/models/Qwen3.8-27B-UD-Q4_K_XL.gguf',
      quant: P11_MODEL.quant,
      context: P11_MODEL.context,
      kvCache: P11_MODEL.kvCache,
      facts: { recurrent: true, nextn: 1 },
    });
    assert.equal(unsafe.mtp, false);
    const args = await presetArgsFor(unsafe, 'C:/tmp/slots');
    assert.equal(args['spec-type'], undefined);
    assert.equal(args['cache-reuse'], undefined);
  });

  it('recurrent and MTP come from the GGUF header like the panel: no --cache-reuse for a recurrent model', async () => {
    const args = await presetArgsFor(shape, 'C:/tmp/slots');
    assert.equal(shape.recurrent, true);
    assert.equal(shape.mtp, true);
    assert.equal(args['cache-reuse'], undefined);
    assert.equal(args['spec-type'], 'draft-mtp');
    const plain = p11Shape({ entry, file: 'x.gguf', quant: 'q', context: 1, kvCache: 'q4_0' });
    assert.equal(plain.recurrent, false);
    assert.equal(plain.mtp, false);
    const attention = await presetArgsFor({ ...shape, recurrent: false, mtp: false }, 'C:/tmp/s');
    assert.equal(attention['cache-reuse'], '256');
    assert.equal(attention['spec-type'], undefined);
  });

  it('model args come from the panel builder: 96k window, q4 KV both, whole model on the card, log file', async () => {
    const args = await presetArgsFor(shape, 'C:/tmp/slots');
    const model = ownModelOf({
      shape,
      sizeBytes: 17_559_178_144,
      presetArgs: args,
      logFile: 'C:/tmp/m.log',
    });
    assert.equal(model.id, 'qwen3.8:27b');
    assert.equal(model.contextTokens, 98_304);
    assert.equal(model.tools, true);
    assert.equal(model.args['ctx-size'], '98304');
    assert.equal(model.args['cache-type-k'], 'q4_0');
    assert.equal(model.args['cache-type-v'], 'q4_0');
    assert.equal(model.args['n-gpu-layers'], '999');
    assert.equal(model.args['log-file'], 'C:/tmp/m.log');
    assert.equal(model.args['slot-save-path'], 'C:/tmp/slots');
    // Адрес и порт — дело маршрутизатора ядра, в пресет не идут.
    assert.equal(model.args.port, undefined);
    assert.equal(model.args.host, undefined);
  });

  it('overlay passes the routes schema of the core config and merges over an arm overlay', async () => {
    const { routesSectionSchema } = await import(
      pathToFileURL(join(KIT_REPO, 'packages/contracts/src/core/config.ts')).href
    );
    const model = ownModelOf({
      shape,
      sizeBytes: 100,
      presetArgs: await presetArgsFor(shape, 'C:/tmp/slots'),
    });
    const overlay = localOwnOverlay({
      server: { command: process.execPath, leadArgs: ['C:/x/fake-router.mjs'] },
      model,
    });
    const parsed = routesSectionSchema.safeParse(overlay.routes);
    assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues));
    assert.deepEqual(overlay.routes.localOwn.server, {
      command: process.execPath,
      leadArgs: ['C:/x/fake-router.mjs'],
    });
    const merged = mergeOverlay(
      { routes: { stub: [{ name: 'proof', script: ['x'] }] }, lead: { a: 1 } },
      overlay,
    );
    assert.equal(merged.routes.stub[0].name, 'proof');
    assert.equal(merged.routes.localOwn.models[0].id, 'qwen3.8:27b');
    assert.deepEqual(merged.lead, { a: 1 });
    assert.throws(() => localOwnOverlay({ server: {}, model }), /server\.command/);
    assert.throws(
      () => localOwnOverlay({ server: { command: 'x' }, model: { ...model, sizeBytes: 0 } }),
      /sizeBytes/,
    );
  });

  it('task route: local leg goes to local:own with its model, dry to the stub, real CLI nowhere', () => {
    assert.deepEqual(taskRouteOf({ dry: true, local: { modelId: 'qwen3.8:27b' } }), {
      allowedRoutes: [
        { adapter: 'claude', route: { kind: 'local', id: 'local:own' }, modelPattern: '*' },
      ],
      model: 'qwen3.8:27b',
    });
    assert.equal(taskRouteOf({ dry: true }).allowedRoutes[0].route.id, 'stub:proof');
    assert.equal(taskRouteOf({ dry: true }).model, 'stub-model');
    assert.equal(taskRouteOf({ dry: false }), null);
  });

  it('real mode without ALLOW_LOCAL_MODEL=1 is refused before anything is read', async () => {
    const got = await prepareLocalLeg({ real: true, workDir: temp(), env: {} });
    assert.match(got.refused, /^Не проверено: .*ALLOW_LOCAL_MODEL=1/);
  });
});

describe('P11 card protocol verdicts', () => {
  it('VRAM: growth over +200 MiB fails, any drop passes, unread is not a pass', () => {
    assert.equal(vramVerdict(1000, 1200).ok, true);
    assert.equal(vramVerdict(1000, 800).ok, true);
    assert.equal(vramVerdict(1000, 1201).ok, false);
    // Память вернулась ниже исходной (чужой процесс освободил свою) — не утечка: P11 13.11, −2327.
    assert.equal(vramVerdict(1000, 799).ok, true);
    assert.equal(vramVerdict(1000, 799).delta, -201);
    const drop = vramVerdict(5000, 2673);
    assert.equal(drop.ok, true);
    assert.equal(drop.delta, -2327);
    assert.equal(vramVerdict(0, 1024).ok, false);
    const unread = vramVerdict(1000, null);
    assert.equal(unread.ok, false);
    assert.equal(unread.measured, false);
  });

  it('VRAM drift (P11 15.11): growth below half the model footprint with no llama process passes, naming the numbers; half or more, or llama alive, or no peak, fails', () => {
    // Прогон P11 15.11: до 2167, пик ~20600 (модель 18 ГиБ), после 2665 — +498 без llama-процессов.
    const desktop = vramVerdict(2167, 2665, 200, { peakMiB: 20_600, noLlama: true });
    assert.equal(desktop.ok, true);
    assert.equal(desktop.footprint, 18_433);
    assert.match(
      desktop.detail,
      /разница \+498 МиБ .*след модели 18433 МиБ, рост меньше половины следа, llama-процессов нет — рост чужих программ, не утечка$/,
    );
    // Сбежавший потомок держит почти весь след — утечка.
    const child = vramVerdict(2167, 20_000, 200, { peakMiB: 20_600, noLlama: true });
    assert.equal(child.ok, false);
    assert.match(child.detail, /след модели 18433 МиБ, рост от половины следа$/);
    // Граница: ровно половина следа — утечка, на МиБ меньше — дрейф.
    assert.equal(vramVerdict(1000, 2000, 200, { peakMiB: 3000, noLlama: true }).ok, false);
    assert.equal(vramVerdict(1000, 1999, 200, { peakMiB: 3000, noLlama: true }).ok, true);
    // llama-процесс жив или не прочитан — дрейфом не объяснить.
    const alive = vramVerdict(2167, 2665, 200, { peakMiB: 20_600, noLlama: false });
    assert.equal(alive.ok, false);
    assert.match(alive.detail, /llama-процессы не исключены$/);
    // Пика нет (не прочитан) — правило прежнее.
    assert.equal(vramVerdict(2167, 2665, 200, { noLlama: true }).ok, false);
    assert.equal(vramVerdict(2167, 2665).ok, false);
  });

  it('llama-server left: none passes, any left or an unread list fails; tasklist CSV parsed', () => {
    assert.equal(llamaLeftVerdict({ own: [], foreign: [] }).ok, true);
    assert.equal(
      llamaLeftVerdict({ own: [{ pid: 7, name: 'llama-server.exe' }], foreign: [] }).ok,
      false,
    );
    assert.equal(llamaLeftVerdict(null).ok, false);
    // Старая форма (голый список) — не прочитано, а не «пусто».
    assert.equal(llamaLeftVerdict([]).ok, false);
    assert.deepEqual(
      parseTasklist('INFO: No tasks are running which match the specified criteria.\r\n'),
      [],
    );
    assert.deepEqual(
      parseTasklist(
        '"llama-server.exe","1234","Console","1","2,048 K"\r\n"llama-server.exe","99","Console","1","10 K"\r\n',
      ),
      [
        { pid: 1234, name: 'llama-server.exe' },
        { pid: 99, name: 'llama-server.exe' },
      ],
    );
    assert.deepEqual(parseNvidiaVram('1500, 24564, 23064\n'), {
      usedMiB: 1500,
      totalMiB: 24564,
      freeMiB: 23064,
      gpus: 1,
    });
    assert.equal(parseNvidiaVram('NVIDIA-SMI has failed'), null);
  });

  it('base context: largest first-turn prompt of a session must fit the window', () => {
    const lines = [
      usage(S1, 30_000, { cacheRead: 2_000 }),
      usage(S1, 120_000),
      usage(S2, 41_000),
      usage(S2, 500_000, { remainder: true }),
      usage(S2, 90_000, { subagent: true }),
    ];
    const fit = ctxFit(lines, 98_304);
    assert.equal(fit.ok, true);
    // У каждого агента своя база: S1, S2 и подагент S2 (его первый ход — 90 000).
    assert.equal(fit.baseTokens, 90_000);
    assert.equal(fit.agents, 3);
    assert.equal(fit.peakTokens, 120_000);
    assert.equal(ctxFit([usage(S1, 98_305)], 98_304).ok, false);
    assert.equal(ctxFit([usage(S1, 98_304)], 98_304).ok, true);
    assert.equal(ctxFit([], 98_304).ok, false);
  });

  it('base context: a refused first turn (zero prompt) of any agent fails even when another fits', () => {
    const zero = ctxFit([usage(S1, 0), usage(S1, 50_000), usage(S2, 40_000)], 98_304);
    assert.equal(zero.ok, false);
    assert.deepEqual(zero.zero, [S1]);
    assert.match(zero.detail, /без промпта на первом ходу: 1/);
    // Первая строка сеанса — подагента: база главного — его ПЕРВЫЙ собственный ход, у подагента своя.
    const sub = { subagent: true, parentToolUseId: 'toolu_1' };
    const subFirst = ctxFit([usage(S1, 10, sub), usage(S1, 20_000), usage(S1, 99_000)], 98_304);
    assert.equal(subFirst.ok, true);
    assert.equal(subFirst.baseTokens, 20_000);
    const subOver = ctxFit([usage(S1, 1_000), usage(S1, 99_000, sub)], 98_304);
    assert.equal(subOver.ok, false);
    assert.equal(subOver.baseTokens, 99_000);
  });

  it('base context: a session the model never answered is named, not judged; none answered is unmeasured', () => {
    const none = { output: 0 };
    // S2 — все ходы отказ 400 (модель упала): его база не мерилась, судится только S1.
    const mixed = ctxFit([usage(S1, 30_000), usage(S2, 0, none), usage(S2, 0, none)], 98_304);
    assert.equal(mixed.ok, true);
    assert.equal(mixed.agents, 1);
    assert.deepEqual(mixed.silent, [S2]);
    assert.deepEqual(mixed.zero, []);
    assert.match(mixed.detail, /без ответа модели, не судились: 1/);
    // Ни одному агенту модель не ответила — не измерено, и это не зелёный.
    const all = ctxFit([usage(S1, 0, none), usage(S2, 0, none)], 98_304);
    assert.equal(all.ok, false);
    assert.equal(all.measured, false);
    assert.deepEqual(all.silent, [S1, S2]);
    // Нулевой первый ход, а ответ пришёл позже — по-прежнему провал строки базы.
    const late = ctxFit([usage(S1, 0, none), usage(S1, 40_000)], 98_304);
    assert.equal(late.ok, false);
    assert.deepEqual(late.zero, [S1]);
    assert.deepEqual(late.silent, []);
  });

  it('whole task on local:own: one foreign turn, one refused turn or no turns fails', () => {
    assert.equal(routeCoverage([usage(S1, 10), usage(S2, 10)]).ok, true);
    const mixed = routeCoverage([usage(S1, 10), usage(S2, 10, { routeId: 'cli-login:claude' })]);
    assert.equal(mixed.ok, false);
    assert.deepEqual(mixed.foreign, ['cli-login:claude/qwen3.8:27b']);
    assert.equal(routeCoverage([]).ok, false);
    // Отказ API (400 «model … is not loaded») CLI пишет ходом с нулевым расходом — не ход модели.
    const refused = routeCoverage([usage(S1, 10), usage(S1, 0, { output: 0 })]);
    assert.equal(refused.ok, false);
    assert.equal(refused.empty, 1);
    assert.equal(routeCoverage([usage(S1, 0, { output: 3 })]).ok, true);
  });

  it('release: every model resource verified and unload before stop; leak or reverse order fails', () => {
    assert.deepEqual(parseServerRef(SERVER_REF), {
      pid: 4242,
      start: '133000000000000000',
      origin: 'http://127.0.0.1:53111',
      port: 53111,
    });
    const base = [
      created('r1', 'model-slot', 'slot:gpu'),
      created('r2', 'model-server', SERVER_REF),
      created('r3', 'model-load', 'qwen3.8:27b@http://127.0.0.1:53111'),
    ];
    const good = releaseFacts([...base, verified('r3'), verified('r2'), verified('r1')]);
    assert.equal(good.ok, true);
    assert.equal(good.servers[0].port, 53111);
    assert.equal(good.servers[0].pid, 4242);
    const reversed = releaseFacts([...base, verified('r2'), verified('r3'), verified('r1')]);
    assert.equal(reversed.ok, false);
    assert.equal(reversed.unloadFirst, false);
    const leaked = releaseFacts([
      ...base,
      verified('r3'),
      { kind: 'resource.leak', data: { rid: 'r2', reason: 'vram not back' } },
      verified('r1'),
    ]);
    assert.equal(leaked.ok, false);
    assert.match(leaked.open[0], /model-server leak: vram not back/);
    assert.equal(releaseFacts([...base, verified('r3')]).ok, false);
    assert.equal(releaseFacts([]).ok, false);
    // Сервер без загрузки и загрузка без сервера — не «освобождение подтверждено».
    const noLoad = releaseFacts([base[1], verified('r2')]);
    assert.equal(noLoad.ok, false);
    assert.equal(noLoad.unloadFirst, false);
    const noServer = releaseFacts([base[2], verified('r3')]);
    assert.equal(noServer.ok, false);
  });

  it('release order is judged per lease: load paired with its own server by origin', () => {
    const A = 'http://127.0.0.1:53111';
    const B = 'http://127.0.0.1:53222';
    const two = [
      created('s1', 'model-server', `pid 1 start 11 ${A}`),
      created('l1', 'model-load', `qwen3.8:27b@${A}`),
    ];
    const second = [
      created('s2', 'model-server', `pid 2 start 22 ${B}`),
      created('l2', 'model-load', `qwen3.8:27b@${B}`),
    ];
    const good = releaseFacts([
      ...two,
      verified('l1'),
      verified('s1'),
      ...second,
      verified('l2'),
      verified('s2'),
    ]);
    assert.equal(good.ok, true);
    assert.equal(good.unloadFirst, true);
    // Первая аренда: остановка подтверждена раньше выгрузки — последний сервер это не прячет.
    const hidden = releaseFacts([
      ...two,
      verified('s1'),
      ...second,
      verified('l1'),
      verified('l2'),
      verified('s2'),
    ]);
    assert.equal(hidden.unloadFirst, false);
    assert.equal(hidden.ok, false);
    // Загрузка на чужом адресе — пары нет.
    const stray = releaseFacts([
      two[0],
      created('l9', 'model-load', `qwen3.8:27b@${B}`),
      verified('l9'),
      verified('s1'),
    ]);
    assert.equal(stray.unloadFirst, false);
  });

  it('/slots polls while idle: in-flight polls and one per gap edge are fine, more are counted', () => {
    const E = (e) => ({ e });
    const busy = [E('slots'), E('start'), E('slots'), E('slots'), E('end'), E('slots')];
    assert.deepEqual(idleSlotPolls(busy), {
      measured: true,
      ok: true,
      idle: 0,
      total: 4,
      requests: 1,
    });
    const leaking = [
      E('start'),
      E('end'),
      E('slots'),
      E('slots'),
      E('slots'),
      E('start'),
      E('end'),
    ];
    assert.equal(idleSlotPolls(leaking).idle, 1);
    assert.equal(idleSlotPolls(leaking).ok, false);
    const trailing = [E('start'), E('end'), E('slots'), E('slots')];
    assert.equal(idleSlotPolls(trailing).idle, 1);
    assert.equal(idleSlotPolls([E('slots')]).measured, false);
    assert.equal(idleSlotPolls([E('slots')]).ok, false);
  });

  it('request and llama logs turn into poll events; slot save and health are not polls', () => {
    const log = [
      { t: 1, phase: 'in', m: 'GET', p: '/slots?model=qwen3.8%3A27B' },
      { t: 2, phase: 'in', m: 'POST', p: '/v1/messages?beta=true' },
      { t: 3, phase: 'in', m: 'POST', p: '/slots/0?action=save' },
      { t: 4, phase: 'in', m: 'GET', p: '/health' },
      { t: 5, phase: 'out', m: 'POST', p: '/v1/messages?beta=true' },
    ]
      .map((r) => JSON.stringify(r))
      .join('\n');
    assert.deepEqual(
      eventsFromRequestLog(`${log}\nnot json\n`).map((x) => x.e),
      ['slots', 'start', 'end'],
    );
    const llama = [
      'srv  log_server_r: request: GET /slots 127.0.0.1 200',
      'slot launch_slot_: id  0 | task 0 | processing task',
      'slot      release: id  0 | task 0 | stop processing: n_tokens = 40',
      'srv  log_server_r: request: GET /slots?model=x 127.0.0.1 200',
    ].join('\n');
    const read = eventsFromLlamaLog(llama);
    assert.equal(read.logsRequests, true);
    assert.deepEqual(
      read.events.map((x) => x.e),
      ['slots', 'start', 'end', 'slots'],
    );
    assert.equal(eventsFromLlamaLog('slot x | processing task').logsRequests, false);
  });

  it('feed staleness only from samples with a request in flight', () => {
    const got = feedStaleness([
      { at: 1000, inFlight: 0, lastMoveAt: 0, phase: 'idle' },
      { at: 2000, inFlight: 1, lastMoveAt: 1900, phase: 'prompt' },
      { at: 2500, inFlight: 1, lastMoveAt: 1900, phase: 'generating' },
      { at: 3000, inFlight: 1, lastMoveAt: 2950, phase: 'generating' },
    ]);
    assert.equal(got.measured, true);
    assert.equal(got.medianMs, 100);
    assert.equal(got.maxMs, 600);
    assert.deepEqual(got.phases, ['idle', 'prompt', 'generating']);
    assert.equal(feedStaleness([{ at: 1, inFlight: 0, lastMoveAt: 0 }]).measured, false);
  });

  const FRONT = 50001;
  const greenFacts = () => ({
    mode: 'real',
    frontPort: FRONT,
    front: { port: FRONT, listening: true },
    coverage: { ok: true, detail: '' },
    trapRequests: 0,
    release: { ok: true, detail: '', servers: [{ port: 53111, pid: 1 }] },
    left: llamaLeftVerdict({ own: [], foreign: [] }),
    vram: vramVerdict(0, 0),
    ctx: ctxFit([usage(S1, 10)], 98_304),
    slots: { measured: true, ok: true, idle: 0, total: 2, requests: 3 },
    feed: { measured: true, detail: 'медиана 100 мс' },
  });
  const ROWS = ['ports', 'coverage', 'trap', 'release', 'left', 'vram', 'ctx', 'slots', 'feed'];
  const rowOf = (facts, key) => localRows(facts)[ROWS.indexOf(key)];

  it('leg rows: all green facts pass; each fact flipped alone fails exactly its own row', () => {
    const facts = greenFacts();
    const rows = localRows(facts);
    assert.equal(rows.length, ROWS.length);
    assert.equal(
      rows.every((r) => r.ok),
      true,
    );
    const flips = {
      ports: { front: { port: FRONT, listening: false } },
      coverage: { coverage: { ok: false, detail: 'без ответа модели: 8' } },
      trap: { trapRequests: 1 },
      release: { release: { ...facts.release, ok: false } },
      left: {
        left: llamaLeftVerdict({ own: [{ pid: 7, name: 'llama-server.exe' }], foreign: [] }),
      },
      vram: { vram: vramVerdict(0, 1024) },
      ctx: { ctx: ctxFit([usage(S1, 0)], 98_304) },
      slots: { slots: { measured: true, ok: false, idle: 3, total: 9, requests: 3 } },
      feed: { feed: { measured: false, detail: 'лента ни разу не застала запрос в полёте' } },
    };
    for (const key of ROWS) {
      const got = localRows({ ...facts, ...flips[key] });
      const bad = got.map((r, i) => (r.ok ? null : ROWS[i])).filter(Boolean);
      assert.deepEqual(bad, [key], `flip ${key}`);
    }
  });

  it('ports row: the port the core bound must be the chosen one, listening, never 11435; a server must exist', () => {
    const facts = greenFacts();
    assert.equal(
      rowOf({ ...facts, frontPort: 11435, front: { port: 11435, listening: true } }, 'ports').ok,
      false,
    );
    assert.equal(rowOf({ ...facts, front: { port: 11435, listening: true } }, 'ports').ok, false);
    assert.equal(rowOf({ ...facts, front: null }, 'ports').ok, false);
    // Ядро слушало другой свободный порт, не выбранный харнессом, — переменная до ядра не дошла.
    assert.equal(
      rowOf({ ...facts, front: { port: FRONT + 1, listening: true } }, 'ports').ok,
      false,
    );
    assert.match(rowOf({ ...facts, front: null }, 'ports').detail, /не прочитан/);
    const port11435 = { ...facts.release, servers: [{ port: 11435 }] };
    assert.equal(rowOf({ ...facts, release: port11435 }, 'ports').ok, false);
    assert.equal(
      rowOf({ ...facts, release: { ...facts.release, servers: [] } }, 'ports').ok,
      false,
    );
  });

  it('foreign llama-server: left and VRAM rows are unmeasured and fail, own leftovers fail outright', () => {
    const facts = greenFacts();
    const foreign = llamaLeftVerdict({ own: [], foreign: [{ pid: 9, name: 'llama-server.exe' }] });
    assert.equal(foreign.ok, false);
    assert.equal(foreign.measured, false);
    const rows = localRows({ ...facts, left: foreign });
    for (const key of ['left', 'vram']) {
      assert.equal(rows[ROWS.indexOf(key)].ok, false, key);
      assert.equal(rows[ROWS.indexOf(key)].measured, false, key);
    }
    assert.match(rows[ROWS.indexOf('vram')].detail, /чужой llama-server pid 9/);
    const own = llamaLeftVerdict({ own: [{ pid: 7, name: 'llama-server.exe' }], foreign: [] });
    assert.equal(own.ok, false);
    assert.equal(own.measured, true);
    assert.equal(llamaLeftVerdict(null).ok, false);
    assert.equal(llamaLeftVerdict(null).measured, false);
  });

  it('polls and feed: no poll at all or a dead feed fails the real leg, is only unmeasured on the fake one', () => {
    const facts = greenFacts();
    const none = { measured: true, ok: true, idle: 0, total: 0, requests: 40 };
    const real = rowOf({ ...facts, slots: none }, 'slots');
    assert.equal(real.ok, false);
    assert.equal(real.measured, false);
    const fake = rowOf({ ...facts, mode: 'fake', slots: none }, 'slots');
    assert.equal(fake.ok, true);
    assert.equal(fake.measured, false);
    const noLog = { measured: false, reason: 'журнал сервера не пишет запросы' };
    assert.equal(rowOf({ ...facts, slots: noLog }, 'slots').ok, true);
    assert.equal(rowOf({ ...facts, slots: noLog }, 'slots').measured, false);
    const dead = { measured: false, detail: 'лента ни разу не застала запрос в полёте' };
    assert.equal(rowOf({ ...facts, feed: dead }, 'feed').ok, false);
    assert.equal(rowOf({ ...facts, mode: 'fake', feed: dead }, 'feed').ok, true);
    assert.equal(rowOf({ ...facts, mode: 'fake', feed: dead }, 'feed').measured, false);
  });
});

describe('P11 own processes, preflight, front port, arms', () => {
  // Снимок процессов: время создания — тики FILETIME; старт Windows в журнале — то же число.
  const T0 = filetimeFromMs(1_800_000_000_000);
  const tick = (ms) => T0 + BigInt(ms) * 10_000n;
  const server = (pid, ms, rid = 'rid-srv') => ({
    pid,
    start: String(tick(ms)),
    port: 53111,
    rid,
  });
  /** Поиск ядра по метке дерева: `marks` — rid → pid с меткой; имя метки сверяется. */
  const sweepOver = (marks) => async (name, value) => {
    assert.equal(name, 'AGENTDECK_TREE');
    return { value: (marks[value] ?? []).map((pid) => ({ pid, start: 'x' })) };
  };

  it('own processes: journal server of the same identity, its children and orphans of a dead server', () => {
    const known = ownKnown([server(100, 0)], 'win32');
    assert.deepEqual([...known], [[100, tick(0)]]);
    const table = [
      { pid: 100, ppid: 1, created: tick(0) },
      { pid: 101, ppid: 100, created: tick(50) },
      { pid: 555, ppid: 1, created: tick(10) },
    ];
    assert.deepEqual(ownAlive(table, known, 'win32').sort(), [100, 101]);
    // Номер сервера занял другой процесс (создан позже записанного старта) — не наш, его ребёнок тоже.
    const reused = [
      { pid: 100, ppid: 1, created: tick(9_000) },
      { pid: 102, ppid: 100, created: tick(9_100) },
    ];
    assert.deepEqual(ownAlive(reused, known, 'win32'), []);
    // Хранитель умер, его llama-server жив (создан после него): сирота наша только с меткой дерева.
    const orphan = [{ pid: 103, ppid: 100, created: tick(70) }];
    assert.deepEqual(ownAlive(orphan, known, 'win32', new Set([103])), [103]);
    assert.deepEqual(ownAlive(orphan, known, 'win32'), []);
    // Номер хранителя отдан запускающему процессу, тот запустил llama-server человека и вышел:
    // ppid указывает на мёртвый номер хранителя, метки нет — не наш (раньше брался как сирота).
    const launched = [{ pid: 900, ppid: 100, created: tick(600_000) }];
    assert.deepEqual(ownAlive(launched, known, 'win32'), []);
    // Метка, но процесс родился раньше хранителя — не его потомок.
    assert.deepEqual(
      ownAlive([{ pid: 104, ppid: 1, created: tick(-60_000) }], known, 'win32', new Set([104])),
      [],
    );
    // Старт не разобрать — личность не доказать: такого не снимаем и не считаем своим.
    assert.equal(ownKnown([{ pid: 100, start: 'x' }], 'win32').size, 0);
  });

  it('fake runners count only while the pid still belongs to the process that wrote <pid>.json', () => {
    const dir = temp();
    const at = 1_800_000_000_000;
    writeFileSync(join(dir, '200.json'), JSON.stringify({ pid: 200, bytes: 5, writtenAt: at }));
    writeFileSync(join(dir, '201.json'), JSON.stringify({ pid: 201, bytes: 7, writtenAt: at }));
    const table = [
      { pid: 200, ppid: 1, created: filetimeFromMs(at - 500) },
      { pid: 201, ppid: 1, created: filetimeFromMs(at + 60_000) },
    ];
    assert.deepEqual(liveFakeRunners(dir, table), [
      { pid: 200, bytes: 5, created: filetimeFromMs(at - 500) },
    ]);
    assert.deepEqual(liveFakeRunners(dir, []), []);
  });

  it('front port: never 11435 and never the reserved 5170-5180, whatever the free port source says', async () => {
    const seq = [11435, 5175, 50001];
    assert.equal(await frontPortNot(11435, async () => seq.shift()), 50001);
    await assert.rejects(
      frontPortNot(11435, async () => 11435),
      /свободный порт/,
    );
  });

  it('local-own: only one S task on a single-task road; arms keep local runs apart, sabotage included', () => {
    assert.equal(localOwnFits({ cls: 'S', road: 'launch' }), null);
    assert.equal(localOwnFits({ cls: 'S', road: 'backend-launch' }), null);
    assert.match(localOwnFits({ cls: 'XL', road: 'launch' }), /задача S/);
    assert.match(localOwnFits({ cls: 'S', road: 'group' }), /дорог/);
    assert.equal(localArmOf({ dry: true }), 'local-dry');
    assert.equal(localArmOf({ dry: false }), 'local');
    assert.equal(localArmOf({ dry: true, sabotage: 'drop-ref' }), 'local-dry-sabotage');
    assert.equal(localArmOf({ dry: false, sabotage: 'drop-ref' }), 'local-sabotage');
  });

  /** Корень моделей панели в temp: файл модели каталога (заголовок как у настоящего) и сборка. */
  function modelsRoot(buildTag = 'b1') {
    const root = temp();
    const entry = readCatalog().models.find((m) => m.tag === P11_MODEL.tag);
    const q = entry.quants.find((x) => x.id === P11_MODEL.quant);
    writeGguf(join(root, 'models', ...entry.repo.split('/'), q.file), {
      arch: 'qwen35',
      nextn: 1,
      ssm: true,
    });
    const build = join(root, 'runtime', `llama-${buildTag}`);
    mkdirSync(build, { recursive: true });
    for (const name of ['llama-server.exe', 'llama-server']) writeFileSync(join(build, name), '');
    return root;
  }

  it('real preflight: a running llama-server or no nvidia-smi refuses before the stand', async () => {
    const root = modelsRoot();
    const env = { ALLOW_LOCAL_MODEL: '1' };
    const vram = () => ({ usedMiB: 500, totalMiB: 24_000, freeMiB: 23_500, gpus: 1 });
    const busy = await prepareLocalLeg({
      real: true,
      workDir: temp(),
      modelsRoot: root,
      env,
      impl: { nvidiaVram: vram, llamaProcesses: () => [{ pid: 77, name: 'llama-server.exe' }] },
    });
    assert.match(busy.refused, /карта не свободна.*pid 77/);
    const blind = await prepareLocalLeg({
      real: true,
      workDir: temp(),
      modelsRoot: root,
      env,
      impl: { nvidiaVram: () => null, llamaProcesses: () => [] },
    });
    assert.match(blind.refused, /nvidia-smi/);
    const unread = await prepareLocalLeg({
      real: true,
      workDir: temp(),
      modelsRoot: root,
      env,
      impl: { nvidiaVram: vram, llamaProcesses: () => null },
    });
    assert.match(unread.refused, /список процессов/);
  });

  /** Настоящее плечо на подменённых чтениях: машина, снимок, метки, сигналы — всё в руках теста. */
  async function realLeg(buildTag) {
    const io = { machine: [], table: [], marks: {}, signals: [] };
    const leg = await prepareLocalLeg({
      real: true,
      workDir: temp(),
      modelsRoot: modelsRoot(buildTag),
      env: { ALLOW_LOCAL_MODEL: '1' },
      impl: {
        platform: 'win32',
        nvidiaVram: () => ({ usedMiB: 500, totalMiB: 24_000, freeMiB: 23_500, gpus: 1 }),
        llamaProcesses: () => io.machine,
        readTable: () => io.table,
        sweep: (name, value) => sweepOver(io.marks)(name, value),
        freePort: async () => 50002,
        kill: (pid, signal) => io.signals.push([pid, signal]),
      },
    });
    return { leg, io };
  }

  /** Журнал загрузки, как у llama-server: запрос \`/slots\`, задача слота, строки падения. */
  const LOAD_1 = [
    'build: 11583 (b11583) with cl for x64',
    'srv  log_server_r: request: GET /slots 127.0.0.1 200',
    'slot launch_slot_: id  0 | task 0 | processing task',
    'CUDA error: an illegal memory access was encountered',
  ].join('\n');
  const LOAD_2 = [
    'build: 11583 (b11583) with cl for x64',
    'slot launch_slot_: id  0 | task 0 | processing task',
    'slot      release: id  0 | task 0 | stop processing: n_tokens = 40',
  ].join('\n');
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));

  it('load logs: each child load (log-file opened with truncation) is kept in its own numbered sibling, shorter or longer than the last', async () => {
    const log = join(temp(), 'model.log');
    const keeper = keepLoadLogs(log, { intervalMs: 20 });
    assert.deepEqual(keeper.files(), []);
    writeFileSync(log, LOAD_1);
    // Таймер дочитывает сам: падение записано, затем ребёнок перезагрузки усекает файл.
    await pause(200);
    writeFileSync(log, LOAD_2);
    await pause(200);
    // Третья загрузка длиннее второй: край прежнего чтения другой — тоже новая загрузка.
    writeFileSync(log, [LOAD_1, LOAD_2, LOAD_2].join('\n'));
    appendFileSync(log, '\nslot      release: id  0 | task 1 | stop processing: n_tokens = 9');
    const files = keeper.stop();
    assert.deepEqual(
      files,
      [1, 2, 3].map((n) => loadLogPath(log, n)),
    );
    assert.equal(readFileSync(files[0], 'utf8'), LOAD_1);
    assert.equal(readFileSync(files[1], 'utf8'), LOAD_2);
    assert.match(readFileSync(files[2], 'utf8'), /task 1 \| stop processing/);
    assert.match(loadLogPath('C:/x/llama-logs/model.log', 2), /llama-logs[\\/]model\.2\.log$/);
  });

  it('load logs read for /slots: every load in order; none or no request lines at all is unmeasured', () => {
    const both = slotsFromLoadLogs([LOAD_1, LOAD_2]);
    assert.equal(both.measured, undefined);
    assert.equal(both.loads, 2);
    assert.deepEqual(
      both.events.map((x) => x.e),
      ['slots', 'start', 'start', 'end'],
    );
    assert.deepEqual(slotsFromLoadLogs([]), {
      measured: false,
      reason: 'журнала модели нет',
      events: [],
    });
    assert.equal(slotsFromLoadLogs([LOAD_2]).measured, false);
  });

  it('real leg: the model crashed and reloaded — /slots reads both loads and the run keeps both logs', async () => {
    const { leg } = await realLeg();
    writeFileSync(leg.logFile, LOAD_1);
    assert.equal(leg.reads.slots().loads, 1);
    writeFileSync(leg.logFile, LOAD_2);
    const slots = leg.reads.slots();
    assert.equal(slots.loads, 2);
    assert.deepEqual(
      slots.events.map((x) => x.e),
      ['slots', 'start', 'start', 'end'],
    );
    const kept = leg.loadLogs();
    assert.equal(kept.length, 2);
    assert.match(readFileSync(kept[0], 'utf8'), /illegal memory access/);
  });

  it('real reader: only the leg own server tree is "left"; a human llama-server is foreign and survives', async () => {
    const { leg, io } = await realLeg();
    assert.equal(leg.refused, undefined);
    assert.equal(leg.frontPort, 50002);
    // Аргументы — из заголовка файла: рекуррентной модели --cache-reuse не идёт; слой MTP в файле
    // есть, но сборка b1 старше MTP_SAFE_BUILD — черновика нет (он ронял сервер на CUDA, P11 14.11).
    const args = leg.overlay.routes.localOwn.models[0].args;
    assert.equal(args['cache-reuse'], undefined);
    assert.equal(args['spec-type'], undefined);
    // b12366 падала с черновиком (15.11) — черновика нет; сборка не младше MTP_SAFE_BUILD — есть.
    const crashed = (await realLeg('b12366')).leg.overlay.routes.localOwn.models[0].args;
    assert.equal(crashed['spec-type'], undefined);
    const safe = (await realLeg('b99999')).leg.overlay.routes.localOwn.models[0].args;
    assert.equal(safe['spec-type'], 'draft-mtp');
    // Журнал называет хранителя (node, pid 100); llama-server 101 — его ребёнок; 900 — человека.
    io.machine = [
      { pid: 101, name: 'llama-server.exe' },
      { pid: 900, name: 'llama-server.exe' },
    ];
    io.table = [
      { pid: 100, ppid: 1, created: tick(0) },
      { pid: 101, ppid: 100, created: tick(40) },
      { pid: 900, ppid: 1, created: tick(5) },
    ];
    const left = await leg.reads.left([server(100, 0)]);
    assert.deepEqual(left.own.map((p) => `${p.pid} ${p.name}`).sort(), [
      '100 хранитель сервера модели',
      '101 llama-server.exe',
    ]);
    assert.deepEqual(left.foreign, [{ pid: 900, name: 'llama-server.exe' }]);
    assert.deepEqual([...left.known.keys()], [100]);
    // Журнал без сервера: своих нет, все — чужие, никого не снимаем.
    const none = await leg.reads.left([]);
    assert.deepEqual(none.own, []);
    assert.equal(none.foreign.length, 2);
    assert.equal(none.known.size, 0);
    // Снятие после прогона: только своё дерево, листьями вперёд; человеческий pid 900 — никогда.
    assert.deepEqual(await leg.reads.reap([server(100, 0)]), {
      killed: [101, 100],
      foreign: [{ pid: 900, name: 'llama-server.exe' }],
    });
    assert.deepEqual(io.signals, [
      [101, 'SIGKILL'],
      [100, 'SIGKILL'],
    ]);
    io.signals.length = 0;
    assert.deepEqual((await leg.reads.reap([])).killed, []);
    // Номер хранителя занят чужим процессом (создан позже записанного старта) — не снимается.
    io.table = [
      { pid: 100, ppid: 1, created: tick(9_000) },
      { pid: 900, ppid: 1, created: tick(5) },
    ];
    assert.deepEqual((await leg.reads.reap([server(100, 0)])).killed, []);
    assert.deepEqual(io.signals, []);
    io.table = undefined;
    assert.equal(await leg.reads.left([server(100, 0)]), null);
    assert.deepEqual((await leg.reads.reap([server(100, 0)])).killed, []);
  });

  it('real reader: an orphan of a dead keeper is own only with the tree marker; a pid-reuse launch child never', async () => {
    const { leg, io } = await realLeg();
    // Хранитель 100 умер; его llama-server 101 жив (ppid — мёртвый номер) и несёт метку rid сервера.
    io.machine = [
      { pid: 101, name: 'llama-server.exe' },
      { pid: 900, name: 'llama-server.exe' },
    ];
    io.table = [
      { pid: 101, ppid: 100, created: tick(40) },
      // Номер 100 получил запускающий процесс, запустил llama-server человека и вышел.
      { pid: 900, ppid: 100, created: tick(600_000) },
    ];
    io.marks = { 'rid-srv': [101] };
    const left = await leg.reads.left([server(100, 0)]);
    assert.deepEqual(left.own, [{ pid: 101, name: 'llama-server.exe' }]);
    assert.deepEqual(left.foreign, [{ pid: 900, name: 'llama-server.exe' }]);
    assert.deepEqual((await leg.reads.reap([server(100, 0)])).killed, [101]);
    assert.deepEqual(io.signals, [[101, 'SIGKILL']]);
    io.signals.length = 0;
    // Метка не прочитана (или не та): сирота не доказана — не своя, ничего не снято.
    io.marks = {};
    assert.deepEqual((await leg.reads.left([server(100, 0)])).own, []);
    assert.deepEqual((await leg.reads.reap([server(100, 0)])).killed, []);
    assert.deepEqual(io.signals, []);
  });

  it('cleanup after a run that threw after task entry: servers read from the journal before the stand stops', async () => {
    const { leg, io } = await realLeg();
    io.machine = [
      { pid: 101, name: 'llama-server.exe' },
      { pid: 900, name: 'llama-server.exe' },
    ];
    io.table = [
      { pid: 100, ppid: 1, created: tick(0) },
      { pid: 101, ppid: 100, created: tick(40) },
      { pid: 900, ppid: 1, created: tick(5) },
    ];
    const s = server(100, 0);
    // Журнал живёт в доме ядра: снятие стенда удаляет его — после stop он пуст.
    let journal = [
      {
        kind: 'resource.created',
        data: {
          kind: 'model-server',
          rid: s.rid,
          ref: `pid ${s.pid} start ${s.start} http://127.0.0.1:${s.port}`,
        },
      },
    ];
    const order = [];
    const log = [];
    const got = await cleanupLocalLeg({
      reads: leg.reads,
      ownServers: [],
      readJournal: () => {
        order.push(`journal ${journal.length}`);
        return journal;
      },
      stopStand: async () => {
        order.push('stop');
        journal = [];
      },
      log: (line) => log.push(line),
    });
    assert.deepEqual(order, ['journal 1', 'stop']);
    assert.deepEqual(got.killed, [101, 100]);
    assert.deepEqual(io.signals, [
      [101, 'SIGKILL'],
      [100, 'SIGKILL'],
    ]);
    assert.match(log.join('\n'), /чужой llama-server\.exe pid 900 не тронут/);
    assert.doesNotMatch(log.join('\n'), /снят[^\n]*pid 900/);
    // Серверы уже прочитаны по ходу прогона — журнал не перечитывается, снимается то же.
    io.signals.length = 0;
    order.length = 0;
    const again = await cleanupLocalLeg({
      reads: leg.reads,
      ownServers: [s],
      readJournal: () => {
        order.push('journal');
        return [];
      },
    });
    assert.deepEqual(order, []);
    assert.deepEqual(again.killed, [101, 100]);
  });

  it('F-108: a stand-stop failure still reaps own servers, does not throw and is named', async () => {
    const { leg, io } = await realLeg();
    io.machine = [{ pid: 101, name: 'llama-server.exe' }];
    io.table = [
      { pid: 100, ppid: 1, created: tick(0) },
      { pid: 101, ppid: 100, created: tick(40) },
    ];
    const log = [];
    const got = await cleanupLocalLeg({
      reads: leg.reads,
      ownServers: [server(100, 0)],
      stopStand: async () => {
        throw Object.assign(new Error('rmdir stand root'), { code: 'EBUSY' });
      },
      log: (line) => log.push(line),
    });
    assert.deepEqual(got.killed, [101, 100], 'own servers are reaped after the failed stop');
    assert.deepEqual(got.failures, ['снятие стенда: EBUSY']);
    assert.match(log.join('\n'), /уборка: снятие стенда — EBUSY/);

    // Сбой самого снятия процессов тоже не бросает: стенд уже снят, причина — строка.
    const failed = await cleanupLocalLeg({
      reads: {
        reap: async () => {
          throw new Error('taskkill denied');
        },
      },
      ownServers: [server(100, 0)],
      stopStand: async () => {},
    });
    assert.deepEqual(failed.failures, ['снятие процессов плеча: taskkill denied']);
    assert.deepEqual(failed.killed, []);
  });

  it('fake reader: the journal keeper and its proven runners are own leftovers', async () => {
    const workDir = temp();
    let table = [];
    const leg = await prepareLocalLeg({
      real: false,
      workDir,
      refFile: join(workDir, 'ref.json'),
      dryScript: 'x.ts',
      impl: {
        platform: 'win32',
        readTable: () => table,
        sweep: sweepOver({}),
        freePort: async () => 50003,
      },
    });
    assert.equal(leg.overlay.routes.localOwn.models[0].args['cache-reuse'], undefined);
    const at = 1_800_000_000_000;
    // Каталог «памяти» создаёт маршрутизатор при старте — здесь его нет.
    mkdirSync(join(workDir, 'local-own', 'fake-vram'), { recursive: true });
    writeFileSync(
      join(workDir, 'local-own', 'fake-vram', '300.json'),
      JSON.stringify({ pid: 300, bytes: 1024 ** 3, writtenAt: at }),
    );
    table = [
      { pid: 100, ppid: 1, created: tick(0) },
      { pid: 200, ppid: 100, created: tick(20) },
      { pid: 300, ppid: 200, created: filetimeFromMs(at + 100) },
    ];
    const left = await leg.reads.left([server(100, 0)]);
    assert.deepEqual(left.own.map((p) => `${p.pid} ${p.name}`).sort(), [
      '100 хранитель сервера модели',
      '200 потомок хранителя (fake-router)',
      '300 fake-runner',
    ]);
    assert.equal(leg.reads.vram(), 1024);
    table = [{ pid: 100, ppid: 1, created: tick(0) }];
    assert.deepEqual(
      (await leg.reads.left([server(100, 0)])).own.map((p) => p.pid),
      [100],
    );
    assert.equal(leg.reads.vram(), 0);
  });
});
