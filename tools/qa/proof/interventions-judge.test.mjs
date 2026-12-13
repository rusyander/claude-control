/**
 * Суд вмешательств живого прогона (этап 13, P9) на подложенных журналах: исправный журнал каждой
 * цепочки — все пункты зелёные; порча одного факта — краснеет ровно его пункт. Суд берёт помощники
 * журнала набора заглушек (TS), поэтому — strip-types, как у `proof-run.mjs`:
 *
 *   node tools/qa/proof/interventions-judge.test.mjs
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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

const { describe, it } = await import('node:test');
const assert = (await import('node:assert/strict')).default;
const { CHAINS, deliveredOnce, judgeInterventions, replayIdentical } =
  await import('./interventions-judge.mjs');
const { midStep, midStepInTree, sessionEnded, stepLive } = await import('./interventions.mjs');

const T = '01900000-0000-7000-8000-00000000000a';
const W = '01900000-0000-7000-8000-0000000000a1';
const R = '01900000-0000-7000-8000-0000000000a2';
const S = '01900000-0000-7000-8000-0000000000b1';
const S2 = '01900000-0000-7000-8000-0000000000b2';
const C1 = '01900000-0000-7000-8000-0000000000c1';
const C2 = '01900000-0000-7000-8000-0000000000c2';
const C3 = '01900000-0000-7000-8000-0000000000c3';
const ASK = '01900000-0000-7000-8000-0000000000d1';

/** Журнал из коротких записей: порядковые номера — по месту. */
const journal = (rows) => rows.map((r, i) => ({ seq: i + 1, taskId: T, ...r }));
const same = {
  first: { status: 'applied' },
  again: { status: 'applied' },
  before: ['a'],
  after: ['a'],
};
const cmd = (cmdId, extra = {}) => ({
  cmdId,
  reply: { status: 'applied' },
  replay: same,
  ...extra,
});
const received = (cmdId, proof) => ({
  kind: 'command.received',
  cmdId,
  data: proof ? { proof } : {},
});
const appliedLine = (cmdId) => ({ kind: 'command.applied', cmdId, data: {} });
const tool = (stepId, sessionId) => ({ kind: 'tool.event', stepId, sessionId, data: {} });
const started = (stepId, stepKind) => ({
  kind: 'step.started',
  stepId,
  data: { stepId, stepKind, stepDefId: stepKind },
});
const session = (stepId, sessionId, modelAsked) => ({
  kind: 'session.started',
  stepId,
  sessionId,
  data: { sessionId, stepId, adapter: 'claude', modelAsked, hostPid: 4242 },
});
const delivered = (stepId, id, kind = 'message') => ({
  kind: 'message.delivered',
  stepId,
  data: { stepId, sessionId: S, ref: { kind, id } },
});
const ended = { kind: 'task.ended', data: { outcome: 'done' } };

function chainA() {
  const lines = journal([
    { kind: 'lease.acquired', data: { takeoverOf: null } },
    // Модель заглушки, поставленная дорогой входа до хода человека — не его переопределение.
    { kind: 'override.set', cmdId: C3, data: { field: 'model', value: 'stub-model' } },
    started(W, 'work'),
    session(W, S, 'stub-model'),
    tool(W, S),
    received(C1),
    { kind: 'override.set', cmdId: C1, data: { field: 'model', value: 'stub-model-b' } },
    { kind: 'override.set', cmdId: C1, data: { field: 'effort', value: null } },
    appliedLine(C1),
    tool(W, S),
    { kind: 'lease.acquired', data: { takeoverOf: '01900000-0000-7000-8000-0000000000e1' } },
    received(C2, { peer: 'clear', nonce: 'valid' }),
    appliedLine(C2),
    tool(W, S),
    delivered(W, C2),
    { kind: 'action.started', data: { actionId: 'act-1' } },
    { kind: 'action.done', data: { actionId: 'act-1' } },
    { kind: 'step.claimed', stepId: W, sessionId: S, data: {} },
    started(R, 'review'),
    {
      kind: 'decision',
      stepId: R,
      data: {
        class: 'tier',
        reasons: ['override'],
        output: { model: 'stub-model-b', learning: 'override' },
      },
    },
    session(R, S2, 'stub-model-b'),
    ended,
  ]);
  const coreLog = [{ event: 'loop.reattach', taskId: T, sessionId: S, state: 'live' }];
  const facts = {
    taskId: T,
    failures: [],
    step: { stepId: W, sessionId: S },
    setModel: cmd(C1, { model: 'stub-model-b', atSeq: 5 }),
    kill: {
      atSeq: 10,
      killedPid: 10,
      restartedPid: 11,
      hostPid: 4242,
      hostAlive: true,
      seatsBefore: [{ ticketId: 'seat-1', holder: S }],
      seatsAfter: [{ ticketId: 'seat-1', holder: S }],
    },
    panel: cmd(C2, { atSeq: 11, oldPid: 20, newPid: 21 }),
  };
  return { lines, coreLog, facts };
}

function chainB() {
  const lines = journal([
    started(W, 'work'),
    session(W, S, 'stub-model'),
    tool(W, S),
    { kind: 'check.recorded', data: { recordId: 'rec-old' } },
    received(C1),
    { kind: 'task.takeover', cmdId: C1, data: { copy: 'C:/copy' } },
    appliedLine(C1),
    received(C2),
    { kind: 'task.handback', cmdId: C2, data: { note: 'NOTE' } },
    appliedLine(C2),
    {
      kind: 'decision',
      stepId: R,
      data: { class: 'check', reasons: ['x'], output: { kind: 'run', grade: 'unit' } },
    },
    delivered(R, C2),
    {
      kind: 'human.asked',
      stepId: R,
      data: { askId: ASK, question: 'q', options: ['yes', 'no'], defaultAction: 'yes' },
    },
    { kind: 'ask.transition', data: { askId: ASK, from: 'open', to: 'withdrawn' } },
    received(C3),
    { kind: 'human.answered', cmdId: C3, data: { askId: ASK, answer: 'no' } },
    appliedLine(C3),
    ended,
  ]);
  const facts = {
    taskId: T,
    failures: [],
    step: { stepId: W, sessionId: S },
    preRecords: ['rec-old'],
    takeover: cmd(C1, { atSeq: 4, copy: 'C:/copy' }),
    handback: cmd(C2, { atSeq: 7, note: 'NOTE' }),
    lateAsk: { askId: ASK },
    late: cmd(C3, {
      askId: ASK,
      reply: { status: 'applied', outcome: { late: 'true', resumed: 'false' } },
    }),
  };
  return { lines, coreLog: [], facts };
}

const dataOf = (l) => l.data ?? {};
const judge = (chain, input) => judgeInterventions({ chain, ...input });
const red = (verdict) => verdict.rows.filter((r) => !r.ok).map((r) => r.what);

describe('P9 interventions judge — chain A', () => {
  it('a clean journal is green on every row', () => {
    const v = judge('chain-a', chainA());
    assert.deepEqual(red(v), []);
    assert.equal(v.passed, true);
    assert.equal(v.rows.length, 12);
  });

  it('reattach row reddens when the new core lost the session or opened a new one', () => {
    const lost = chainA();
    lost.coreLog[0].state = 'lost';
    assert.deepEqual(red(judge('chain-a', lost)), [
      'SIGKILL ядра: новое ядро прикрепило тот же сеанс',
    ]);
    const reopened = chainA();
    reopened.lines.splice(13, 0, { seq: 13.5, ...session(W, S2, 'stub-model') });
    assert.ok(
      red(judge('chain-a', reopened)).includes('SIGKILL ядра: новое ядро прикрепило тот же сеанс'),
    );
  });

  it('one-override row reddens on a second model override', () => {
    const two = chainA();
    two.lines.splice(9, 0, {
      seq: 9.5,
      taskId: T,
      kind: 'override.set',
      cmdId: C3,
      data: { field: 'model', value: 'stub-model' },
    });
    assert.deepEqual(red(judge('chain-a', two)), [
      'смена модели: ровно одно переопределение (P47 1/1, повтор тот же)',
    ]);
  });

  it('model-switch row skips a session-less intake step of another unit that starts first', () => {
    const intake = '01900000-0000-7000-8000-0000000000a9';
    const multi = chainA();
    multi.lines.splice(9, 0, { seq: 8.5, taskId: T, ...started(intake, 'intake') });
    const v = judge('chain-a', multi);
    assert.deepEqual(red(v), []);
    assert.equal(v.passed, true);
    // Шаг, открывший сеанс, но без решения tier (здесь все решения убраны), судится и краснеет —
    // пункт называет этот шаг и его сеанс, а не первый чужой.
    const noTier = chainA();
    noTier.lines.splice(9, 0, { seq: 8.5, taskId: T, ...started(intake, 'intake') });
    noTier.lines = noTier.lines.filter((l) => l.kind !== 'decision');
    const bad = judge('chain-a', noTier);
    assert.deepEqual(red(bad), [
      'смена модели: следующий шаг открылся на новой модели, суд tier — override',
    ]);
    assert.match(bad.rows.find((r) => !r.ok).detail, /^review: сеанс stub-model-b, tier —\/—$/);
  });

  it('F-132: a step that opened a session with no tier line is judged, not skipped', () => {
    const X = '01900000-0000-7000-8000-0000000000a8';
    const S3 = '01900000-0000-7000-8000-0000000000b3';
    const repeated = chainA();
    const at = repeated.lines.findIndex((l) => l.kind === 'step.started' && dataOf(l).stepId === R);
    // Повторный запуск шага (point 7 на не начатом шаге): сеанс открыт, строки tier нет.
    repeated.lines.splice(
      at,
      0,
      { seq: 17.1, taskId: T, ...started(X, 'work') },
      { seq: 17.2, taskId: T, ...session(X, S3, 'stub-model') },
    );
    const v = judge('chain-a', repeated);
    assert.deepEqual(red(v), [
      'смена модели: следующий шаг открылся на новой модели, суд tier — override',
    ]);
    assert.match(v.rows.find((r) => !r.ok).detail, /^work: сеанс stub-model, tier —\/—$/);
  });

  it('host, lease, tier, panel delivery and replay rows each redden on their own fault', () => {
    const dead = chainA();
    dead.facts.kill.hostAlive = false;
    assert.deepEqual(red(judge('chain-a', dead)), [
      'SIGKILL ядра: хост сеанса жив и держит своё место',
    ]);
    const learned = chainA();
    learned.lines.find((l) => l.kind === 'decision').data.output.learning = 'learned';
    assert.deepEqual(red(judge('chain-a', learned)), [
      'смена модели: следующий шаг открылся на новой модели, суд tier — override',
    ]);
    const twice = chainA();
    twice.lines.push({ ...delivered(W, C2), seq: 99 });
    assert.deepEqual(red(judge('chain-a', twice)), [
      'перезапуск панели: слово доставлено шагу ровно один раз',
    ]);
    const replay = chainA();
    replay.facts.panel.replay = { ...same, after: ['a', 'b'] };
    assert.deepEqual(red(judge('chain-a', replay)), [
      'перезапуск панели: слово принято один раз через новую прокладку (peer clear, nonce valid)',
    ]);
    const oneLease = chainA();
    oneLease.lines.splice(
      oneLease.lines.findLastIndex((l) => l.kind === 'lease.acquired'),
      1,
    );
    assert.ok(
      red(judge('chain-a', oneLease)).includes(
        'SIGKILL ядра: аренда задачи перешла к новому ядру с названным предшественником',
      ),
    );
  });

  it('a leg that timed out is a red row naming the leg', () => {
    const v = judge('chain-a', {
      ...chainA(),
      facts: { ...chainA().facts, failures: [{ leg: 'core-kill', error: 'timed out' }] },
    });
    assert.deepEqual(red(v), ['ход core-kill выполнен']);
  });
});

describe('P9 interventions judge — chain B', () => {
  it('a clean journal is green on every row', () => {
    const v = judge('chain-b', chainB());
    assert.deepEqual(red(v), []);
    assert.equal(v.rows.length, 8);
    assert.equal(
      v.rows.find((r) => r.weak),
      undefined,
    );
  });

  it('late-answer row reddens when the late answer reaches any step', () => {
    for (const id of [C3, ASK]) {
      const leaked = chainB();
      leaked.lines.splice(17, 0, { ...delivered(R, id, 'late-answer'), seq: 17.5, taskId: T });
      assert.deepEqual(red(judge('chain-b', leaked)), [
        'поздний ответ: не доставлен ни одному шагу',
      ]);
    }
  });

  it('a late answer that moved the ask or was not late reddens the stored row', () => {
    const moved = chainB();
    moved.lines.splice(16, 0, {
      seq: 16.5,
      taskId: T,
      kind: 'ask.transition',
      cmdId: C3,
      data: { askId: ASK, to: 'answered' },
    });
    assert.deepEqual(red(judge('chain-b', moved)), [
      'поздний ответ: сохранён (late=true), вопрос не сдвинут',
    ]);
    const resumed = chainB();
    resumed.facts.late.reply.outcome = { late: 'false', resumed: 'true' };
    assert.deepEqual(red(judge('chain-b', resumed)), [
      'поздний ответ: сохранён (late=true), вопрос не сдвинут',
    ]);
  });

  it('note and checks rows redden on their faults; no older records names the row weak', () => {
    const lostNote = chainB();
    lostNote.lines.splice(11, 1);
    assert.deepEqual(red(judge('chain-b', lostNote)), ['возврат: записка дошла до брифа шага']);
    const replayOld = chainB();
    replayOld.lines[10].data.output = { kind: 'replay', recordId: 'rec-old' };
    assert.deepEqual(red(judge('chain-b', replayOld)), [
      'возврат: проверки перезапущены по новому содержимому, старые записи не повторены',
    ]);
    const weak = chainB();
    weak.facts.preRecords = [];
    const row = judge('chain-b', weak).rows.find((r) => r.what.startsWith('возврат: проверки'));
    assert.equal(row.ok, true);
    assert.equal(row.weak, true);
  });

  it('no ask after the hand-back is a red row', () => {
    const silent = chainB();
    silent.facts.late = undefined;
    silent.facts.lateAsk = null;
    assert.deepEqual(red(judge('chain-b', silent)), [
      'поздний ответ: модель задала вопрос по записке',
    ]);
  });
});

const NOTE_CHECKS = [
  { name: 'одна команда message-to-step с метками заметок (1)', ok: true, detail: '' },
  { name: 'она несёт все 2 заметки', ok: true, detail: '' },
  { name: 'p10-notes-a.txt: строка заменена на «P10-NOTE-OK-A»', ok: true, detail: '' },
];
const withNotes = (checks) => {
  const input = chainB();
  input.facts.notes = { checks: checks.map((c) => ({ ...c })), facts: { sends: 1, inTray: 2 } };
  return input;
};

describe('P9 interventions judge — diff notes inside chain B', () => {
  it('the diff-notes move sits between take-over and hand-back', () => {
    assert.deepEqual(CHAINS['chain-b'], ['take-over', 'diff-notes', 'hand-back', 'late-answer']);
    assert.equal(judge('chain-b', chainB()).moves.includes('diff-notes'), true);
  });

  it('every notes check becomes a «заметки: …» row and all-ok keeps the run green', () => {
    const v = judge('chain-b', withNotes(NOTE_CHECKS));
    const rows = v.rows.filter((r) => r.what.startsWith('заметки: '));
    assert.deepEqual(
      rows.map((r) => r.what),
      NOTE_CHECKS.map((c) => `заметки: ${c.name}`),
    );
    assert.equal(
      rows.every((r) => r.ok),
      true,
    );
    assert.equal(v.passed, true);
    assert.equal(v.rows.length, 8 + NOTE_CHECKS.length);
  });

  it('one failed notes check reddens exactly its row and the whole verdict', () => {
    const bad = withNotes(NOTE_CHECKS);
    bad.facts.notes.checks[1].ok = false;
    bad.facts.notes.checks[1].detail = 'ушло две команды';
    const v = judge('chain-b', bad);
    assert.deepEqual(red(v), ['заметки: она несёт все 2 заметки']);
    assert.equal(v.rows.find((r) => !r.ok).detail, 'ушло две команды');
    assert.equal(v.passed, false);
  });

  it('a thrown notes leg is a red «ход diff-notes выполнен» row, no notes rows', () => {
    const input = chainB();
    input.facts.failures = [{ leg: 'diff-notes', error: 'timeout: заметка' }];
    const v = judge('chain-b', input);
    assert.deepEqual(red(v), ['ход diff-notes выполнен']);
    assert.equal(
      v.rows.some((r) => r.what.startsWith('заметки: ')),
      false,
    );
  });
});

describe('P9 interventions helpers', () => {
  it('midStep needs the work step, its session and a tool event of that session', () => {
    const lines = chainA().lines;
    assert.deepEqual(midStep(lines.slice(0, 4)), undefined);
    assert.equal(midStep(lines.slice(0, 5)).sessionId, S);
    assert.equal(midStep(lines.slice(0, 5)).hostPid, 4242);
    assert.equal(midStep(lines, 'review'), undefined);
  });

  it('midStepInTree: a split task works in its XL child — the step and its taskId come from the child', () => {
    const work = chainA().lines.slice(0, 5);
    const parentNoWork = work.filter((l) => l.kind !== 'step.started');
    const journals = { root: parentNoWork, kidA: [], kidB: work };
    const read = (id) => journals[id];
    assert.equal(midStepInTree(['root', 'kidA'], read), undefined);
    const got = midStepInTree(['root', 'kidA', 'kidB'], read);
    assert.equal(got.taskId, 'kidB');
    assert.equal(got.sessionId, S);
    // The root itself working wins: it is read first.
    assert.equal(
      midStepInTree(['root', 'kidB'], (id) => (id === 'root' ? work : [])).taskId,
      'root',
    );
  });

  it('stepLive ends at step_done; sessionEnded reads the session machine', () => {
    const lines = chainA().lines;
    assert.equal(stepLive(lines.slice(0, 17), W), true);
    assert.equal(stepLive(lines, W), false);
    assert.equal(sessionEnded(lines, S), false);
    const gone = [
      ...lines,
      { seq: 99, kind: 'session.transition', data: { sessionId: S, from: 'live', to: 'ended' } },
    ];
    assert.equal(sessionEnded(gone, S), true);
  });

  it('replayIdentical and deliveredOnce', () => {
    assert.equal(replayIdentical(same), true);
    assert.equal(replayIdentical({ ...same, again: { status: 'rejected' } }), false);
    assert.equal(replayIdentical(undefined), false);
    const signal = journal([
      { kind: 'signal', data: { signal: 'message-undelivered', subject: C2 } },
    ]);
    assert.equal(deliveredOnce(signal, C2, W)[1], true);
    assert.equal(deliveredOnce(journal([delivered(R, C2)]), C2, W)[1], false);
  });
});
