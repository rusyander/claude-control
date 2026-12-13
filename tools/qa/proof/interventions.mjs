/**
 * Живые вмешательства прогона доказательства (этап 13, P9): `proof-run.mjs --intervene chain-a|chain-b`
 * ведёт задачу политикой как обычно, а рядом этот модуль делает ходы человека посреди шага и снимает
 * факты в момент хода. Пункты считает `interventions-judge.mjs` по журналу после конца задачи.
 *
 * «Посреди шага» — из журнала: `step.started` шага работы и первый вызов инструмента его сеанса.
 * Шаг ищется в задаче и её детях XL: разложенная задача работает в детях, а у родителя шага работы
 * нет (прогон 4 цепочки B, 12.12: двадцать минут ожидания впустую). Нашёлся у ребёнка — все ходы
 * дальше (команды, места, журнал, суд) идут в ребёнка. Каждое ожидание со сроком; срок вышел — ход красный с его именем, остальные ходы цепочки не идут
 * (они стоят на том же шаге). Помощники журнала, мест и ожидания — из набора заглушек
 * (`interventions/{stand,checks}.ts`), не свои копии.
 *
 * Цепочка A (один шаг): `set-model` (на задачу, `now`) → SIGKILL ядра и подъём нового → перезапуск
 * прокладки панели и слово шагу (`message-to-step`) через новую с числом страницы из прежней.
 * Цепочка B: `take-over` → безопасная точка → правка README.md в копии → заметки к правкам в чате
 * перехвата (`diff-notes`, браузер стенда с фронтом; снимки и журналы — в `outDir`) → `hand-back` с
 * запиской → неблокирующий вопрос модели по записке, снятый концом шага → поздний `answer`.
 * В сухом прогоне ход модели держится файлом удержания на время смерти ядра и перезапуска панели:
 * у заглушки шаг короток, без удержания он кончился бы раньше хода.
 */
import { appendFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  LATE_ASK_ACTION,
  LATE_ASK_MARKER,
  LATE_ASK_QUESTION,
} from '../../../apps/core/src/stub-tasks/__fixtures__/proof/dry-script.ts';
import { commandEffects } from '../../../apps/core/src/stub-tasks/__fixtures__/proof/interventions/checks.ts';
import {
  coreLog,
  journalOf,
  seatsOf,
  until,
} from '../../../apps/core/src/stub-tasks/__fixtures__/proof/interventions/stand.ts';
import { SESSION_MACHINE, STEP_MACHINE } from '../../../packages/contracts/src/core/states.ts';
import { uuidv7 } from '../core-scenario-stand.mjs';
import { firstActAfter } from './interventions-judge.mjs';
import { childTasksOf } from './policy.mjs';

/** Модель, на которую человек переводит задачу: в сухом — вторая модель маршрута-заглушки. */
export const TARGET_MODEL = { dry: 'stub-model-b', real: 'sonnet' };
/** Слово шагу через новую прокладку — то, что человек пишет в чат шага. */
export const PANEL_WORD = 'Proof P9: the panel restarted; carry on with the step as planned.';
export const HAND_EDIT = '\nproof P9: line added by the human during the takeover\n';

/**
 * Записка возврата: метка сухого сценария и просьба задать один неблокирующий вопрос. Действие
 * названо дословно: вопрос без типизированного действия ядро решает само, открытого вопроса нет.
 */
export const handBackNote = () =>
  `${LATE_ASK_MARKER} The human appended a line to README.md during the takeover — keep it. ` +
  `Before you call step_done, call ask_human exactly once with blocking=false, ` +
  `options ["yes","no"], recommendation "yes", action ${JSON.stringify(LATE_ASK_ACTION)} ` +
  `and the question "${LATE_ASK_QUESTION}"; do not wait for the answer, finish the step.`;

const terminal = (machine, state) => machine.terminal.includes(state);
const lastSeq = (lines) => lines.at(-1)?.seq ?? 0;

/** Середина шага вида `stepKind`: шаг начат, его сеанс уже вызвал инструмент; иначе `undefined`. */
export function midStep(lines, stepKind = 'work', sinceSeq = 0) {
  for (const s of lines) {
    if (s.kind !== 'step.started' || s.seq <= sinceSeq || s.data?.stepKind !== stepKind) continue;
    const { stepId } = s.data;
    const session = lines.find((l) => l.kind === 'session.started' && l.stepId === stepId);
    if (!session) continue;
    const tool = lines.find(
      (l) => l.kind === 'tool.event' && l.sessionId === session.sessionId && l.seq > session.seq,
    );
    if (!tool) continue;
    return {
      stepId,
      sessionId: session.sessionId,
      model: session.data?.modelAsked ?? null,
      hostPid: session.data?.hostPid ?? null,
      toolSeq: tool.seq,
    };
  }
  return undefined;
}

/**
 * `midStep` по дереву задачи: сперва сама задача, потом дети XL в порядке `ids`. Возвращает шаг с
 * `taskId` задачи, где он нашёлся, — туда идут ходы дальше.
 */
export function midStepInTree(ids, readLines, stepKind = 'work') {
  for (const id of ids) {
    const got = midStep(readLines(id), stepKind);
    if (got) return { ...got, taskId: id };
  }
  return undefined;
}

/** Шаг ещё идёт: не кончился и не заявил `step_done`. */
export function stepLive(lines, stepId) {
  let state = 'running';
  for (const l of lines) {
    if (l.stepId !== stepId) continue;
    if (l.kind === 'step.claimed' || l.kind === 'step.ended') return false;
    if (l.kind === 'step.transition') state = l.data?.to ?? state;
  }
  return !terminal(STEP_MACHINE, state);
}

/** Сеанс снят (безопасная точка паузы): его переход в конец машины. */
export function sessionEnded(lines, sessionId) {
  return lines.some(
    (l) =>
      l.kind === 'session.transition' &&
      l.data?.sessionId === sessionId &&
      terminal(SESSION_MACHINE, l.data?.to),
  );
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/**
 * Ходы цепочки. Возвращает факты для суда; ошибки ходов — в `facts.failures` (ход назван), сам
 * модуль не бросает: прогон доводит задачу до конца и собирает её как обычно.
 */
export async function intervene({
  chain,
  stand,
  client,
  taskId,
  dry,
  holdFile,
  waitMs,
  log,
  outDir,
}) {
  const home = { home: stand.coreHome, machine: stand.coreHome };
  const rootTaskId = taskId;
  const journal = (id) => {
    try {
      return journalOf(home, id);
    } catch {
      return [];
    }
  };
  // Задача ходов: корень, пока шаг не нашёлся у ребёнка XL (тогда `taskId` — ребёнок).
  const lines = () => journal(taskId);
  // Кончился корень, а условия нет — ждать дальше нечего: ход красный сразу, с тем же именем.
  // Корень кончается последним (ждёт детей), поэтому конец смотрится по нему.
  const wait = (probe, label, ms = waitMs) =>
    until(
      () => {
        const got = probe(lines());
        if (got === undefined && journal(rootTaskId).some((l) => l.kind === 'task.ended'))
          throw new Error(`задача кончилась раньше, чем случилось: ${label}`);
        return got;
      },
      label,
      ms,
    );
  const kids = new Map();
  const seats = () =>
    seatsOf(home)
      .filter((s) => s.ticket.taskId === taskId)
      .map((s) => ({ ticketId: s.ticket.ticketId, holder: s.ticket.holder?.sessionId ?? null }));
  const note = (act, extra = {}) => log.push({ at: Date.now(), act, ...extra });

  /** Команда и её повтор тем же `cmdId` прямо в ядро (как повторит панель после обрыва). */
  async function once(kind, fields) {
    const cmdId = uuidv7();
    const send = async () =>
      client.direct('POST', '/v1/commands', {
        cmdId,
        kind,
        target: { taskId },
        fields,
        proof: await client.proof(),
      });
    const first = await send();
    const before = commandEffects(lines(), cmdId).kinds;
    const again = await send();
    const after = commandEffects(lines(), cmdId).kinds;
    note(kind, { cmdId, status: first.body?.status ?? first.status });
    return {
      cmdId,
      reply: first.body,
      replay: { first: first.body, again: again.body, before, after },
    };
  }

  const facts = { chain, taskId, failures: [] };
  const leg = async (name, body) => {
    try {
      await body();
      return true;
    } catch (error) {
      facts.failures.push({ leg: name, error: String(error?.message ?? error).slice(0, 2000) });
      note('leg-failed', { leg: name });
      return false;
    }
  };
  const applied = (name, sent) => {
    if (sent.reply?.status !== 'applied')
      throw new Error(`${name} не применена: ${JSON.stringify(sent.reply).slice(0, 600)}`);
  };

  let step;
  const found = await leg('середина шага работы', async () => {
    step = await wait(
      () => midStepInTree([rootTaskId, ...childTasksOf(stand.coreHome, rootTaskId, kids)], journal),
      'середина шага работы (step.started + первый вызов инструмента его сеанса)',
    );
    taskId = step.taskId;
    facts.step = step;
    facts.taskId = taskId;
  });
  if (!found) return facts;

  if (chain === 'chain-a') {
    try {
      await chainA();
    } finally {
      if (holdFile && existsSync(holdFile)) rmSync(holdFile, { force: true });
    }
  } else await chainB();
  return facts;

  async function chainA() {
    const model = dry ? TARGET_MODEL.dry : TARGET_MODEL.real;
    const okSet = await leg('set-model', async () => {
      const atSeq = lastSeq(lines());
      const sent = await once('set-model', {
        scope: 'task',
        scopeId: taskId,
        model,
        effort: null,
        timing: 'now',
      });
      facts.setModel = { ...sent, model, atSeq };
      applied('set-model', sent);
    });
    if (!okSet) return;
    const okKill = await leg('core-kill', async () => {
      await wait(
        (l) => firstActAfter(l, step.stepId, facts.setModel.atSeq),
        'действие сеанса шага после смены модели',
      );
      if (!stepLive(lines(), step.stepId)) throw new Error('шаг кончился раньше SIGKILL');
      if (dry && holdFile) writeFileSync(holdFile, '');
      const seatsBefore = seats();
      const atSeq = lastSeq(lines());
      const { killedPid } = await stand.killCore();
      const hostAlive = alive(step.hostPid);
      const seatsAfter = seats();
      const { pid } = await stand.restartCore();
      facts.kill = {
        atSeq,
        killedPid,
        restartedPid: pid,
        hostPid: step.hostPid,
        hostAlive,
        seatsBefore,
        seatsAfter,
      };
      note('core-kill', { killedPid, restartedPid: pid, hostAlive });
      await until(
        () =>
          coreLog(home).find((e) => e.event === 'loop.reattach' && e.sessionId === step.sessionId),
        'loop.reattach сеанса шага новым ядром',
        waitMs,
      );
    });
    if (!okKill) return;
    await leg('panel-restart', async () => {
      if (!stepLive(lines(), step.stepId))
        throw new Error('шаг кончился раньше перезапуска панели');
      // Число страницы — через прежнюю прокладку, до её смерти (страница открыта до перезапуска).
      const page = uuidv7();
      const minted = await stand.api(`/core/nonce?page=${page}`);
      if (minted.status !== 200) throw new Error(`число страницы: ${minted.status} ${minted.text}`);
      const atSeq = lastSeq(lines());
      const { killedPid, pid } = await stand.restartHard();
      const cmdId = uuidv7();
      const body = {
        cmdId,
        kind: 'message-to-step',
        target: { taskId },
        fields: { stepId: step.stepId, text: PANEL_WORD },
        proof: { nonce: minted.body.nonce, page },
      };
      const first = await stand.api('/core/commands', { method: 'POST', body });
      const before = commandEffects(lines(), cmdId).kinds;
      const again = await stand.api('/core/commands', { method: 'POST', body });
      const after = commandEffects(lines(), cmdId).kinds;
      facts.panel = {
        atSeq,
        cmdId,
        oldPid: killedPid,
        newPid: pid,
        reply: first.body,
        replay: { first: first.body, again: again.body, before, after },
      };
      note('panel-restart', { cmdId, oldPid: killedPid, newPid: pid, status: first.body?.status });
      applied('message-to-step', facts.panel);
    });
  }

  async function chainB() {
    const okTake = await leg('take-over', async () => {
      const now = lines();
      facts.preRecords = now
        .filter((l) => l.kind === 'check.recorded')
        .map((l) => l.data?.recordId);
      const atSeq = lastSeq(now);
      const sent = await once('take-over', {});
      facts.takeover = { ...sent, atSeq, copy: sent.reply?.outcome?.copy ?? null };
      applied('take-over', sent);
      await wait(
        (l) => sessionEnded(l, step.sessionId) || !stepLive(l, step.stepId) || undefined,
        'безопасная точка паузы (сеанс шага снят)',
      );
      const copy = facts.takeover.copy;
      if (!copy) throw new Error('перехват не назвал копию');
      appendFileSync(join(copy, 'README.md'), HAND_EDIT);
      facts.edit = { file: 'README.md', copy };
    });
    if (!okTake) return;
    // Заметки к правкам в чате перехвата — тот же ход, что у ноги `diff-notes` (P10). Его провал —
    // красный пункт хода, но задача стоит на паузе перехвата: возврат идёт в любом случае.
    await leg('diff-notes', async () => {
      const chatTaskId = facts.takeover.reply?.outcome?.chatTaskId;
      const { copy } = facts.takeover;
      if (!chatTaskId)
        throw new Error(`перехват не назвал чат: ${JSON.stringify(facts.takeover.reply)}`);
      // Тяжёлые модули ноги — только когда ход идёт: суд и его тест их не грузят.
      const { notesInChat, removeNoteFiles } = await import('./live/notes-flow.mjs');
      const { until: untilNamed, viewOf } = await import('./live/common.mjs');
      try {
        await untilNamed(
          'сеанс чата перехвата',
          async () => ((await viewOf(client, chatTaskId))?.sessions ?? []).length > 0,
          dry ? 180 : 600,
        );
        facts.notes = await notesInChat({
          stand,
          chatTaskId,
          copy,
          dry,
          sabotage: undefined,
          say: (line) => {
            console.log(`  заметки: ${line}`);
            note('diff-notes', { say: line });
          },
          outDir,
        });
      } finally {
        // Файлы заметок — не правка человека: ни в разнице ветки задачи, ни в скрытых тестах их нет.
        removeNoteFiles(copy);
      }
    });
    const okBack = await leg('hand-back', async () => {
      const text = handBackNote();
      const atSeq = lastSeq(lines());
      const sent = await once('hand-back', { note: text });
      facts.handback = { ...sent, atSeq, note: text };
      applied('hand-back', sent);
    });
    if (!okBack) return;
    facts.lateAsk = null;
    await leg('late-answer', async () => {
      const ask = await wait(
        (l) =>
          l.find(
            (x) =>
              x.kind === 'human.asked' &&
              x.seq > facts.handback.atSeq &&
              x.data?.defaultAction !== null,
          ),
        'неблокирующий вопрос модели по записке возврата',
      );
      const { askId } = ask.data;
      await wait(
        (l) =>
          l.find(
            (x) =>
              x.kind === 'ask.transition' &&
              x.data?.askId === askId &&
              ['withdrawn', 'expired'].includes(x.data?.to),
          ),
        'снятие вопроса концом шага',
      );
      facts.lateAsk = { askId, stepId: ask.stepId, question: ask.data.question };
      const sent = await once('answer', { askId, answer: 'no' });
      facts.late = { ...sent, askId };
      applied('answer', sent);
    });
  }
}
