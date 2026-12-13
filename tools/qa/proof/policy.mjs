/**
 * Политика ответов харнесса (этап 13, P3) — человек, который не думает за модель:
 * - вопрос запуска (`split:<id>`) — «запустить» (`approve-split`); при остановке `plan` он и есть
 *   конец прогона: план готов, человек решает дальше сам;
 * - карточка приёма (`intake:<task>`) — «Подтвердить карточку» (рекомендации ведущего приняты);
 * - класс (`classify:<task>`) — класс, который рекомендовало ядро (из текста вопроса);
 * - круги шага исчерпаны (`round-cap`) — «Остановить единицу»: не крутить шаг бесконечно;
 * - прочий блокирующий — рекомендация из текста, иначе первый вариант, иначе «решите сами»;
 * - неблокирующий (у вопроса есть действие по умолчанию) — не трогается: ядро идёт само, и ответ
 *   харнесса только раздул бы счёт вмешательств.
 * Каждый ответ — та же команда, что шлёт карточка панели (`commandsFor`), с доказательством
 * человека, и потому честно считается вмешательством. Окно лимита — просто ожидание.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { wait } from '../throwaway-stand.mjs';
import { splitHandoffEdit } from './delegation.mjs';

const CONFIRM = new Set(['Подтвердить карточку', 'Confirm the card']);
const FREE = 'Решите сами по умолчанию и продолжайте.';
const POST_TO_MR = new Set(['Отписать в MR', 'Post to the MR']);

/** Задача кончилась: строка `task.ended` в журнале ядра. */
export function taskEnded(coreHome, taskId) {
  const file = join(coreHome, 'tasks', taskId, 'journal.jsonl');
  return existsSync(file) && readFileSync(file, 'utf8').includes('"kind":"task.ended"');
}

/** Родитель задачи из её `task.created`; `undefined` — журнала или строки создания ещё нет. */
function parentOf(coreHome, taskId) {
  const file = join(coreHome, 'tasks', taskId, 'journal.jsonl');
  if (!existsSync(file)) return undefined;
  const line = readFileSync(file, 'utf8')
    .split('\n')
    .find((l) => l.includes('"kind":"task.created"'));
  if (!line) return undefined;
  return JSON.parse(line).data?.parentTaskId ?? null;
}

/**
 * Дочерние задачи XL этой задачи (W3-18): журналы ядра, чей `task.created` несёт её `parentTaskId`.
 * У каждой своя карточка приёма (`intake:<child>`) — без ответа на неё ребёнок стоит, а родитель
 * не кончается (прогон 001c простоял до тайм-аута). `known` — кэш уже прочитанных строк создания.
 */
export function childTasksOf(coreHome, taskId, known = new Map()) {
  const dir = join(coreHome, 'tasks');
  if (!existsSync(dir)) return [];
  const out = [];
  for (const id of readdirSync(dir)) {
    if (id === taskId) continue;
    if (!known.has(id)) {
      const parent = parentOf(coreHome, id);
      if (parent === undefined) continue;
      known.set(id, parent);
    }
    if (known.get(id) === taskId) out.push(id);
  }
  return out;
}

/** Предел `units` в команде `edit-split` (packages/contracts: `.max(20)`). */
const MAX_SPLIT_UNITS = 20;

const recommendedIn = (question = '') =>
  /Рекомендация: «([^»]+)»/.exec(question)?.[1] ?? /Recommended: “([^”]+)”/.exec(question)?.[1];

/**
 * Решение по одному открытому вопросу: команда, конец прогона или «оставить ядру».
 * `handoff` (`--force-handoff`, WP13) — `{ done, units }`: пока `done` нет, первое деление, где подпись
 * и вызывающие вместе, правится командой `edit-split` (`splitHandoffEdit`), а не принимается; делению
 * без такой единицы правка не нужна — `approve-split` с пометкой `notNeeded`.
 */
export function decide(ask, { taskId, stop, kind, handoff }) {
  if (ask.source === 'launch' && ask.dedupe?.startsWith('split:')) {
    if (stop === 'plan') return { end: 'plan-stop' };
    const splitId = ask.dedupe.slice('split:'.length);
    if (handoff && !handoff.done) {
      const edit = splitHandoffEdit(handoff.units ?? []);
      // Схема `edit-split` держит не больше 20 единиц, а правка добавляет ещё одну: деление, уже
      // дошедшее до предела, ядро отвергло бы — это «правка не нужна», а не «правка отвергнута» (F-461).
      if (edit && (handoff.units?.length ?? 0) >= MAX_SPLIT_UNITS)
        return {
          kind: 'approve-split',
          fields: { splitId },
          notNeeded: `в делении уже ${MAX_SPLIT_UNITS} единиц — предел схемы, лишнюю часть не добавить`,
          // Правка нужна, но не поместилась: блок передачи красный, а не «не измерено» (F-462).
          limit: true,
        };
      if (edit)
        return {
          kind: 'edit-split',
          fields: { splitId, units: edit.units },
          handoff: edit.moved,
        };
      return {
        kind: 'approve-split',
        fields: { splitId },
        notNeeded: handoff.units?.length
          ? 'подпись и вызывающие уже в разных частях или в одном пакете'
          : 'деление не показано в виде задачи',
      };
    }
    return { kind: 'approve-split', fields: { splitId } };
  }
  const options = ask.options ?? [];
  const answer = (text) => ({ kind: 'answer', fields: { askId: ask.askId, answer: text } });
  // Ревью с остановкой `mr`: человек поставил задачу ради замечаний в MR — «Отписать в MR», хотя
  // безопасная рекомендация пресета — «Ничего не делать».
  if (kind === 'review' && stop === 'mr') {
    const post = options.find((o) => POST_TO_MR.has(o));
    if (post) return answer(post);
  }
  if (ask.defaultAction) return { leave: `default ${ask.defaultAction}` };
  if (ask.dedupe === `intake:${taskId}`)
    return answer(options.find((o) => CONFIRM.has(o)) ?? options[0] ?? 'Подтвердить карточку');
  // Круги исчерпаны — человек не гонит шаг дальше по кругу: единица останавливается, прогон краснеет
  // с названной причиной («ещё круг» на каждый вопрос крутил финальную проверку 31 раз).
  if (ask.source === 'round-cap') {
    const stopUnit = options.find((o) => /^(Остановить единицу|Stop the unit)/.test(o));
    if (stopUnit) return answer(stopUnit);
  }
  if (ask.dedupe === `classify:${taskId}`) {
    const cls = /(?:—|:)\s*([SML])\s*\(/.exec(ask.question ?? '')?.[1];
    return answer(cls ?? options[0] ?? 'M');
  }
  const rec = recommendedIn(ask.question);
  if (rec && (options.length === 0 || options.includes(rec))) return answer(rec);
  return answer(options[0] ?? FREE);
}

/**
 * Ведёт задачу до конца: опрос вида задачи через прокладку панели (её читает страница), ответы по
 * политике — и так же у каждой дочерней задачи XL (её вопросы отвечаются командой на ребёнка).
 * Итог — `ended` (кончился родитель) | `plan-stop` | `timeout`; журнал политики — в `log`.
 *
 * Срок `minutes` — время бодрствования машины, а не стенных часов: сон их двигает, и прогон, ушедший
 * в спячку на ночь, кончался по сроку во сне (rr-l-01 real3, 02.12: спячка 524 мин из 612, задача
 * не дошла до конца, прогон не годен). `slept()` — сон машины с начала задачи, мс (строки
 * `clock.jump` журналов, `sleepOfTree`; null — не измерен, как 0); читается, только когда стенной
 * срок вышел, и срок сдвигается на него. Без `slept` срок стенной, как раньше.
 */
export async function drive({
  stand,
  client,
  taskId,
  stop,
  kind,
  minutes,
  log,
  slept = () => 0,
  forceHandoff = false,
}) {
  const until = Date.now() + minutes * 60_000;
  // `--force-handoff`: правка деления корневой задачи один раз (`decide`), дальше — обычное «запустить».
  const handoff = forceHandoff ? { done: false, units: [] } : undefined;
  let asleep = 0;
  const open = () => {
    if (Date.now() < until + asleep) return true;
    const ms = slept() ?? 0;
    if (ms > asleep) {
      asleep = ms;
      log.push({ at: Date.now(), act: 'deadline-moved-by-sleep', sleptMs: ms });
    }
    return Date.now() < until + asleep;
  };
  const done = new Set();
  const tries = new Map();
  const known = new Map();
  let last = '';
  let down = '';
  while (open()) {
    if (taskEnded(stand.coreHome, taskId)) return { end: 'ended' };
    try {
      const ended = await pass();
      if (ended) return ended;
      down = '';
    } catch (error) {
      // Панель или ядро стенда сняты вмешательством (P9: перезапуск посреди шага) — опрос ждёт их
      // возвращения, а не роняет прогон; в журнал политики — один раз на причину.
      const why = String(error?.cause?.code ?? error?.message ?? error);
      if (why !== down) log.push({ at: Date.now(), act: 'stand-unreachable', why });
      down = why;
    }
    await wait(1000);
  }
  return { end: 'timeout', state: last };

  /** Один проход по открытым вопросам задачи и её детей; `{ end, ask }` — конец прогона. */
  async function pass() {
    for (const tid of [taskId, ...childTasksOf(stand.coreHome, taskId, known)]) {
      const view = (await stand.api(`/core/tasks/${encodeURIComponent(tid)}`)).body?.view;
      if (tid === taskId) last = view?.state ?? last;
      if (handoff && tid === taskId) handoff.units = view?.split?.units ?? [];
      const open = (view?.asks ?? []).filter((a) => a.state === 'open' && !done.has(a.askId));
      for (const ask of open) {
        const act = decide(ask, {
          taskId: tid,
          stop,
          kind,
          handoff: tid === taskId ? handoff : undefined,
        });
        const note = {
          at: Date.now(),
          ...(tid === taskId ? {} : { taskId: tid }),
          askId: ask.askId,
          source: ask.source,
          dedupe: ask.dedupe,
        };
        if (act.end) {
          log.push({ ...note, act: act.end });
          return { end: act.end, ask };
        }
        if (act.leave) {
          done.add(ask.askId);
          log.push({ ...note, act: 'leave', why: act.leave });
          continue;
        }
        if (act.notNeeded) {
          log.push({
            ...note,
            act: 'handoff-not-needed',
            why: act.notNeeded,
            ...(act.limit ? { limit: true } : {}),
          });
          handoff.done = true;
        }
        const got = await client.command(tid, act.kind, act.fields);
        const n = (tries.get(ask.askId) ?? 0) + 1;
        tries.set(ask.askId, n);
        log.push({
          ...note,
          act: act.kind,
          // Поля правки деления — не в журнал целиком (единицы — в журнале задачи), а перенос.
          fields: act.handoff
            ? { splitId: act.fields.splitId, units: act.fields.units.length }
            : act.fields,
          ...(act.handoff ? { handoff: act.handoff } : {}),
          status: got.body?.status ?? got.status,
        });
        // Правка деления считается сделанной, только когда ядро её применило: отвергнутая правка не
        // должна уходить в «передача проверена» (F-94) — прогон кончается с названной причиной.
        if (act.handoff && got.applied) handoff.done = true;
        if (act.handoff && !got.applied) {
          // Сбой транспорта (5xx) и конфликт состояния (409) — переходные: вопрос остаётся открытым,
          // следующий проход шлёт правку снова по свежему виду, до трёх попыток (F-463). Отказ самого
          // ядра (`rejected`, 200) — решение, не сбой: прогон кончается сразу (F-94).
          const status = Number(got.status);
          if ((status >= 500 || status === 409) && n < 3) {
            log.push({ ...note, act: 'handoff-retry', status });
            continue;
          }
          const code = got.body?.code ?? null;
          const reason = got.body?.reason ?? null;
          log.push({ ...note, act: 'handoff-refused', code, reason });
          return { end: 'handoff-refused', ask, code, reason };
        }
        if (got.applied || n >= 3) done.add(ask.askId);
      }
    }
    return null;
  }
}
