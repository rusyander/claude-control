/**
 * Модель сухого прогона живых ног этапа 13 (P10) — сценарий `packages/stub-model`. Один модуль
 * грузят маршрут-заглушка ядра стенда (`routes.stub`, процесс ядра) и заглушка входа CLI в процессе
 * драйвера: решение — только по телу запроса, без общего состояния, поэтому оба входа ведут сессию
 * одинаково. В `--real` этого модуля нет: те же шаги делает настоящая модель, суд тот же.
 *
 * Что делает модель:
 *   - шаги ведущего (приём, разведка, план…): один `step_done` (`stepDoneScript` проверки ленты);
 *   - шаг работы/исправления у ноги заметок держится (`holdMs`): задачу берут вручную на живом шаге;
 *   - чат перехвата: на первое слово — «TAKEOVER-CHAT-READY»;
 *   - сообщение «Заметки к правкам»: на каждый блок `путь:строка` — Read файла (раз на файл) и Edit
 *     строки цитаты на текст в обратных кавычках из заметки, затем «заметки приняты»;
 *   - сообщение с блоком «Элемент со страницы сайта»: Read и Edit каталога строк веб-приложения —
 *     текст элемента на текст в «ёлочках» из просьбы человека, затем «элемент поправлен»;
 *   - шаг прохода (`(walk, step `): открыть стенд, проверить текст корня приложения, сдать шаг;
 *   - `window: true` (нога лимита): каждый запрос — отказ окна подписки до сброса.
 */
import { stepDoneScript } from '../../check-core-timeline.mjs';

const STEP = /agentdeck-step: ?([0-9a-f-]{36})/;
const PREFIX = 'mcp__agentdeck__';
export const NOTES_HEADER = 'Заметки к правкам';
export const PICK_HEADER = 'Элемент со страницы сайта';
export const TAKEOVER_READY = 'TAKEOVER-CHAT-READY';
export const NOTES_DONE = 'заметки приняты';
export const PICK_DONE = 'элемент поправлен';
/** Каталоги строк веб-приложения синтетического репозитория (заголовок — ключ `app.title`). */
export const WEB_CATALOGS = ['packages/web/src/i18n/en.ts', 'packages/web/src/i18n/ru.ts'];

function flat(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b?.type !== 'tool_result')
    .map((b) => (typeof b === 'string' ? b : (b?.text ?? '')))
    .filter(Boolean)
    .join('\n');
}

const isToolResult = (m) =>
  m?.role === 'user' &&
  Array.isArray(m.content) &&
  m.content.some((b) => b?.type === 'tool_result');

/** Последнее слово человека (не результат инструмента) и число результатов инструментов после него. */
export function lastWords(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== 'user' || isToolResult(m)) continue;
    const words = flat(m.content);
    if (!words.trim()) continue;
    return { words, done: messages.slice(i + 1).filter(isToolResult).length };
  }
  return { words: '', done: 0 };
}

/**
 * Рабочий каталог сеанса: «Primary working directory: …» раздела окружения CLI. Где он лежит,
 * зависит от версии (2.1.322 — сообщение `role: system` внутри `messages`, не `system`), поэтому
 * ищется во всём теле; строка JSON раскрывается обратно (обратные косые Windows).
 */
export function cwdOf(body) {
  const text = JSON.stringify(body ?? {});
  const found = /(?:Primary working directory|Working directory): ?((?:[^"\\]|\\[^n])+?)\\n/.exec(
    text,
  );
  if (!found) return '';
  try {
    return JSON.parse(`"${found[1]}"`).trim();
  } catch {
    return '';
  }
}

const joinPath = (dir, rel) => `${dir.replace(/[\\/]+$/, '')}/${rel}`.replaceAll('\\', '/');

/**
 * Блоки сообщения заметок (`notesMessage` панели): `путь:строка`, `> текст строки`, заметка.
 * Замена — текст в обратных кавычках заметки; блока без неё модель не правит.
 */
export function notesOf(words) {
  const at = words.indexOf(NOTES_HEADER);
  if (at < 0) return [];
  return words
    .slice(at + NOTES_HEADER.length)
    .split(/\n\s*\n/)
    .map((block) => /^\s*(.+?):(\d+)\n> ?(.*)\n([\s\S]*)$/.exec(block))
    .filter(Boolean)
    .map(([, path, line, quote, note]) => ({
      path: path.trim(),
      line: Number(line),
      quote,
      replace: /`([^`]+)`/.exec(note)?.[1] ?? null,
    }))
    .filter((n) => n.replace !== null);
}

/** Ходы правки: Read раз на файл перед первой правкой в нём, затем Edit. */
function editMoves(cwd, edits) {
  const moves = [];
  const read = new Set();
  for (const e of edits) {
    const file = joinPath(cwd, e.path);
    if (!read.has(file)) {
      moves.push({ name: 'Read', args: { file_path: file } });
      read.add(file);
    }
    moves.push({ name: 'Edit', args: { file_path: file, old_string: e.old, new_string: e.new } });
  }
  return moves;
}

function playMoves(moves, done, finalText) {
  const move = moves[done];
  return move ? { tool: move } : { text: finalText };
}

/** Вызовы инструментов модели в этой сессии (anthropic-messages). */
function callsOf(body) {
  const out = [];
  for (const m of Array.isArray(body?.messages) ? body.messages : []) {
    if (m?.role !== 'assistant' || !Array.isArray(m.content)) continue;
    for (const c of m.content)
      if (c?.type === 'tool_use') out.push({ name: String(c.name), input: c.input ?? {} });
  }
  return out;
}

/** Ход прохода: следующий по плану; инструмент отложен — сначала ToolSearch всех разом. */
function walkCall(ctx, plan, stepId) {
  const used = callsOf(ctx.request.body).filter((c) => c.name !== 'ToolSearch');
  const move = plan[used.length];
  if (!move) return { text: 'Walked.' };
  const full = PREFIX + move.tool;
  const tools = ctx.info.tools.map((t) => t.name);
  const args = move.tool === 'step_done' ? { stepId, ...move.args } : move.args;
  if (tools.includes(full)) return { tool: { name: full, args } };
  const searched = callsOf(ctx.request.body).some(
    (c) => c.name === 'ToolSearch' && String(c.input?.query ?? '').includes(full),
  );
  if (tools.includes('ToolSearch') && !searched) {
    const names = [...new Set(plan.map((p) => PREFIX + p.tool))];
    return { tool: { name: 'ToolSearch', args: { query: `select:${names.join(',')}` } } };
  }
  return { text: `no ${move.tool} tool here` };
}

/**
 * План прохода: запись — открыть стенд, проверить заголовок корня приложения, сдать; проход
 * расхождения — открыть и сдать.
 */
export function walkPlan(text, title) {
  const base = /Walk the stand (https?:\/\/[^\s"\\)]+)/.exec(text)?.[1] ?? '';
  const done = (summary) => ({
    tool: 'step_done',
    args: { outcome: 'done', requirements: [], summary },
  });
  const open = base ? [{ tool: 'browse_open', args: { url: `${base}/` } }] : [];
  // Проход расхождения (`recorded/replay.ts`): цель — пройти записанные шаги до упавшего.
  if (text.includes('through the recorded steps'))
    return [...open, done('mismatch walk: the stand opens')];
  return [
    ...open,
    {
      tool: 'browse_expect',
      args: { expect: 'visible', target: { role: 'heading', name: title } },
    },
    done(`the start page shows the heading ${title}`),
  ];
}

/**
 * Ответ на сообщение «Заметки к правкам»: ходы правки по блокам заметок, затем «заметки приняты»;
 * не сообщение заметок — `null`. Один и тот же у ноги заметок и у сухой модели прогона вмешательств
 * (`proof/notes-dry-script.mjs`): логики правки в двух местах нет.
 */
export function notesReply(body) {
  const { words, done } = lastWords(body);
  if (!words.includes(NOTES_HEADER)) return null;
  const edits = notesOf(words).map((n) => ({ path: n.path, old: n.quote, new: n.replace }));
  return playMoves(editMoves(cwdOf(body), edits), done, NOTES_DONE);
}

/**
 * Ответ на первое слово чата перехвата («… вручную и работает в её копии»): готовность; шаг
 * работы/исправления с теми же словами в брифе и не-чат — `null`.
 */
export function takeoverReply(body, text = JSON.stringify(body)) {
  const { words } = lastWords(body);
  const opening = words.includes('вручную и работает') || text.includes('вручную и работает');
  if (opening && !/(work|fix), step /.test(words))
    return { text: `${TAKEOVER_READY}: жду указаний.` };
  return null;
}

/** Сценарий для `startStubModel({ script })` и `routes.stub[].script` ядра. */
export function liveLegsScript(opts = {}) {
  const lead = stepDoneScript({});
  const title = opts.title ?? 'Ledgerly';
  return (ctx) => {
    const body = ctx.request.body ?? {};
    if (opts.window) {
      const resetsAt = Math.ceil((Date.now() + (opts.windowMs ?? 20 * 60_000)) / 1000);
      return {
        error: { status: 429, type: 'rate_limit_error', message: 'rate limited' },
        window: { utilization: 1, resetsAt, status: 'rejected', claim: 'five_hour' },
      };
    }
    const text = JSON.stringify(body);
    const { words, done } = lastWords(body);
    const notes = notesReply(body);
    if (notes) return notes;
    if (words.includes(PICK_HEADER)) {
      const elementText = /- текст: (.+)/.exec(words)?.[1]?.trim() ?? '';
      const target = /«([^»]+)»/.exec(words)?.[1] ?? '';
      // Язык страницы зависит от браузера — правятся оба каталога строк.
      const edits =
        elementText && target
          ? WEB_CATALOGS.map((path) => ({
              path,
              old: `'app.title': '${elementText}'`,
              new: `'app.title': '${target}'`,
            }))
          : [];
      return playMoves(editMoves(cwdOf(body), edits), done, PICK_DONE);
    }
    const ready = takeoverReply(body, text);
    if (ready) return ready;
    const stepId = STEP.exec(text)?.[1];
    if (!stepId) return { text: 'stub side reply' };
    if (text.includes('(walk, step ')) return walkCall(ctx, walkPlan(text, title), stepId);
    if (opts.holdWork && (text.includes('(work, step ') || text.includes('(fix, step ')))
      return { text: 'работаю', holdMs: 900_000 };
    return lead(ctx);
  };
}
