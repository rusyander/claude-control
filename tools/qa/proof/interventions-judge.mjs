/**
 * Суд вмешательств живого прогона (этап 13, P9): пункты по ходам цепочки — только из журнала задачи,
 * журнала ядра и фактов, снятых в момент хода (`interventions.mjs`). Чистый: ни сети, ни диска —
 * поэтому его пункты проверяются на подложенных журналах (`interventions-judge.test.mjs`), в том
 * числе на испорченных, где каждый пункт обязан покраснеть.
 *
 * Помощники журнала — те же, что у набора заглушек (`interventions/checks.ts`): одно определение
 * «одного исхода команды» и «одного исхода действия» на обе проверки. Модуль грузится только под
 * `--experimental-strip-types` (как весь харнесс `proof-run.mjs`).
 */
import {
  actionOutcomes,
  commandEffects,
  decisionsOf,
  outcomeOf,
} from '../../../apps/core/src/stub-tasks/__fixtures__/proof/interventions/checks.ts';

/** Цепочки: ходы по порядку — их и называет `--intervene`. */
export const CHAINS = {
  'chain-a': ['set-model', 'core-kill', 'panel-restart'],
  'chain-b': ['take-over', 'diff-notes', 'hand-back', 'late-answer'],
};

const kindOf = (l) => l.kind;
const after = (lines, seq) => lines.filter((l) => l.seq > seq);
const dataOf = (l) => l.data ?? {};

/** Повтор команды тем же `cmdId` дал тот же ответ и ни одной новой строки журнала (P47). */
export function replayIdentical(replay) {
  if (!replay) return false;
  return (
    JSON.stringify(replay.first) === JSON.stringify(replay.again) &&
    JSON.stringify(replay.before) === JSON.stringify(replay.after)
  );
}

/** P47 для одной команды: одна строка приёма, один исход, и сам исход `applied`. */
export function onceApplied(lines, cmd) {
  if (!cmd?.cmdId) return { ok: false, detail: 'команда не отправлена' };
  const got = commandEffects(lines, cmd.cmdId);
  const applied = cmd.reply?.status === 'applied';
  const same = replayIdentical(cmd.replay);
  return {
    ok: got.received === 1 && got.outcomes === 1 && applied && same,
    detail: `приём ${got.received}, исход ${got.outcomes}, ${cmd.reply?.status ?? 'нет ответа'}, повтор ${same ? 'тот же' : 'другой'}`,
  };
}

/** Сеансы шага по порядку старта. */
export const sessionsOfStep = (lines, stepId) =>
  lines.filter((l) => l.kind === 'session.started' && l.stepId === stepId);

/** Первое действие сеанса шага после строки `seq`: вызов инструмента или заявление `step_done`. */
export function firstActAfter(lines, stepId, seq) {
  return after(lines, seq).find(
    (l) => l.stepId === stepId && (l.kind === 'tool.event' || l.kind === 'step.claimed'),
  );
}

function rowsOf() {
  const rows = [];
  const row = (what, ok, detail = '', extra = {}) =>
    rows.push({ what, ok: Boolean(ok), detail, ...extra });
  return { rows, row };
}

/** Ход, который не дошёл до конца (истёк срок ожидания, отказ) — красный пункт с его именем. */
function failedLegs(facts, row) {
  for (const f of facts.failures ?? []) row(`ход ${f.leg} выполнен`, false, f.error);
}

/**
 * Цепочка A: смена модели посреди шага → SIGKILL ядра посреди шага → перезапуск прокладки панели
 * посреди шага; все три — на одном шаге работы.
 */
export function judgeChainA({ lines, coreLog, facts }) {
  const { rows, row } = rowsOf();
  failedLegs(facts, row);
  const step = facts.step ?? {};
  const set = facts.setModel;
  if (set) {
    const once = onceApplied(lines, set);
    // Считаются переопределения с момента хода: сухой прогон до него сам ставит модель заглушки
    // (команда настройки `set-model` дороги входа) — это не ход человека.
    const models = after(lines, set.atSeq).filter(
      (l) => l.kind === 'override.set' && dataOf(l).field === 'model',
    );
    row(
      'смена модели: ровно одно переопределение (P47 1/1, повтор тот же)',
      once.ok && models.length === 1 && models[0].cmdId === set.cmdId,
      `${once.detail}; override.set model ×${models.length}`,
    );
    const mine = sessionsOfStep(lines, step.stepId);
    row(
      'смена модели: идущий сеанс остался на прежней модели',
      mine.length === 1 &&
        mine[0].sessionId === step.sessionId &&
        dataOf(mine[0]).modelAsked !== set.model,
      mine.map((l) => `${l.sessionId.slice(-6)}:${dataOf(l).modelAsked}`).join(', ') ||
        'сеансов нет',
    );
    // В плане из нескольких единиц первым после хода стартует шаг приёма другой единицы: у него нет
    // сеанса и суд tier не звался — модели он не выбирает. Берётся первый шаг, что открыл сеанс, — и
    // решение tier у него обязано быть: шаг с сеансом и без tier (повторный запуск готового шага не
    // пишет tier заново) красит строку, а не пропускается в поисках шага «поудобнее» (F-132). Шага с
    // сеансом нет — первый чужой шаг, для подписи красной строки.
    const tiers = decisionsOf(lines, 'tier');
    const others = after(lines, set.atSeq).filter(
      (l) => l.kind === 'step.started' && dataOf(l).stepId !== step.stepId,
    );
    const next =
      others.find((l) => sessionsOfStep(lines, dataOf(l).stepId).length > 0) ?? others[0];
    const nextId = next ? dataOf(next).stepId : undefined;
    const opened = nextId ? sessionsOfStep(lines, nextId)[0] : undefined;
    const tier = tiers.filter((d) => d.stepId === nextId).at(-1)?.output;
    row(
      'смена модели: следующий шаг открылся на новой модели, суд tier — override',
      opened &&
        dataOf(opened).modelAsked === set.model &&
        tier?.model === set.model &&
        tier?.learning === 'override',
      next
        ? `${dataOf(next).stepKind}: сеанс ${opened ? dataOf(opened).modelAsked : 'нет'}, tier ${tier?.model ?? '—'}/${tier?.learning ?? '—'}`
        : 'следующего шага нет',
    );
  }
  const kill = facts.kill;
  if (kill) {
    const before = (kill.seatsBefore ?? []).map((s) => s.ticketId);
    const afterKill = (kill.seatsAfter ?? []).map((s) => s.ticketId);
    const held = (kill.seatsBefore ?? []).some((s) => s.holder === step.sessionId);
    row(
      'SIGKILL ядра: хост сеанса жив и держит своё место',
      kill.hostAlive && held && before.length > 0 && before.join() === afterKill.join(),
      `хост ${kill.hostPid} ${kill.hostAlive ? 'жив' : 'мёртв'}, места до ${before.length}, после ${afterKill.length}`,
    );
    const reattach = coreLog.find(
      (e) =>
        e.event === 'loop.reattach' && e.sessionId === step.sessionId && e.taskId === facts.taskId,
    );
    const fresh = sessionsOfStep(after(lines, kill.atSeq), step.stepId);
    row(
      'SIGKILL ядра: новое ядро прикрепило тот же сеанс',
      reattach?.state === 'live' && fresh.length === 0 && kill.restartedPid !== kill.killedPid,
      `loop.reattach ${reattach?.state ?? 'нет'}, новых сеансов шага ${fresh.length}, ядро ${kill.killedPid} → ${kill.restartedPid}`,
    );
    const leases = lines.filter((l) => l.kind === 'lease.acquired');
    row(
      'SIGKILL ядра: аренда задачи перешла к новому ядру с названным предшественником',
      leases.length === 2 && Boolean(dataOf(leases[1]).takeoverOf),
      `lease.acquired ×${leases.length}`,
    );
  }
  const outcomes = Object.entries(actionOutcomes(lines));
  const bad = outcomes.filter(
    ([, kinds]) =>
      kinds.length !== 2 ||
      kinds[0] !== 'action.started' ||
      !/^action\.(done|failed)$/.test(kinds[1]),
  );
  row(
    'у каждого действия ровно один исход',
    bad.length === 0,
    bad.length
      ? bad.map(([id, k]) => `${id.slice(-6)}: ${k.join('→')}`).join('; ')
      : `${outcomes.length} действий`,
  );
  const panel = facts.panel;
  if (panel) {
    const once = onceApplied(lines, panel);
    const received = lines.find((l) => l.cmdId === panel.cmdId && l.kind === 'command.received');
    const proof = received ? dataOf(received).proof : undefined;
    row(
      'перезапуск панели: слово принято один раз через новую прокладку (peer clear, nonce valid)',
      once.ok &&
        proof?.peer === 'clear' &&
        proof?.nonce === 'valid' &&
        panel.newPid !== panel.oldPid,
      `${once.detail}; peer ${proof?.peer ?? '—'}, nonce ${proof?.nonce ?? '—'}`,
    );
    const act = firstActAfter(lines, step.stepId, panel.atSeq);
    const fresh = sessionsOfStep(after(lines, panel.atSeq), step.stepId);
    row(
      'перезапуск панели: сеанс шага не тронут',
      act?.sessionId === step.sessionId && fresh.length === 0,
      `первое действие после: ${act ? `${act.kind} ${act.sessionId?.slice(-6)}` : 'нет'}, новых сеансов ${fresh.length}`,
    );
    row(...deliveredOnce(lines, panel.cmdId, step.stepId));
  }
  return rows;
}

/**
 * Слово человека шагу: ровно одна доставка этому шагу — или, если шаг кончился раньше границы
 * хода, именованный сигнал `message-undelivered` о нём. Две доставки или доставка другому шагу —
 * красное.
 */
export function deliveredOnce(lines, cmdId, stepId) {
  const what = 'перезапуск панели: слово доставлено шагу ровно один раз';
  const got = lines.filter((l) => l.kind === 'message.delivered' && dataOf(l).ref?.id === cmdId);
  const signal = lines.find(
    (l) =>
      l.kind === 'signal' &&
      dataOf(l).signal === 'message-undelivered' &&
      dataOf(l).subject === cmdId,
  );
  if (got.length === 1 && got[0].stepId === stepId) return [what, true, 'доставлено'];
  if (got.length === 0 && signal)
    return [what, true, 'шаг кончился раньше — сигнал message-undelivered'];
  return [
    what,
    false,
    `доставок ${got.length} (${got.map((l) => (l.stepId === stepId ? 'тот шаг' : 'другой шаг')).join(', ')}), сигнала ${signal ? 'есть' : 'нет'}`,
  ];
}

/**
 * Цепочка B: перехват с правкой человека в копии → заметки к правкам в чате перехвата → возврат с
 * запиской → поздний ответ на снятый вопрос, который модель задала по записке.
 */
export function judgeChainB({ lines, facts }) {
  const { rows, row } = rowsOf();
  failedLegs(facts, row);
  const take = facts.takeover;
  if (take) {
    const once = onceApplied(lines, take);
    const line = lines.find((l) => l.kind === 'task.takeover' && l.cmdId === take.cmdId);
    row(
      'перехват: принят один раз, задача на паузе, копия названа',
      once.ok && Boolean(line) && Boolean(dataOf(line ?? {}).copy),
      once.detail,
    );
  }
  // Заметки к правкам в чате перехвата (P10): пункты суда ноги `diff-notes` как есть, с приставкой.
  // Нога, не дошедшая до конца, — красный пункт хода (`failedLegs`), своих пунктов у неё нет.
  for (const c of facts.notes?.checks ?? []) row(`заметки: ${c.name}`, c.ok, c.detail);
  const back = facts.handback;
  if (back) {
    const once = onceApplied(lines, back);
    const line = lines.find((l) => l.kind === 'task.handback' && l.cmdId === back.cmdId);
    row(
      'возврат: принят один раз, записка в журнале',
      once.ok && dataOf(line ?? {}).note === back.note,
      once.detail,
    );
    const since = after(lines, back.atSeq);
    const checks = decisionsOf(since, 'check').map((d) => d.output);
    const runs = checks.filter((o) => o?.kind === 'run').length;
    const older = new Set(facts.preRecords ?? []);
    const stale = checks.filter((o) => o?.kind === 'replay' && older.has(o.recordId)).length;
    const weak = older.size === 0;
    row(
      'возврат: проверки перезапущены по новому содержимому, старые записи не повторены',
      runs > 0 && stale === 0,
      `прогонов ${runs}, повторов старых записей ${stale}, записей до перехвата ${older.size}${weak ? ' — слабо: старых записей не было, повтору нечего было подсунуть' : ''}`,
      weak ? { weak: true } : {},
    );
    const notes = lines.filter(
      (l) => l.kind === 'message.delivered' && dataOf(l).ref?.id === back.cmdId,
    );
    row(
      'возврат: записка дошла до брифа шага',
      notes.length === 1,
      notes.length
        ? `доставлена шагу ${notes[0].stepId?.slice(-6)}`
        : 'строки доставки записки нет',
    );
  }
  const late = facts.late;
  if (late) {
    const out = late.reply?.outcome ?? {};
    const effects = commandEffects(lines, late.cmdId);
    const stored = lines.find(
      (l) =>
        l.kind === 'human.answered' && l.cmdId === late.cmdId && dataOf(l).askId === late.askId,
    );
    row(
      'поздний ответ: сохранён (late=true), вопрос не сдвинут',
      onceApplied(lines, late).ok &&
        out.late === 'true' &&
        out.resumed === 'false' &&
        Boolean(stored) &&
        !effects.kinds.includes('ask.transition'),
      `late ${out.late ?? '—'}, resumed ${out.resumed ?? '—'}, ${effects.kinds.join('→')}`,
    );
    const sent = lines.filter(
      (l) =>
        l.kind === 'message.delivered' &&
        (dataOf(l).ref?.id === late.cmdId || dataOf(l).ref?.id === late.askId),
    );
    row(
      'поздний ответ: не доставлен ни одному шагу',
      sent.length === 0,
      sent.length
        ? sent.map((l) => `${dataOf(l).ref.kind} → ${l.stepId?.slice(-6)}`).join('; ')
        : '',
    );
  } else if (facts.lateAsk === null) {
    row('поздний ответ: модель задала вопрос по записке', false, 'вопроса после возврата не было');
  }
  return rows;
}

/** Конец задачи — общий для обеих цепочек (вмешательства не должны её уронить). */
export function endRows(lines) {
  const outcome = outcomeOf(lines);
  return [
    { what: 'задача кончилась', ok: lines.some((l) => kindOf(l) === 'task.ended'), detail: '' },
    { what: 'исход задачи done', ok: outcome === 'done', detail: outcome ?? 'нет task.ended' },
  ];
}

/** Блок `interventions` для run.json: пункты, факты ходов, итог. */
export function judgeInterventions({ chain, lines, coreLog, facts }) {
  const rows = [
    ...(chain === 'chain-a'
      ? judgeChainA({ lines, coreLog, facts })
      : judgeChainB({ lines, facts })),
    ...endRows(lines),
  ];
  return { chain, moves: CHAINS[chain], rows, passed: rows.every((r) => r.ok), facts };
}
