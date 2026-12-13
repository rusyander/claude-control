/**
 * Плечо P11 прогона доказательства (этап 13): одна задача S целиком на `local:own` — переходник
 * Claude Code → маршрутизатор llama-server, который держит ядро. Наложение настройки ядра
 * (`routes.localOwn`), протокол карты (видеопамять до и после, ни одного llama-server после) и
 * чтения прогона: окно базового контекста, опросы `/slots` в простое, свежесть ленты этапа.
 *
 * Два режима одной проводки: настоящий — сборка llama-server панели и модель каталога (замок
 * `ALLOW_LOCAL_MODEL=1`); подставной — маршрутизатор ядра `fake-router.mjs`, чей раннер сдаёт
 * задачу сценарием сухого прогона (`proofDryScript`), «память» раннера — 1 ГиБ в его каталоге.
 * Всё, что здесь судит, — чистые функции ниже; ввод-вывод — только в `prepareLocalLeg`.
 */
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { freemem } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  readPosixProcessTable,
  readProcessTable,
  terminateByHandle,
  WATCH_SLACK_MS,
} from '../../../apps/server/src/lib/kill-tree.mjs';
import {
  fakeRouterEntry,
  KIT_REPO,
  liveFakeRunners,
  llamaProcesses,
  nvidiaVram,
  readCatalog,
  resolveRealModel,
  TEMPLATES_DIR,
} from '../local-model-kit.mjs';
import { SINGLE_TASK_ROADS } from './single-task-roads.mjs';
import { keepLoadLogs } from './llama-load-logs.mjs';
import { writeGguf } from '../stub-llama.mjs';
import { createdOfStart, freePort } from '../throwaway-stand.mjs';

export const LOCAL_ROUTE = { kind: 'local', id: 'local:own' };
/** Запуск плана P11: модель, квант, окно 96 k, кеш q4. */
export const P11_MODEL = {
  tag: 'qwen3.8:27b',
  quant: 'UD-Q4_K_XL',
  context: 98_304,
  kvCache: 'q4_0',
};
/** Постоянный порт своей модели у панели человека: плечо его не занимает никогда. */
export const PANEL_FRONT_PORT = 11435;
export const VRAM_TOLERANCE_MIB = 200;
const MIB = 1024 ** 2;
/** «Память» подставного раннера: ощутимо больше допуска — оставшийся раннер краснит пункт карты. */
export const FAKE_RUNNER_MIB = 1024;
/** Виды ресурсов, которые заводит только маршрут своей модели. */
const MODEL_KINDS = new Set(['model-slot', 'model-server', 'model-load']);

// ── чистые части ─────────────────────────────────────────────────────────────────────────────

/** Наложение настройки ядра: маршрут `local:own` с одним сервером и одной моделью. */
export function localOwnOverlay({ server, model }) {
  if (!server?.command) throw new Error('localOwnOverlay: нет server.command');
  if (!model?.id || !model.path || !(model.sizeBytes > 0))
    throw new Error('localOwnOverlay: у модели нужны id, path и sizeBytes > 0');
  return {
    routes: {
      localOwn: {
        server: {
          command: server.command,
          ...(server.leadArgs?.length ? { leadArgs: [...server.leadArgs] } : {}),
          ...(server.extraArgs?.length ? { extraArgs: [...server.extraArgs] } : {}),
          ...(server.env && Object.keys(server.env).length ? { env: { ...server.env } } : {}),
        },
        models: [model],
      },
    },
  };
}

/**
 * Форма запуска панели (`ServerShape`) для P11: вся модель на карте, шаблон — из каталога, а MTP и
 * рекуррентность — из заголовка файла (`facts` = `readGgufFacts`), как у панели (`service.ts`):
 * рекуррентной модели `--cache-reuse` не передаётся, и аргументы плеча не расходятся с панелью.
 * Черновик MTP — только на сборке, где он не роняет сервер (`mtpSafe` = `mtpDraftSafe` панели).
 */
export function p11Shape({ entry, file, quant, context, kvCache, facts, mtpSafe = false }) {
  return {
    tag: entry.tag,
    file,
    quant,
    context,
    kvCache,
    device: 'gpu',
    mtp: (facts?.nextn ?? 0) > 0 && mtpSafe,
    recurrent: facts?.recurrent ?? false,
    offload: 'all',
    ...(entry.chatTemplateKwargs
      ? { templateKwargs: JSON.stringify(entry.chatTemplateKwargs) }
      : {}),
    ...(entry.chatTemplate ? { templateFile: join(TEMPLATES_DIR, entry.chatTemplate) } : {}),
  };
}

/** Модель маршрута: аргументы экземпляра — строками пресета, журнал модели — в свой файл. */
export function ownModelOf({ shape, sizeBytes, presetArgs, logFile }) {
  return {
    id: shape.tag,
    path: shape.file,
    sizeBytes,
    contextTokens: shape.context,
    tools: true,
    args: { ...presetArgs, ...(logFile ? { 'log-file': logFile } : {}) },
  };
}

/**
 * Видеопамять до и после, МиБ (занято): утечка — только рост сверх допуска. Убыль — не утечка:
 * карта общая, другие программы освобождают память за время прогона (P11 13.11: −2327 МиБ).
 */
export function vramVerdict(beforeMiB, afterMiB, toleranceMiB = VRAM_TOLERANCE_MIB, drift = {}) {
  if (!Number.isFinite(beforeMiB) || !Number.isFinite(afterMiB))
    return { ok: false, measured: false, delta: null, detail: 'видеопамять не прочитана' };
  const delta = Math.round(afterMiB - beforeMiB);
  const base = `до ${Math.round(beforeMiB)} МиБ, после ${Math.round(afterMiB)} МиБ, разница ${delta > 0 ? '+' : ''}${delta} МиБ (допуск роста +${toleranceMiB})`;
  if (delta <= toleranceMiB) return { ok: true, measured: true, delta, detail: base };
  // То же правило, что у ядра (`route/vram-drift.ts`): WDDM не даёт памяти по процессам, а за
  // долгий прогон растут программы рабочего стола (P11 15.11: +498 МиБ без llama-процессов).
  // Сбежавший потомок держит модель — почти весь след (пик прогона − до). Рост меньше половины
  // следа при пустом списке llama-процессов — дрейф, назван; от половины — утечка.
  const footprint = Number.isFinite(drift.peakMiB) ? Math.round(drift.peakMiB - beforeMiB) : null;
  if (footprint === null) return { ok: false, measured: true, delta, detail: base };
  if (drift.noLlama === true && delta * 2 < footprint)
    return {
      ok: true,
      measured: true,
      delta,
      footprint,
      detail: `${base}; след модели ${footprint} МиБ, рост меньше половины следа, llama-процессов нет — рост чужих программ, не утечка`,
    };
  return {
    ok: false,
    measured: true,
    delta,
    footprint,
    detail: `${base}; след модели ${footprint} МиБ${drift.noLlama === true ? ', рост от половины следа' : ', llama-процессы не исключены'}`,
  };
}

const pidsOf = (list) => list.map((p) => `${p.name} pid ${p.pid}`).join(', ');

/**
 * Процессы сервера моделей после прогона: `own` — дерево серверов плеча (личность из журнала),
 * `foreign` — прочие llama-server машины. Свой остался — провал; чужой — не трогается, а карта
 * судится «не измерено» (видеопамять держит не плечо). Не прочитаны — не «пусто», а отказ.
 */
export function llamaLeftVerdict(after) {
  if (!after || !Array.isArray(after.own) || !Array.isArray(after.foreign))
    return { ok: false, measured: false, left: null, detail: 'список процессов не прочитан' };
  const { own, foreign } = after;
  const parts = [];
  if (own.length) parts.push(pidsOf(own));
  if (foreign.length) parts.push(`чужой llama-server ${pidsOf(foreign)} — не тронут`);
  return {
    ok: own.length === 0 && foreign.length === 0,
    measured: own.length > 0 || foreign.length === 0,
    left: own,
    foreign,
    detail: parts.length ? parts.join('; ') : 'нет',
  };
}

/** Запас сверки времени создания: Windows — точно, POSIX — `etime` с точностью до секунды. */
const slackOf = (platform) => (platform === 'win32' ? 0 : WATCH_SLACK_MS);

/**
 * Личности серверов модели из журнала (`pid` + `start` записи ядра) → карта pid → время создания
 * (FILETIME) для сверки. Старт не разобрать — личность не доказать: такой сервер не свой.
 */
export function ownKnown(servers, platform = process.platform) {
  const known = new Map();
  for (const s of servers ?? []) {
    const created = s?.pid && s.start ? createdOfStart(s.start, platform) : undefined;
    if (typeof created === 'bigint') known.set(s.pid, created);
  }
  return known;
}

/**
 * Живые процессы плеча по снимку: хранитель сервера той же личности и его потомки; сирота
 * умершего хранителя — только с меткой дерева ядра (`marked`: pid с `AGENTDECK_TREE` = rid
 * ресурса сервера), рождённая не раньше хранителя. Ветка `planLeftoverKill` «ребёнок мёртвого
 * номера» без метки взяла бы чужой llama-server, который запустил процесс, получивший номер
 * хранителя и уже вышедший. Номера листьями вперёд, себя — никогда.
 */
export function ownAlive(table, known, platform = process.platform, marked = new Set()) {
  if (!table || known.size === 0) return [];
  const slack = BigInt(slackOf(platform)) * 10_000n;
  const near = (a, b) => (a > b ? a - b : b - a) <= slack;
  const byPid = new Map(table.map((row) => [row.pid, row]));
  const children = new Map();
  for (const row of table) {
    if (row.ppid === row.pid) continue;
    const list = children.get(row.ppid);
    if (list) list.push(row);
    else children.set(row.ppid, [row]);
  }
  const roots = [];
  for (const [pid, created] of known) {
    const row = byPid.get(pid);
    if (row && row.created > 0n && near(row.created, created)) roots.push(row);
  }
  const oldest = [...known.values()].reduce((a, b) => (b < a ? b : a));
  for (const pid of marked) {
    const row = byPid.get(pid);
    if (row && row.created > 0n && row.created + slack >= oldest) roots.push(row);
  }
  const order = [];
  const seen = new Set();
  const visit = (parent) => {
    if (seen.has(parent.pid)) return;
    seen.add(parent.pid);
    for (const kid of children.get(parent.pid) ?? [])
      if (kid.created > 0n && kid.created >= parent.created) visit(kid);
    order.push(parent.pid);
  };
  for (const root of roots) visit(root);
  return order.filter((pid) => pid !== process.pid);
}

/**
 * pid с меткой дерева своих серверов (`AGENTDECK_TREE` = rid ресурса `model-server` журнала) —
 * поиском ядра по окружению. Не прочитано — пусто: сирота без доказанной метки не своя.
 */
export async function markedPids(servers, sweep) {
  const out = new Set();
  for (const s of servers ?? []) {
    if (!s?.rid) continue;
    const found = await Promise.resolve(sweep(TREE_MARKER_NAME, s.rid)).catch(() => null);
    for (const id of found?.value ?? []) out.add(id.pid);
  }
  return out;
}

/** Метка дерева процессов сервера модели у ядра (`routes/local/own/server.ts`). */
const TREE_MARKER_NAME = 'AGENTDECK_TREE';

/** Личность из журнала — хранитель сервера (node `kept-launch`), не сам llama-server. */
const labelOf = (pid, known) =>
  known.has(pid) ? 'хранитель сервера модели' : 'потомок хранителя сервера модели';

/**
 * Снять ровно названные номера (как `killLeftovers`, но без своего плана): Windows — по
 * дескриптору со сверкой времени создания из снимка, POSIX — `SIGKILL`. Ушедшие сами — не ошибка.
 */
export function killExactly(pids, table, platform = process.platform, impl = {}) {
  if (pids.length === 0) return [];
  const send = impl.kill ?? ((target, signal) => process.kill(target, signal));
  if (platform === 'win32') {
    const terminate = impl.terminate ?? (impl.kill ? undefined : terminateByHandle);
    const created = new Map((table ?? []).map((row) => [row.pid, row.created]));
    const outcomes = terminate?.(pids.map((pid) => ({ pid, created: created.get(pid) })));
    if (outcomes) return pids.filter((pid) => outcomes.get(pid) === 'killed');
    // Без дескриптора номер не сверить — на Windows по голому номеру не снимаем.
    if (!impl.kill) return [];
  }
  const killed = [];
  for (const pid of pids) {
    try {
      send(pid, 'SIGKILL');
      killed.push(pid);
    } catch {
      // Уже вышел.
    }
  }
  return killed;
}

const promptOf = (u) => (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);

/** Чей ход: главный агент сеанса или подагент (у подагента — свой вызов инструмента). */
const agentOf = (u) =>
  u.subagent ? `${u.sessionId}|${u.parentToolUseId ?? 'subagent'}` : String(u.sessionId);

/**
 * Влез ли базовый контекст (системный промпт CLI + инструменты) в окно: первый ход каждого
 * агента (главного в сеансе и каждого подагента) — его промпт и есть база; судится каждая.
 * Переполненный промпт сервер отклоняет 400, и CLI пишет ход с нулевым расходом — поэтому база
 * 0 у любого агента — провал, а не «меньше окна». Пик — наибольший промпт прогона. Агент, которому
 * модель не ответила ни разу (`silent`), базу не мерил: он называется, но не судится; не ответила
 * никому — «не измерено», не зелёный.
 */
export function ctxFit(lines, contextTokens) {
  const first = new Map();
  // Агенты, которым модель ответила хоть раз. Сеанс без единого ответа (все ходы — отказ 400:
  // модель упала, P11 13.11) базу не мерил; он уже назван строкой «без ответа модели» покрытия
  // маршрута — второй раз здесь не судится, только называется.
  const answered = new Set();
  let peak = 0;
  for (const l of lines) {
    if (l.kind !== 'turn.usage') continue;
    if (promptOf(l.data) + (l.data.output ?? 0) > 0) answered.add(agentOf(l.data));
    if (l.data.remainder) continue;
    const tokens = promptOf(l.data);
    peak = Math.max(peak, tokens);
    const agent = agentOf(l.data);
    if (!first.has(agent)) first.set(agent, tokens);
  }
  const silent = [...first.keys()].filter((agent) => !answered.has(agent));
  const bases = [...first.entries()].filter(([agent]) => answered.has(agent));
  if (bases.length === 0 && silent.length > 0)
    return {
      ok: false,
      measured: false,
      agents: 0,
      baseTokens: 0,
      peakTokens: peak,
      contextTokens,
      zero: [],
      over: [],
      silent,
      detail: `не измерено: модель не ответила ни одному агенту (${silent.length})`,
    };
  const base = bases.length ? Math.max(...bases.map(([, t]) => t)) : 0;
  const zero = bases.filter(([, t]) => t === 0).map(([agent]) => agent);
  const over = bases.filter(([, t]) => t > contextTokens).map(([agent]) => agent);
  const ok = bases.length > 0 && zero.length === 0 && over.length === 0;
  return {
    ok,
    agents: bases.length,
    baseTokens: base,
    peakTokens: peak,
    contextTokens,
    zero,
    over,
    silent,
    detail: bases.length
      ? `база ${base} из ${contextTokens} токенов (агентов ${bases.length}, пик ${peak})${zero.length ? `; без промпта на первом ходу: ${zero.length}` : ''}${silent.length ? `; без ответа модели, не судились: ${silent.length}` : ''}`
      : 'в журнале нет ни одного хода',
  };
}

/**
 * Каждый ход задачи шёл маршрутом `routeId` (строки `turn.usage`) И модель на него ответила:
 * ход с нулевым расходом — отказ API (CLI пишет строку и на ошибку 400), такой ход не «на модели».
 */
export function routeCoverage(lines, routeId = LOCAL_ROUTE.id, { only = false } = {}) {
  // `only` (делегат, WP13): судятся только ходы на `routeId` — ходы ведущего на D чужими не считаются.
  const turns = lines.filter(
    (l) => l.kind === 'turn.usage' && (!only || l.data.routeId === routeId),
  );
  const foreign = turns.filter((l) => l.data.routeId !== routeId);
  const empty = turns.filter((l) => promptOf(l.data) + (l.data.output ?? 0) === 0);
  const away = foreign.length ? [...new Set(foreign.map((l) => l.data.routeId))].join(', ') : 'нет';
  const models = [...new Set(turns.map((l) => l.data.model))];
  return {
    ok: turns.length > 0 && foreign.length === 0 && empty.length === 0,
    turns: turns.length,
    empty: empty.length,
    foreign: foreign.map((l) => `${l.data.routeId}/${l.data.model}`),
    models,
    detail: turns.length
      ? `${turns.length} ходов, мимо ${routeId}: ${away}, без ответа модели: ${empty.length || 'нет'}`
      : 'в журнале нет ни одного хода',
  };
}

/**
 * `pid N start S http://127.0.0.1:PORT` — ссылка ресурса сервера модели. `start` — время создания
 * процесса (запись ядра): по нему личность сверяется до суда и до снятия, номер мог уйти другому.
 */
export function parseServerRef(ref) {
  const m = /pid (\d+) start (\S+) (https?:\/\/[^\s]+:(\d+))/.exec(String(ref ?? ''));
  return m ? { pid: Number(m[1]), start: m[2], origin: m[3], port: Number(m[4]) } : null;
}

/** `qwen3.8:27b@http://127.0.0.1:PORT` — ссылка загрузки: адрес её сервера. */
const loadOrigin = (ref) => /@(https?:\/\/\S+)$/.exec(String(ref ?? ''))?.[1] ?? null;

/**
 * Ресурсы своей модели в журнале задачи: каждый подтверждён (`resource.verified`), утечек нет,
 * выгрузка подтверждена раньше остановки СВОЕГО сервера (пара — по адресу; аренд за задачу бывает
 * несколько, и порядок одной не прячется за последним сервером). Серверы — с pid, стартом и портом.
 */
export function releaseFacts(lines) {
  const res = new Map();
  lines.forEach((l, at) => {
    if (l.kind === 'resource.created' && MODEL_KINDS.has(l.data.kind))
      res.set(l.data.rid, {
        rid: l.data.rid,
        kind: l.data.kind,
        ref: l.data.ref,
        status: 'live',
        createdAt: at,
      });
    const r = l.data?.rid ? res.get(l.data.rid) : undefined;
    if (!r) return;
    if (l.kind === 'resource.verified') Object.assign(r, { status: 'verified', at });
    if (l.kind === 'resource.leak') Object.assign(r, { status: 'leak', at, reason: l.data.reason });
  });
  const all = [...res.values()];
  const servers = all.filter((r) => r.kind === 'model-server');
  const loads = all.filter((r) => r.kind === 'model-load');
  // Сервер загрузки — последний заведённый до неё на том же адресе.
  const serverOf = (load) =>
    servers
      .filter(
        (s) =>
          s.createdAt < load.createdAt && parseServerRef(s.ref)?.origin === loadOrigin(load.ref),
      )
      .at(-1);
  const unloadFirst =
    loads.length > 0 &&
    loads.every((load) => {
      const own = serverOf(load);
      return own?.at !== undefined && load.at !== undefined && load.at < own.at;
    });
  const open = all.filter((r) => r.status !== 'verified');
  return {
    // Без сервера `unloadFirst` ложен сам: у загрузки нет своего сервера, а без загрузок — провал.
    ok: open.length === 0 && unloadFirst,
    servers: servers.map((r) => ({ ...parseServerRef(r.ref), rid: r.rid, status: r.status })),
    loads: loads.length,
    open: open.map((r) => `${r.kind} ${r.status}${r.reason ? `: ${r.reason}` : ''}`),
    unloadFirst,
    detail: servers.length
      ? `серверов ${servers.length}, загрузок ${loads.length}${open.length ? `; не подтверждено: ${open.map((r) => `${r.kind} ${r.status}`).join(', ')}` : ''}${unloadFirst ? '' : '; выгрузка не раньше остановки'}`
      : 'сервер модели в журнале не заводился',
  };
}

/** Журнал запросов подставного маршрутизатора → события: модельный запрос начат/закрыт, опрос. */
export function eventsFromRequestLog(text) {
  const out = [];
  for (const line of String(text ?? '').split('\n')) {
    let row;
    try {
      row = line.trim() ? JSON.parse(line) : null;
    } catch {
      row = null;
    }
    if (!row) continue;
    const path = String(row.p ?? '');
    if (path.startsWith('/v1/')) out.push({ e: row.phase === 'in' ? 'start' : 'end', t: row.t });
    else if (row.phase === 'in' && row.m === 'GET' && /^\/slots(\?|$)/.test(path))
      out.push({ e: 'slots', t: row.t });
  }
  return out;
}

/**
 * Журнал экземпляра llama-server (`log-file`) → те же события по порядку строк: слот взял задачу,
 * отпустил, запрос `GET /slots`. Строк запросов нет вовсе — сервер их не пишет: не измерено.
 */
export function eventsFromLlamaLog(text) {
  const out = [];
  let requests = 0;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (/request:\s+[A-Z]+\s+\//.test(line)) requests += 1;
    if (/processing task/.test(line)) out.push({ e: 'start' });
    else if (/stop processing/.test(line)) out.push({ e: 'end' });
    else if (/request:\s+GET\s+\/slots(\?|\s|$)/.test(line)) out.push({ e: 'slots' });
  }
  return { events: out, logsRequests: requests > 0 };
}

/**
 * Журналы всех загрузок модели по порядку → события `/slots` подряд: падение и перезагрузка не
 * стирают запросы прежней загрузки. Журнала нет вовсе или строк запросов нет ни в одном — не измерено.
 */
export function slotsFromLoadLogs(texts) {
  if (!texts.length) return { measured: false, reason: 'журнала модели нет', events: [] };
  const read = texts.map((text) => eventsFromLlamaLog(text));
  const events = read.flatMap((r) => r.events);
  return read.some((r) => r.logsRequests)
    ? { events, loads: texts.length }
    : { measured: false, reason: 'журнал сервера не пишет запросы', events, loads: texts.length };
}

/**
 * Опросы `/slots` в простое: опрос идёт только пока модельный запрос в полёте (s11 #11). По
 * порядку событий: на краю каждого простоя прощается `grace` опросов с каждой стороны (опрос,
 * ушедший в миг открытия или закрытия запроса), остальные в простое — лишние.
 */
export function idleSlotPolls(events, grace = 1) {
  let inFlight = 0;
  let gap = 0;
  let afterEnd = 0;
  let idle = 0;
  let total = 0;
  let starts = 0;
  for (const ev of events) {
    if (ev.e === 'start') {
      if (inFlight === 0) idle += Math.max(0, gap - afterEnd - grace);
      gap = 0;
      inFlight += 1;
      starts += 1;
    } else if (ev.e === 'end') {
      inFlight = Math.max(0, inFlight - 1);
      if (inFlight === 0) {
        gap = 0;
        afterEnd = grace;
      }
    } else if (ev.e === 'slots') {
      total += 1;
      if (inFlight === 0) gap += 1;
    }
  }
  if (inFlight === 0) idle += Math.max(0, gap - afterEnd);
  return { measured: starts > 0, ok: starts > 0 && idle === 0, idle, total, requests: starts };
}

/** Свежесть ленты этапа: сколько мс прошло от последнего движения до чтения, пока запрос в полёте. */
export function feedStaleness(samples) {
  const busy = samples.filter((s) => s.inFlight > 0 && Number.isFinite(s.lastMoveAt));
  const ages = busy.map((s) => Math.max(0, s.at - s.lastMoveAt)).sort((a, b) => a - b);
  const phases = [...new Set(samples.map((s) => s.phase).filter(Boolean))];
  if (ages.length === 0)
    return {
      measured: false,
      samples: samples.length,
      phases,
      detail: 'лента ни разу не застала запрос в полёте',
    };
  const median = ages[Math.floor(ages.length / 2)];
  return {
    measured: true,
    samples: samples.length,
    busy: ages.length,
    phases,
    medianMs: median,
    maxMs: ages.at(-1),
    detail: `медиана ${median} мс, максимум ${ages.at(-1)} мс по ${ages.length} снимкам (до экрана не снято: стенд без веба)`,
  };
}

/**
 * Пункты плеча: `measured: false` — «не измерено». Необязательное чтение (опросы при журнале
 * сервера без запросов; опросы и лента у подставного, чей раннер отвечает мгновенно) — не провал;
 * протокол карты, путь задачи и порт, который слушало ядро, обязательны всегда.
 * Порядок: порты, путь, ловушка, освобождение, остаток, видеопамять, окно, опросы, лента.
 */
export function localRows(local, { delegated = false, pieces = null } = {}) {
  const rows = [];
  const fake = local.mode === 'fake';
  const servers = local.release?.servers ?? [];
  const front = local.front;
  const ports = [local.frontPort, front?.port, ...servers.map((s) => s.port)];
  // Делегату модель не потребовалась (суд оставил все куски на D): сервер не заводился, портам и
  // освобождению судить нечего — «не измерено»; что кусок не отдан, говорит блок `delegation`.
  // «Не отдан» — только когда блок `delegation` насчитал НОЛЬ отданных кусков (`pieces === 0`): кусок
  // отдан, а сервер не поднялся — это провал плеча, и пункты красные (F-92, F-112); число кусков
  // неизвестно (`null`) — тоже строго.
  const noPiece = delegated && pieces === 0;
  const unused = noPiece && servers.length === 0 && !(local.release?.loads > 0);
  const unusedRow = (what) => ({
    ok: true,
    measured: false,
    what,
    detail: 'не измерено: свой сервер модели не запускался — делегату кусок не отдан',
  });
  rows.push(
    unused
      ? unusedRow(`порты свободные, не ${PANEL_FRONT_PORT}`)
      : {
          ok:
            servers.length > 0 &&
            front?.listening === true &&
            front.port === local.frontPort &&
            ports.every((p) => Number.isInteger(p) && p !== PANEL_FRONT_PORT),
          what: `порты свободные, не ${PANEL_FRONT_PORT}`,
          detail: `адрес ядра ${front ? `${front.port}${front.listening ? '' : ' (не слушает)'}` : 'не прочитан'} (выбран ${local.frontPort}), сервер модели ${servers.map((s) => s.port).join(', ') || '—'}`,
        },
  );
  // Делегат (WP13): на своей модели идёт только кусок механики, ведущий остаётся на D — «вся задача» и
  // ловушка CLI стенда не судятся; судится, что каждый ход на `local:own` получил ответ модели.
  // Нулевое число ходов — не «каждый ответил»: при отданных кусках это красный пункт (F-93, F-113),
  // без отданных кусков судить нечего — «не измерено».
  if (delegated)
    rows.push({
      ok: local.coverage.empty === 0 && (local.coverage.turns > 0 || noPiece),
      ...(noPiece && !(local.coverage.turns > 0) ? { measured: false } : {}),
      what: 'каждый ход делегата на local:own получил ответ модели',
      detail: local.coverage.detail,
    });
  else {
    rows.push({
      ok: local.coverage.ok,
      what: 'вся задача на local:own',
      detail: local.coverage.detail,
    });
    rows.push({
      ok: local.trapRequests === 0,
      what: 'мимо local:own запросов нет',
      detail: `заглушка CLI стенда получила ${local.trapRequests}`,
    });
  }
  rows.push(
    unused
      ? unusedRow('ядро освободило модель: выгрузка → остановка подтверждены')
      : {
          ok: local.release.ok,
          what: 'ядро освободило модель: выгрузка → остановка подтверждены',
          detail: local.release.detail,
        },
  );
  rows.push({
    ok: local.left.ok,
    ...(local.left.measured === false ? { measured: false } : {}),
    what: 'llama-server после прогона не осталось',
    detail: local.left.detail,
  });
  const foreign = local.left.foreign ?? [];
  rows.push(
    foreign.length
      ? {
          ok: false,
          measured: false,
          what: `видеопамять вернулась (рост не больше ${VRAM_TOLERANCE_MIB} МиБ)`,
          detail: `не измерено: память держит чужой llama-server ${foreign.map((p) => `pid ${p.pid}`).join(', ')} (${local.vram.detail})`,
        }
      : {
          ok: local.vram.ok,
          what: `видеопамять вернулась (рост не больше ${VRAM_TOLERANCE_MIB} МиБ или меньше половины следа модели без llama-процессов)`,
          detail: local.vram.detail,
        },
  );
  rows.push({
    ok: local.ctx.ok,
    what: `базовый контекст влез в окно ${local.ctx.contextTokens}`,
    detail: local.ctx.detail,
  });
  rows.push(pollsRow(local.slots, fake));
  rows.push(
    local.feed?.measured
      ? { ok: true, what: 'лента этапа видела запрос в полёте', detail: local.feed.detail }
      : {
          ok: fake,
          measured: false,
          what: 'лента этапа видела запрос в полёте',
          detail: `не измерено: ${local.feed?.detail ?? 'лента не читалась'}`,
        },
  );
  return rows;
}

/**
 * Опросы `/slots` в простое. Журнал сервера без строк запросов — не измерено, не провал. Ни одного
 * опроса при модельных запросах — путь ленты не работал: настоящему плечу провал, подставному
 * (раннер отвечает за миллисекунды, опросу некогда уйти) — «не измерено».
 */
function pollsRow(polls, fake) {
  const what = 'опросов /slots в простое — 0';
  if (polls.measured === false)
    return {
      ok: true,
      measured: false,
      what,
      detail: `не измерено: ${polls.reason ?? 'журнал без модельных запросов'}`,
    };
  if (polls.total === 0)
    return {
      ok: fake,
      measured: false,
      what,
      detail: `не измерено: ни одного опроса за ${polls.requests} модельных запросов`,
    };
  return {
    ok: polls.ok,
    what,
    detail: `в простое ${polls.idle}, всего ${polls.total}, модельных запросов ${polls.requests}`,
  };
}

/**
 * Уборка плеча в `finally` прогона доказательства. Серверы из журнала читаются ДО снятия стенда:
 * `stand.stop()` удаляет дом ядра вместе с журналом, и прогон, упавший после входа задачи, иначе
 * не нашёл бы своего сервера — хранитель переживает ядро и держал бы видеопамять. Снимается
 * только своё (`reads.reap`), чужой llama-server лишь называется.
 */
export async function cleanupLocalLeg({
  reads,
  ownServers = [],
  readJournal = null,
  stopStand = null,
  log = () => {},
}) {
  let servers = ownServers;
  if (servers.length === 0 && readJournal) {
    try {
      servers = releaseFacts(readJournal()).servers.filter((s) => s.pid);
    } catch {
      // Журнала нет — своих серверов не доказать, снимать нечего.
    }
  }
  // Каждый шаг отдельно (как `allSettled`): сбой снятия стенда (EBUSY на каталоге) не пропускает
  // снятие своих llama-server — они держат видеопамять, а код выхода прогона остаётся по вердикту.
  const failures = [];
  const step = async (label, run, fallback) => {
    try {
      return await run();
    } catch (error) {
      const why = error?.code ?? error?.message ?? String(error);
      failures.push(`${label}: ${why}`);
      log(`уборка: ${label} — ${why}`);
      return fallback;
    }
  };
  if (stopStand) await step('снятие стенда', stopStand);
  const reaped = await step('снятие процессов плеча', () => reads.reap(servers), {
    killed: [],
    foreign: [],
  });
  for (const pid of reaped.killed) log(`  снят оставшийся процесс плеча pid ${pid}`);
  for (const p of reaped.foreign)
    log(`  чужой ${p.name} pid ${p.pid} не тронут — его держит не прогон`);
  return { servers, ...reaped, failures };
}

/** Плечо своей модели судит ОДНУ задачу S, вошедшую одной задачей; иначе — причина отказа. */
export function localOwnFits({ cls, road }) {
  if (cls !== 'S')
    return `--local-own судит только одну задачу класса S (задача S), а у этой класс ${cls}`;
  if (!SINGLE_TASK_ROADS.has(road))
    return `--local-own идёт только дорогами ${[...SINGLE_TASK_ROADS].join(', ')}, не ${road}`;
  return null;
}

/** Каталог плеча: прогоны своей модели не смешиваются с прочими, порча — тоже своя. */
export function localArmOf({ dry, sabotage }) {
  const base = dry ? 'local-dry' : 'local';
  return sabotage ? `${base}-sabotage` : base;
}

// ── ввод-вывод ────────────────────────────────────────────────────────────────────────────────

/** Аргументы экземпляра — тем же кодом, что у панели (`serverArgs` → `presetArgsOf`). */
export async function presetArgsFor(shape, slotsDir) {
  const { serverArgs, presetArgsOf, promptCacheMib } = await import(
    pathToFileURL(join(KIT_REPO, 'apps/server/src/domains/local-models/server.ts')).href
  );
  const flags = serverArgs(shape, 0, {
    cacheRamMib: promptCacheMib(freemem()),
    slotSavePath: slotsDir,
  });
  return presetArgsOf(flags);
}

/** Свободный порт адреса ядра: никогда не адрес панели и не диапазон 5170–5180 стендов. */
export async function frontPortNot(forbidden, pick = freePort) {
  for (let i = 0; i < 20; i += 1) {
    const port = await pick();
    if (port !== forbidden && (port < 5170 || port > 5180)) return port;
  }
  throw new Error('свободный порт для адреса ядра не нашёлся');
}

/**
 * Готовит плечо до стенда: модель, сервер, наложение, адрес ядра и чтения протокола.
 * Отказ (нет замка, модели, сборки, `nvidia-smi`, карта занята) — `{ refused: 'Не проверено: …' }`.
 *
 * `reads.left(servers)` берёт личности серверов модели из журнала (`parseServerRef`: pid + start)
 * и отвечает `{ own, foreign, known }`: `own` — живое дерево этих серверов, `foreign` — прочие
 * llama-server машины (их не снимают), `known` — карта для `killLeftovers`; не прочитано — `null`.
 * `impl` подменяет внешние чтения в тестах: платформа, карта, список llama-server, снимок, порт.
 */
export async function prepareLocalLeg({
  real,
  workDir,
  refFile,
  dryScript,
  tag = P11_MODEL.tag,
  quant = P11_MODEL.quant,
  context = P11_MODEL.context,
  kvCache = P11_MODEL.kvCache,
  modelsRoot,
  env = process.env,
  impl = {},
}) {
  const platform = impl.platform ?? process.platform;
  const vramOf = impl.nvidiaVram ?? nvidiaVram;
  const llamaList = impl.llamaProcesses ?? llamaProcesses;
  const readTable =
    impl.readTable ??
    (() => (platform === 'win32' ? readProcessTable() : readPosixProcessTable()) ?? null);
  // Поиск по метке дерева — тем же кодом, что у ядра при снятии сервера (`platform/env-marker.ts`).
  const sweepOf = async () =>
    impl.sweep ??
    (
      await import(pathToFileURL(join(KIT_REPO, 'apps/core/src/platform/env-marker.ts')).href)
    ).markerSweep();
  const dir = join(workDir, 'local-own');
  const slotsDir = join(dir, 'slots');
  const logFile = join(dir, 'llama-logs', 'model.log');
  mkdirSync(slotsDir, { recursive: true });
  mkdirSync(join(dir, 'llama-logs'), { recursive: true });
  let entry;
  let file;
  let server;
  let reads;
  let binary = null;
  let loadLogs = null;
  if (real) {
    if (env.ALLOW_LOCAL_MODEL !== '1')
      return {
        refused:
          'Не проверено: настоящая модель грузится в видеопамять — нужен ALLOW_LOCAL_MODEL=1',
      };
    const found = resolveRealModel({ ...(modelsRoot ? { root: modelsRoot } : {}), tag, quant });
    if (found.missing) return { refused: `Не проверено: ${found.missing}` };
    if (!vramOf()) return { refused: 'Не проверено: nvidia-smi недоступен — карту не прочесть' };
    const procs = llamaList();
    if (procs === null) return { refused: 'Не проверено: список процессов не прочитан' };
    if (procs.length)
      return {
        refused: `Не проверено: карта не свободна — уже идёт llama-server (${procs.map((p) => `pid ${p.pid}`).join(', ')})`,
      };
    ({ entry } = found);
    file = found.source;
    binary = found.binary;
    server = { command: found.binary };
    // Каждая загрузка модели — своя копия журнала: ребёнок маршрутизатора усекает `log-file`.
    loadLogs = keepLoadLogs(logFile);
    reads = {
      vram: () => vramOf()?.usedMiB ?? null,
      left: async (servers = []) => {
        const machine = llamaList();
        const table = machine ? readTable() : null;
        if (!machine || !table) return null;
        const known = ownKnown(servers, platform);
        const marked = known.size ? await markedPids(servers, await sweepOf()) : new Set();
        const ownPids = ownAlive(table, known, platform, marked);
        const names = new Map(machine.map((p) => [p.pid, p.name]));
        const own = ownPids.map((pid) => ({ pid, name: names.get(pid) ?? labelOf(pid, known) }));
        return { own, foreign: machine.filter((p) => !ownPids.includes(p.pid)), known, table };
      },
      slots: () => slotsFromLoadLogs(loadLogs.texts()),
    };
  } else {
    entry = readCatalog().models.find((item) => item.tag === tag);
    const q = entry?.quants.find((item) => item.id === quant);
    if (!entry || !q) return { refused: `Не проверено: ${tag} ${quant} нет в каталоге` };
    file = join(dir, 'model', q.file);
    // Заголовок как у настоящего файла P11: рекуррентная (ssm) модель с MTP — та же ветвь аргументов.
    writeGguf(file, { arch: 'qwen35', nextn: 1, ssm: true });
    const vramDir = join(dir, 'fake-vram');
    const requestLog = join(dir, 'router-requests.jsonl');
    const { script } = fakeRouterEntry({
      work: dir,
      vramDir,
      runnerBytes: FAKE_RUNNER_MIB * MIB,
      runnerScript: { module: dryScript, export: 'proofDryScript', args: [{ refFile }] },
      requestLog,
    });
    server = { command: process.execPath, leadArgs: [script] };
    reads = {
      vram: () => liveFakeRunners(vramDir, readTable()).reduce((acc, r) => acc + r.bytes, 0) / MIB,
      left: async (servers = []) => {
        const table = readTable();
        if (!table) return null;
        const known = ownKnown(servers, platform);
        const marked = known.size ? await markedPids(servers, await sweepOf()) : new Set();
        const own = new Map();
        for (const pid of ownAlive(table, known, platform, marked))
          own.set(pid, known.has(pid) ? labelOf(pid, known) : 'потомок хранителя (fake-router)');
        // Раннер доказан своим `<pid>.json` (writtenAt) — свой, даже если родитель уже ушёл.
        for (const r of liveFakeRunners(vramDir, table)) own.set(r.pid, 'fake-runner');
        return { own: [...own].map(([pid, name]) => ({ pid, name })), foreign: [], known, table };
      },
      slots: () => ({
        events: existsSync(requestLog)
          ? eventsFromRequestLog(readFileSync(requestLog, 'utf8'))
          : [],
      }),
      requestLog,
    };
  }
  /**
   * Снять оставшееся от плеча: ровно `own` из `left(servers)` (без перепланирования — ветка сирот
   * `killLeftovers` взяла бы и неотмеченных) — Windows по дескриптору со сверкой времени создания
   * из того же снимка, POSIX — `SIGKILL` по номеру. Чужой llama-server не трогается никогда.
   */
  reads.reap = async (servers = []) => {
    const left = await reads.left(servers);
    if (!left) return { killed: [], foreign: [], unread: true };
    const killed = killExactly(
      left.own.map((p) => p.pid),
      left.table,
      platform,
      impl,
    );
    return { killed, foreign: left.foreign };
  };
  const { readGgufFacts } = await import(
    pathToFileURL(join(KIT_REPO, 'apps/server/src/domains/local-models/gguf.ts')).href
  );
  const { mtpDraftSafe, panelRuntimeTag } = await import(
    pathToFileURL(join(KIT_REPO, 'apps/server/src/domains/local-models/runtime.ts')).href
  );
  const facts = readGgufFacts(file);
  const mtpSafe = Boolean(binary) && mtpDraftSafe(panelRuntimeTag(binary));
  const shape = p11Shape({ entry, file, quant, context, kvCache, facts, mtpSafe });
  const model = ownModelOf({
    shape,
    sizeBytes: statSync(file).size,
    presetArgs: await presetArgsFor(shape, slotsDir),
    logFile,
  });
  const frontPort = await frontPortNot(PANEL_FRONT_PORT, impl.freePort);
  return {
    mode: real ? 'real' : 'fake',
    tag,
    quant,
    context,
    kvCache,
    modelId: model.id,
    file,
    sizeBytes: model.sizeBytes,
    binary,
    frontPort,
    logFile,
    /** Копии журнала по загрузкам (`model.<n>.log`), дочитанные; плечо без журнала — пусто. */
    loadLogs: () => loadLogs?.stop() ?? [],
    overlay: localOwnOverlay({ server, model }),
    env: { AGENTDECK_LOCAL_FRONT_PORT: String(frontPort) },
    reads,
  };
}
