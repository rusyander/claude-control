import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { CORE_MCP_SERVER } from '@agentdeck/contracts/core/model-tools';
import type { StepDef } from '@agentdeck/contracts/core/scenario';
import { leadConfigOf } from '../../conductor/classify/index.ts';
import type { SplitEnv } from '../../conductor/estimate/index.ts';
import { raiseHumanPoint } from '../../conductor/human/raise.ts';
import { createAdapterRegistry, type AdapterRegistry } from '../../adapters/index.ts';
import { needsServicesOf, roadProbes } from '../../conductor/preflight/index.ts';
import type {
  BriefSection,
  ConductorHooks,
  HookVerdict,
  StepCtx,
  UnitCtx,
} from '../../conductor/run/run.types.ts';
import { resolveScenario } from '../../conductor/scenario/index.ts';
import { BIN_BUDGET } from '../../context/brief/index.ts';
import { learnedFor, readLearnedDurations } from '../../conductor/schedule/index.ts';
import {
  linesOf,
  precheckSplitPoint,
  runSoloWithoutSplitPoint,
  runSplitPoint,
} from '../../conductor/split/index.ts';
import type {
  ModelToolDeps,
  SplitPrecheck,
} from '../../conductor/model-tools/model-tools.types.ts';
import type { LiveTask } from '../../journal/resume.ts';
import type { UnitRecord } from '../../journal/reduce/reduce.types.ts';
import { clipBytes } from '../../lib/clip.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { unitBaseOf } from '../../conductor/units/index.ts';
import { pinnedBaseOf } from '../../conductor/copy/index.ts';
import {
  isIntegrationUnit,
  OWNERSHIP_FOLD_CASE,
  ownedNowIn,
  siblingBriefOf,
} from '../../conductor/gates/index.ts';
import { workTreeOf } from '../../platform/git/common-dir.ts';
import { pinBase, remotesOf } from '../../platform/git/fetch.ts';
import { readChangedFiles, readHistory, readTrackedFiles } from '../../platform/git/history.ts';
import {
  decideOwnership,
  delegatedScopeRefusal,
  ownershipBrief,
} from '../../policy/ownership/index.ts';
import { coreMcpServers } from '../../mcp/main.ts';
import { CAPTURE_SHIM } from '../../platform/capture-shim.ts';
import { currentOs, factReason, withPath, type Fact } from '../../platform/os-kind.ts';
import type { CheckEntry } from '@agentdeck/contracts/core/records';
import { DEFAULT_NODE_ARGV } from '../session-road.ts';
import { laddersOf } from '../economy-wiring/ladders.ts';
import { armOf, mayBeDelegated, type StepArm } from './delegation-arm.ts';
import { grantRequiredPort, launchLayerPort } from '../user-layer-wiring/launch-layer.ts';
import type { ConductorWiringDeps } from './conductor-wiring.types.ts';
import { delegatedMutateRung } from './delegation-mutate.ts';
import { areasLine, checksShown, fitHint, reposLine } from './plan-hint-fit.ts';
import { handOffOfDef } from '../../conductor/next/index.ts';
import { END_REASON } from '../../conductor/next/next.types.ts';
import { attributeHandOff, attributionReasons } from './hand-off-authors.ts';
import { handOffBaseOf, narrowChanged, noteHandOffBase } from './hand-off-base.ts';
import { createChildTasks, xlChildrenPort } from '../../conductor/split/index.ts';
import type { XlPort } from '../../conductor/run/run.types.ts';
import { processPin } from './session-start.ts';
import { xlIdleRelease } from './xl-idle.ts';
import { delegationOf, fusionOf } from '@agentdeck/contracts/core/lead-resolve';
import { cliLogins, droppedRowsOf, launchRouteSet } from './launch-routes.ts';
import { riskPathsOf } from '../../conductor/classify/risk-paths.ts';
import { STEP_RED_SIGNAL } from '../../conductor/run/red-reason.ts';
import { baseViewOf, copyKindInput, kindCheckFor } from '../../verifier/classes/kinds.ts';
import {
  escapesOf,
  parseDiff,
  tripwireReasonOf,
  unitDiffOf,
} from '../../verifier/tripwire/index.ts';

/**
 * Зона D этапа 4 — оценка и деление. Здесь и только здесь собирается среда деления — одна на
 * сборку дирижёра (`splitEnvFor` по тем же `deps`); дирижёр отдаёт её на своей ручке, а ручка
 * `/v1/estimate` и команды запуска берут её через порт среды команды. Карта владения — на старте
 * единицы и в брифе, деление — после шага плана (или разбора, где плана нет), суд владения —
 * после остальных шагов. Пробы дорог сессии (`cli`, `route`, `core-mcp`, `capture`) — над тем же, чем
 * пойдёт сессия: реестр переходников, реестр маршрутов загрузки, запись моста ядра дороги сессии,
 * прокладка захвата. Без реестра маршрутов дорога `route` — «not wired», и оценка честно отказывает.
 */

const ok: HookVerdict = { ok: true };
/**
 * Слоты единиц без распределителя мест (тесты проводки без него). С ним — действующая
 * параллельность задачи (этап 11, P141): min(профиль, `queue.sessionSlots`); маршрут `local:own`
 * держит своё одно место сам, деление его не знает.
 */
const UNIT_SLOTS = 2;
/** Регистр путей владения — один у суда владения и у соседей единицы (`gates/siblings.ts`). */
const FOLD_CASE = OWNERSHIP_FOLD_CASE;
const OWNERSHIP_SIGNAL = 'ownership';
/** Код красного шага растяжки (P226); причина — `tripwire: …`, её узнаёт обучение (`TRIPWIRE_REASON`). */
export const TRIPWIRE_CODE = END_REASON.tripwire;
/** Код красного шага, когда растяжке нечего судить: основа или дифф не прочитаны (не катастрофа). */
export const TRIPWIRE_UNREAD_CODE = 'tripwire-unread';
/** Сколько путей непрочитанных файлов называет причина красного шага. */
const SKIPPED_PATHS_IN_REASON = 5;
/** Сигнал шага на потолке: файлы, судимые только по пути (тело не прочитано), названы в журнале (F-11). */
export const TRIPWIRE_SKIPPED_SIGNAL = 'tripwire-skipped';
/** Код красного шага класса вида работы (P227): перевод, документы, настройка. */
export const KIND_CHECK_CODE = 'kind-check';
/** Шаги, которые правят копию: их правку судят растяжка и класс вида. */
const EDIT_STEPS: ReadonlySet<string> = new Set(['work', 'fix']);
const KIND_FINDINGS_IN_REASON = 8;
/** Рука шага для растяжки и класса вида: понижен судом `tier`, отдан делегату. */
type TripwireArm = StepArm;
const HISTORY_HINT_COMMITS = 200;
const HINT_AREAS = 12;

let defaultAdapters: AdapterRegistry | undefined;

/**
 * Одна среда на одни `deps`: крючки деления и ручка дирижёра (`ConductorHandle.split`), через
 * которую её получают API и команды, держат один и тот же объект — подмена проб или подъёма
 * вопроса у одного видна другому, вторая среда не собирается.
 */
const envs = new WeakMap<ConductorWiringDeps, SplitEnv>();

export function splitEnvFor(deps: ConductorWiringDeps): SplitEnv {
  let env = envs.get(deps);
  if (!env) {
    env = buildSplitEnv(deps);
    envs.set(deps, env);
  }
  return env;
}

/**
 * Порт детей XL исполнителям (Q-2 s11): родитель ждёт детей и запускает следующую волну той же
 * средой деления (`splitEnvFor`), что и первую на запуске.
 */
export function xlPortFor(deps: ConductorWiringDeps): XlPort {
  const env = splitEnvFor(deps);
  const port = xlChildrenPort({
    registry: deps.registry,
    childTasks: (parent, splitId, units, only) =>
      env.childTasks
        ? env.childTasks(parent, splitId, units, only)
        : createChildTasks(deps.registry, env, parent, splitId, units, only),
    note: deps.note,
  });
  return { ...port, idle: xlIdleRelease(deps.road, deps.note) };
}

function buildSplitEnv(deps: ConductorWiringDeps): SplitEnv {
  // Без реестра загрузки — переходники по умолчанию: их исполняемые файлы те же, подставной CLI
  // набора соответствия меняет только команду запуска.
  const adapters = deps.adapters ?? (defaultAdapters ??= createAdapterRegistry());
  // Мост ядра — та же запись, что дорога сессии кладёт в `mcpServers` шага (тот же node).
  const coreMcp = coreMcpServers(DEFAULT_NODE_ARGV)[CORE_MCP_SERVER];
  return {
    build: process.env.AGENTDECK_CORE_BUILD ?? 'dev',
    libraryDir: deps.layout.scenarios,
    // Набор новой задачи (этап 18): D со всеми ролями + входы других CLI только для второго ревью
    // (`launch-routes.ts`); делегирование и планировщики слияния (P229) — настройкой ведущего машины
    // и проекта задачи.
    allowedRoutes: (repoKey) => {
      const lead = { section: leadConfigOf(deps.layout).section, repoKey: repoKey ?? null };
      const input = {
        adapters,
        routes: deps.routes,
        delegation: delegationOf(lead).delegation,
        fusion: fusionOf(lead).fusion,
      };
      const set = launchRouteSet(input);
      if (set.refused) deps.note('launch-routes-refused', { ...set.refused });
      // Строка настройки, которую ядро не взяло в набор, названа в журнале, а не молчит (F-113).
      for (const row of droppedRowsOf(input)) deps.note('launch-routes-dropped', { ...row });
      return set;
    },
    workTreeOf: (path) => workTreeOf(path),
    pinBase: (repo, baseRef) => pinBase(repo, baseRef),
    remotesOf: async (repo) => {
      try {
        return { value: await remotesOf(repo, {}) };
      } catch (error) {
        return { unknown: error instanceof Error ? error.message : String(error) };
      }
    },
    // Один вход предпроверки зоны E (машина, репозитории, движок зоны F) + дороги сессии зоны D.
    preflight: async (input, repos, allowed) =>
      deps.verifier.profile.preflight(
        { ...input, repos },
        roadProbes({
          allowed,
          // Явный путь из настройки ядра (`cliPaths`, F9) — тот же, с которым запустится сессия.
          cliOf: (id) => (adapters.cliOf ? adapters.cliOf(id) : adapters.get(id)?.images[0]),
          // Тот PATH, с которым сессия запустит CLI, — не PATH процесса ядра.
          env: withPath(
            process.env,
            await deps.road.searchPath(deps.loop ? deps.loop.pathPrefix : undefined),
          ),
          ...(deps.routes ? { routes: deps.routes } : {}),
          ...(coreMcp ? { coreMcp } : {}),
          capture: {
            preload: CAPTURE_SHIM,
            // Ручки захвата `boot-api.ts` ставит на тот же API, что принял оценку и команду запуска.
            endpointRegistered: typeof deps.verifier.capture.register === 'function',
          },
        }),
      ),
    // Сервисы нужны, если профиль хоть одного репозитория их требует; профиль не прочитан —
    // неизвестно, и движок проверяется (`needsServicesOf`).
    needsServices: async (repos) => {
      const each = await Promise.all(
        repos.map(async (r) => needsServicesOf(await deps.verifier.profile.profileOf(r))),
      );
      if (each.includes(true)) return true;
      return each.includes('unknown') ? 'unknown' : false;
    },
    // Выученное — одно чтение ядра: оценка и бюджет токенов исполнителя видят одну таблицу.
    ...(deps.history ? { history: deps.history } : {}),
    capacity: (task) => ({ slots: unitSlots(deps, task), minutes: null }),
    // Ожидание места первого сеанса на оценке ведущего (W3-16): занятость мест машины.
    ...(deps.allocator ? { sessionOccupancy: deps.allocator.occupancy } : {}),
    // Договор плана ведущего (этап 11): проверка куска — id реестра профиля его репозитория; то же
    // чтение называет эти id в брифе плана (`planHint`).
    checksOf: async (repo) => {
      const checks = await registryChecksOf(deps, repo);
      return 'value' in checks ? checks.value.map((c) => c.id) : null;
    },
    foldCase: FOLD_CASE,
    raise: (task, raise) => raiseHumanPoint(task, raise),
    // Слой человека на экране запуска: опись CLI разрешённого набора с тем же пином, что у сеанса.
    userLayer: launchLayerPort({
      adapters: () => {
        const ids = new Set(cliLogins(adapters, deps.routes).map((r) => r.adapter));
        return [...ids].flatMap((id) => adapters.get(id) ?? []);
      },
      pin: (deps.loop ? deps.loop.pin : undefined) ?? (() => processPin()),
    }),
    grantRequired: grantRequiredPort(deps.layout),
    leadConfig: () => ({ section: leadConfigOf(deps.layout).section }),
    // Пол плана на оценке (P213): лестницы тех же переходников, что судят `tier` шага.
    ladders: () => laddersOf(adapters),
    ...(deps.taskEnv ? { taskEnv: deps.taskEnv } : {}),
    // Дочерние задачи XL (W3-18): тот же путь оценки над этой же средой (`splitEnvFor` — одна на `deps`).
    childTasks: (parent, splitId, units, only) =>
      createChildTasks(deps.registry, splitEnvFor(deps), parent, splitId, units, only),
    // Сценарий без точки деления (проход по стенду): соло сразу на оценке, над этой же средой.
    soloWithoutSplitPoint: (task, scenario) =>
      runSoloWithoutSplitPoint(task, scenario, splitEnvFor(deps)),
  };
}

/** Сколько единиц задачи идут разом — то же число, что держит распределитель мест. */
function unitSlots(deps: ConductorWiringDeps, task?: LiveTask): number {
  return deps.allocator ? deps.allocator.parallelism(task) : UNIT_SLOTS;
}

function section(text: string): BriefSection {
  return { id: 'ownership', text, from: 'policy/ownership' };
}

/** Последний суд владения единицы — файлы вне своих путей для следующего брифа. */
function outsideOf(lines: readonly JournalLine[], unitId: string): string[] {
  let outside: string[] = [];
  for (const l of lines) {
    if (l.kind !== 'decision' || l.unitId !== unitId) continue;
    const d = (l as JournalLine<'decision'>).data;
    const out = d.output as { outside?: unknown } | null;
    if (d.class === 'ownership' && Array.isArray(out?.outside))
      outside = out.outside.filter((f): f is string => typeof f === 'string');
  }
  return outside;
}

/**
 * Проверки реестра профиля репозитория — одно чтение для договора плана (`checksOf`, отказ
 * `unknown-check`) и для брифа плана: модель видит ровно те id, которые ядро примет.
 */
export async function registryChecksOf(
  deps: Pick<ConductorWiringDeps, 'verifier'>,
  repo: { repoKey: string; path: string },
): Promise<Fact<readonly CheckEntry[]>> {
  // Сборка без верификатора (проводка дирижёра в тестах) — реестр не прочитан, а не крах брифа.
  const reader = (deps.verifier as Partial<ConductorWiringDeps['verifier']> | undefined)?.profile;
  if (!reader) return { unknown: 'verifier not wired' };
  const profile = await reader.profileOf(repo);
  return 'value' in profile ? { value: profile.value.registry.checks } : profile;
}

const bytesOf = (s: string): number => Buffer.byteLength(s, 'utf8');

/** Место текста раздела владения в его корзине (без заголовка `## ownership`). */
const OWNERSHIP_ROOM = BIN_BUDGET.ownership - bytesOf('## ownership\n');

const checksHeader = (key: string) =>
  `Checks of ${key} — a piece's "check" is one of these ids, never a command:`;
/** Короткая шапка длинного ключа: пока влезает хоть один id, подробности (команды) уступают первыми. */
const checksHeaderShort = (key: string) => `${key} — check ids, never commands:`;
const checksTrailer = (n: number) => `(${n} more registry ids not shown: brief budget)`;
/** Один id и строка `- also: ` — наименьшее, что доля репозитория обязана вместить. */
const CHECK_ID_ROOM = 24;
/** Меньше этого от ключа не оставляют: обрезанный ключ с многоточием ещё читается. */
const KEY_MIN_BYTES = 6;

/**
 * Доля репозитория не меньше короткой шапки самого длинного ключа, хвоста и строки с одним id: иначе
 * бриф плана не показал бы ни одного id (F-53). Меньше места — репозиторий называется числом.
 */
function checksMinShare(longestKeyBytes: number): number {
  return (
    longestKeyBytes +
    bytesOf(checksHeaderShort('')) +
    1 +
    bytesOf('- also: ') +
    CHECK_ID_ROOM +
    1 +
    bytesOf(checksTrailer(999))
  );
}

/** Первая из строк, что влезает в `max`; ни одна — последняя, обрезанная (ключ не ограничен длиной). */
function firstFitting(max: number, ...candidates: string[]): string {
  return candidates.find((c) => bytesOf(c) <= max) ?? clipBytes(candidates.at(-1) ?? '', max);
}

/** Строки реестра под данной шапкой: команды, затем id одной строкой, остаток числом; `named` — сколько id названо. */
function checksLines(
  header: string,
  all: readonly CheckEntry[],
  max: number,
): { text: string; named: number } {
  const room = max - bytesOf(checksTrailer(all.length)) - 1;
  const lines = [header];
  let used = bytesOf(header);
  let shown = 0;
  for (const c of all) {
    const row = `- ${c.id} = ${c.argv.join(' ')}${c.cwd === '' ? '' : ` (in ${c.cwd})`}`;
    if (used + 1 + bytesOf(row) > room) break;
    lines.push(row);
    used += 1 + bytesOf(row);
    shown += 1;
  }
  const ids: string[] = [];
  let idsBytes = bytesOf('- also:');
  for (const c of all.slice(shown)) {
    // Id стоит пробел (первый) или `, ` (следующие) и своё имя: счёт равен записанному (FP-6).
    const add = (ids.length > 0 ? 2 : 1) + bytesOf(c.id);
    if (used + 1 + idsBytes + add > room) break;
    ids.push(c.id);
    idsBytes += add;
  }
  if (ids.length > 0) lines.push(`- also: ${ids.join(', ')}`);
  const hidden = all.length - shown - ids.length;
  if (hidden > 0) lines.push(checksTrailer(hidden));
  return { text: lines.join('\n'), named: shown + ids.length };
}

/**
 * Реестр проверок репозитория для брифа плана, не длиннее `max` байт (каждый возврат): сначала строки
 * с командой, что не влезло — одной строкой id, остаток назван числом (03:136: срез только
 * помеченный); при тесной доле уходит длинная шапка, потом команды, id и число остаются (F-53). Не
 * прочитан — названо, а не пустой список, который читался бы как «проверок нет» (F-54).
 */
async function checksHint(
  deps: ConductorWiringDeps,
  repo: { repoKey: string; path: string },
  max: number,
): Promise<string> {
  const key = repo.repoKey;
  const checks = await registryChecksOf(deps, repo);
  if (!('value' in checks))
    return firstFitting(
      max,
      `${key}: check registry unreadable (${factReason(checks)}) — a piece check cannot be resolved.`,
      `${key}: check registry unreadable — a piece check cannot be resolved.`,
      `${key}: check registry unreadable.`,
    );
  const all = checks.value;
  if (all.length === 0)
    return firstFitting(
      max,
      `${key}: no checks in the registry — a piece check cannot be resolved.`,
      `${key}: no checks in the registry.`,
    );
  for (const header of [checksHeader(key), checksHeaderShort(key)]) {
    const got = checksLines(header, all, max);
    if (got.named > 0) return got.text;
  }
  // Ключ длиннее доли: без id остаётся число, ключ обрезан, но хвост цел.
  const trailer = checksTrailer(all.length);
  const keyRoom = max - bytesOf(trailer) - 1;
  return keyRoom >= KEY_MIN_BYTES
    ? `${clipBytes(key, keyRoom)}\n${trailer}`
    : clipBytes(`${key}\n${trailer}`, max);
}

/**
 * Секция реестра проверок плана — своя часть `checks` (корзина `check-scope`), поделённая поровну
 * между репозиториями задачи; заголовок `## checks` и разделители учтены.
 */
async function checksSection(task: LiveTask, deps: ConductorWiringDeps): Promise<BriefSection> {
  const repos = task.state.created?.repos ?? [];
  const room = BIN_BUDGET['check-scope'] - bytesOf('## checks\n');
  // Доля репозитория не меньше шапки с хвостом: у остальных реестр назван числом, а не пропадает (FP-6).
  const tail = (n: number) => `(+${n} repos: check registries not shown: brief budget)`;
  const longestKey = Math.max(0, ...repos.map((r) => bytesOf(r.repoKey)));
  const shown = checksShown(
    repos.length,
    room,
    checksMinShare(longestKey),
    bytesOf(tail(repos.length)),
  );
  const avail = room - (shown < repos.length ? 2 + bytesOf(tail(repos.length - shown)) : 0);
  const share = Math.floor(avail / Math.max(1, shown)) - 2;
  const parts: string[] = [];
  for (const r of repos.slice(0, shown)) parts.push(await checksHint(deps, r, share));
  if (shown < repos.length) parts.push(tail(repos.length - shown));
  return { id: 'checks', text: parts.join('\n\n'), from: 'policy/checks' };
}

/** Подсказка плану (02:65): области, менявшиеся чаще, и сколько единица там обычно идёт. */
async function planHint(task: LiveTask, deps: ConductorWiringDeps): Promise<string> {
  const layout = deps.layout;
  const repos = task.state.created?.repos ?? [];
  const learned = await readLearnedDurations(layout.tasks, new Set([task.taskId]));
  // Подсказка делит корзину `ownership` с остальным брифом: перечень репозиториев — не больше её половины,
  // строки областей — в долях остатка, что не влезло — числом (FP-6).
  const units = `Units run ${unitSlots(deps, task)} at a time.`;
  const head = [reposLine(repos, Math.floor(OWNERSHIP_ROOM / 2)), units];
  const rows: { repoKey: string; pick: (room: number) => string | null }[] = [];
  for (const r of repos) {
    const hist = await readHistory(r.path, r.baseRef, { commits: HISTORY_HINT_COMMITS });
    if (!('value' in hist)) {
      const line = `${r.repoKey}: git history unreadable, no area hint.`;
      rows.push({ repoKey: r.repoKey, pick: (room) => (bytesOf(line) <= room ? line : null) });
      continue;
    }
    const counts = new Map<string, number>();
    for (const c of hist.value)
      for (const top of new Set(c.files.map((f) => f.split('/')[0] ?? f)))
        counts.set(top, (counts.get(top) ?? 0) + 1);
    const areas = [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, HINT_AREAS)
      .map(([area, n]) => {
        const ms = 'value' in learned ? learnedFor(learned.value, r.repoKey, [area]) : null;
        return `${area} (${n} commits${ms === null ? '' : `, ~${Math.round(ms / 60_000)} min per unit`})`;
      });
    rows.push({ repoKey: r.repoKey, pick: (room) => areasLine(r.repoKey, areas, room) });
  }
  return fitHint(head, rows, OWNERSHIP_ROOM);
}

async function scenarioSteps(
  task: LiveTask,
  env: SplitEnv,
): Promise<{ id: string; steps: readonly StepDef[] } | null> {
  const created = task.state.created;
  if (!created) return null;
  const ref = task.state.scenario?.ref ?? created.scenario;
  const got = await resolveScenario(ref, created.repos, { libraryDir: env.libraryDir });
  return got.ok ? { id: ref.id, steps: got.scenario.steps } : null;
}

async function knownFilesOf(task: LiveTask): Promise<Record<string, readonly string[]>> {
  const out: Record<string, readonly string[]> = {};
  for (const r of task.state.created?.repos ?? []) {
    const files = await readTrackedFiles(r.path, r.baseRef);
    if ('value' in files) out[r.repoKey] = files.value;
  }
  return out;
}

/**
 * Порт суда деления всухую для `step_done` (P219): та же среда деления, тот же сценарий задачи и
 * те же известные файлы, что у конца шага (`postStep` ниже). Среды нет (дирижёр не собран), шаг
 * не найден в сценарии или суд упал — `null`: конец шага судит прежним путём.
 */
export function splitPrecheckPort(
  envOf: () => SplitEnv | undefined,
  note?: (event: string, data: Record<string, unknown>) => void,
): NonNullable<ModelToolDeps['splitPrecheck']> {
  return async (task, b, call): Promise<SplitPrecheck | null> => {
    const env = envOf();
    if (!env || task.state.task !== 'estimating') return null;
    try {
      const scenario = await scenarioSteps(task, env);
      const defId = task.state.steps[b.stepId]?.stepDefId;
      const def = scenario?.steps.find((s) => s.id === defId);
      if (!scenario || !def) {
        // Сценарий не прочитался или шага нет в нём: сухая предпроверка пропущена, но не молча (F-230).
        note?.('split-precheck-skipped', {
          reason: scenario ? 'step not in the scenario' : 'scenario unresolved',
        });
        return null;
      }
      const step = { stepId: b.stepId, def };
      const known = await knownFilesOf(task);
      const decision = await precheckSplitPoint(task, step, call, scenario, env, known);
      if (!decision) return null;
      return decision.verdict === 'accepted'
        ? { verdict: 'accepted' }
        : { verdict: 'refused', reasons: decision.reasons };
    } catch (error) {
      // Предпроверка упала — конец шага судит прежним путём, но регресс не молчит (F-207).
      note?.('split-precheck-failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  };
}

/**
 * Единица, которой суд владения не касается: держит всё (`**`) или единица интеграции — у неё
 * путей нет, её работа и есть слияние правок предшественников. Иначе суд сверил бы её копию с
 * последним предшественником и назвал «чужими» файлы остальных.
 */
function ownershipFree(unit: Pick<UnitRecord, 'ownedPaths' | 'role'> | undefined): boolean {
  return !unit || unit.ownedPaths.includes('**') || isIntegrationUnit(unit);
}

/** Основа единицы без закреплённой копии: ветка последнего предшественника или база задачи. */
function unitBaseRef(task: LiveTask, unit: UnitRecord): string | { unknown: string } {
  const units = Object.entries(task.state.units).map(([unitId, u]) => ({ unitId, ...u }));
  const base = unitBaseOf(unit, units, task.state.created?.repos ?? []);
  if ('unknown' in base) return base;
  return base.kind === 'base' ? base.sha : base.branch;
}

/**
 * Суд владения после шага (02:74): правка вне своих путей — сигнал и решение, не отказ. Шаг,
 * отданный делегату (этап 18, L2), — отказ до ревью (`delegatedScopeRefusal`); его причина
 * пишется в решение `ownership`: красный круг шага своей записи не оставляет.
 */
async function judgeOwnership(
  task: LiveTask,
  s: StepCtx,
  armNow: () => TripwireArm = () => armOf(task, s),
): Promise<{
  facts: Record<string, unknown>;
  refusal?: HookVerdict;
  changed?: string[];
  scope?: string[];
}> {
  // Журнал читается, только когда правка вышла за пути: шаг без путей или без копии его не трогает.
  const facts = await ownershipFacts(task, s, () => armNow().delegated);
  return {
    facts: facts.facts,
    ...(facts.refusal ? { refusal: { ok: false, stop: 'step', ...facts.refusal } } : {}),
    ...(facts.changed ? { changed: facts.changed } : {}),
    ...(facts.scope ? { scope: facts.scope } : {}),
  };
}

/** Основа правки единицы: закреплённая копия, иначе ветка последнего предшественника или база. */
function unitFrom(task: LiveTask, unitId: string, unit: UnitRecord): string | { unknown: string } {
  return pinnedBaseOf(task, unitId) ?? unitBaseRef(task, unit);
}

/** Единица уже ловилась растяжкой: её переделку растяжка судит и на потолке, пока правка не чиста. */
export function trippedBefore(
  state: LiveTask['state'],
  lines: readonly JournalLine[],
  unitId: string,
  defId: string,
): boolean {
  const pieceStep = handOffOfDef(state, defId) !== null;
  return lines.some((l) => {
    if (
      l.kind !== 'signal' ||
      l.unitId !== unitId ||
      (l as JournalLine<'signal'>).data.signal !== STEP_RED_SIGNAL ||
      (l as JournalLine<'signal'>).data.subject !== TRIPWIRE_CODE
    )
      return false;
    const caught = l.stepId ? state.steps[l.stepId]?.stepDefId : undefined;
    // Дочерний шаг передачи судится по поимке на нём самом (повтор того же куска); поимка шага
    // родителя или другого куска его не помечает, он судится по своему куску (F-16, F-134).
    if (pieceStep) return caught === defId;
    // Поимка на куске передачи (правка делегата в его путях) судит только повторы того же куска:
    // шаг родителя и другой кусок ею не помечены (F-16) — иначе чужая катастрофа валит родителя.
    if (caught && handOffOfDef(state, caught)) return false;
    return true;
  });
}

/**
 * Растяжка (этап 18, WP7, P226; ref B5): правка шага пониженного, отданного делегату или единицы,
 * уже пойманной растяжкой, судится детекторами ядра (`verifier/tripwire`) над диффом от основы
 * единицы — ослабление тестов (`.skip`, удалённый тест, меньше утверждений), секрет, путь риска вне
 * своих путей. Катастрофа — красный шаг с кодом `tripwire` и причиной `tripwire: …`: ядро закрывает
 * попытку этой причиной (ключ понижения замерзает, `economy/learned`), следующая — на потолке. Шаг на
 * потолке без прошлой поимки не судится: правка вне путей у него — прежнее предупреждение владения.
 */
async function judgeTripwire(
  task: LiveTask,
  s: StepCtx,
  armNow: () => TripwireArm,
  /**
   * Файлы правки делегата на дочернем шаге передачи (суженный список суда владения, F-16): катастрофа
   * в файле вне него — правка родителя до передачи, делегату она не вменяется.
   */
  scope?: readonly string[],
): Promise<{ facts: Record<string, unknown>; refusal?: HookVerdict }> {
  const unit = task.state.units[s.unitId];
  if (!unit || !s.copyDir || isIntegrationUnit(unit) || !EDIT_STEPS.has(s.def.kind))
    return { facts: {} };
  const arm = armNow();
  const armed = arm.lowered || arm.delegated;
  if (!armed && !trippedBefore(task.state, linesOf(task), s.unitId, s.def.id)) return { facts: {} };
  // Неизвестность на пониженном или делегированном шаге — не «зелёный» (F-107, F-116): шаг, чью
  // правку не удалось прочитать, не принят неосуждённым. Единица, пойманная раньше и идущая на
  // потолке, при нечитаемом диффе остаётся с фактом `tripwireUnread`: отказ шёл бы по кругу до
  // предела раундов, а переделку судит следующий читаемый дифф (F-231). Отдельный код — обучение не замораживает
  // ключ понижения за промах чтения (`TRIPWIRE_REASON` узнаёт только `tripwire: …`).
  const unread = (why: string): { facts: Record<string, unknown>; refusal?: HookVerdict } => ({
    facts: { tripwireUnread: why },
    ...(armed
      ? {
          refusal: {
            ok: false,
            stop: 'step',
            code: TRIPWIRE_UNREAD_CODE,
            reason: `tripwire not run: ${why}`,
          } satisfies HookVerdict,
        }
      : {}),
  });
  const from = unitFrom(task, s.unitId, unit);
  if (typeof from !== 'string') return unread(from.unknown);
  const diff = await unitDiffOf(s.copyDir, from);
  if (!('value' in diff)) return unread(factReason(diff));
  let found: ReturnType<typeof escapesOf>;
  let skippedPaths: string[];
  try {
    found = escapesOf(diff.value, ownedNowIn(task.state.units, s.unitId), riskPathsOf);
    skippedPaths = parseDiff(diff.value)
      .filter((f) => f.skipped !== undefined)
      .map((f) => f.path);
  } catch (error) {
    // Суд упал на правке (F-96): без вердикта шаг не встаёт, а читается как нечитаемый дифф.
    return unread(`tripwire failed on the diff: ${(error as Error).message}`);
  }
  const mine = scope ? new Set(scope) : null;
  const inScope = (e: { file: string }): boolean => !mine || mine.has(e.file);
  const escapes = {
    ...found,
    catastrophic: found.catastrophic.filter(inScope),
    mid: found.mid.filter(inScope),
  };
  // Файлы, чьё тело в дифф не вошло (большой, нечитаемый): путь судился, содержимое — нет (F-81).
  const skipped = skippedPaths.filter((file) => inScope({ file }));
  const facts = {
    tripwire: escapes.catastrophic.length,
    tripwireMid: escapes.mid.length,
    ...(skipped.length > 0 ? { tripwireSkipped: skipped.length } : {}),
  };
  if (escapes.catastrophic.length === 0) {
    // Тело не прочитано — секрет и ослабление тестов в нём не видны: вооружённый шаг не принят
    // неосуждённым (F-01, F-121), число и пути названы в причине красного шага (F-11). Шаг на потолке
    // после прошлой поимки остаётся с фактом.
    if (skipped.length === 0) return { facts };
    const shown = skipped.slice(0, SKIPPED_PATHS_IN_REASON).join(', ');
    const more = skipped.length - SKIPPED_PATHS_IN_REASON;
    const rest = more > 0 ? `; +${more} more` : '';
    if (!armed) {
      // Шаг на потолке после прошлой поимки не краснеет, но число таких файлов видит человек, не
      // один факт шага, который никто не читает (F-11).
      task.append({
        kind: 'signal',
        actor: 'core',
        unitId: s.unitId,
        stepId: s.stepId,
        data: {
          signal: TRIPWIRE_SKIPPED_SIGNAL,
          severity: 'info',
          subject: s.unitId,
          detail: `${skipped.length} file(s) judged by path only: ${shown}${rest}`,
        },
      });
      return { facts };
    }
    const why = `${skipped.length} file(s) judged by path only, body not read: ${shown}${rest}`;
    return { ...unread(why), facts: { ...facts, tripwireUnread: why } };
  }
  return {
    facts,
    refusal: {
      ok: false,
      stop: 'step',
      code: TRIPWIRE_CODE,
      reason: tripwireReasonOf(escapes.catastrophic),
    },
  };
}

/**
 * Класс вида работы (этап 18, WP6, P227): кусок механики (или шаг пониженный, отданный делегату),
 * чьи пути целиком одного вида — перевод, документы, настройка, — принимает проверка класса над
 * тронутыми файлами копии (план такому куску интерфейса не требует, `plan-contract.ts`). Находка —
 * красный шаг с кодом `kind-check`; судить нечего — факт, не красный и не зелёный.
 */
async function judgeKind(
  task: LiveTask,
  s: StepCtx,
  armNow: () => TripwireArm,
  known: readonly string[] | undefined,
): Promise<{ facts: Record<string, unknown>; refusal?: HookVerdict }> {
  const unit = task.state.units[s.unitId];
  if (!unit || !s.copyDir || isIntegrationUnit(unit) || !EDIT_STEPS.has(s.def.kind))
    return { facts: {} };
  if (unit.role !== 'mechanical') {
    const arm = armNow();
    if (!arm.lowered && !arm.delegated) return { facts: {} };
  }
  const cls = kindCheckFor(ownedNowIn(task.state.units, s.unitId));
  if (!cls) return { facts: {} };
  let changed = known;
  const from = unitFrom(task, s.unitId, unit);
  if (!changed) {
    if (typeof from !== 'string') return { facts: { kindCheck: from.unknown } };
    const read = await readChangedFiles(s.copyDir, from);
    if (!('value' in read)) return { facts: { kindCheck: factReason(read) } };
    changed = read.value;
  }
  // Основа правки: класс судит то, что шаг внёс, а не давнюю находку (F-70, F-71). Не прочиталась —
  // файл судится целиком, как раньше. Шаг передачи судится от снимка передачи: файлы, что родитель
  // правил до неё, — основа куска, а не его правка (F-232).
  const handOff = handOffOfDef(task.state, s.def.id);
  const snapshot = handOff ? handOffBaseOf(task, handOff.handOffId) : undefined;
  const base =
    typeof from === 'string' ? await baseViewOf(s.copyDir, from, changed, snapshot) : undefined;
  const outcome = cls.run(copyKindInput(s.copyDir, changed, riskPathsOf, base));
  const facts = {
    kindCheck: `${cls.id}:${outcome.verdict}`,
    kindFindings: outcome.findings.length,
  };
  if (outcome.verdict !== 'fail') return { facts };
  const shown = outcome.findings
    .slice(0, KIND_FINDINGS_IN_REASON)
    .map((f) => `${f.rule} ${f.file}: ${f.detail}`);
  const more = outcome.findings.length - shown.length;
  return {
    facts,
    refusal: {
      ok: false,
      stop: 'step',
      code: KIND_CHECK_CODE,
      reason: `${cls.id} class check: ${shown.join('; ')}${more > 0 ? `; +${more} more` : ''}`,
    },
  };
}

/**
 * Старт дочернего шага передачи, отданного делегату (P228): снимается основа — правки родителя к
 * этому моменту (`hand-off-base.ts`), по ней суд владения отличает правку делегата от родительской.
 * Не снялась (база единицы неизвестна, дифф не читается) — суд пойдёт по путям единицы.
 */
async function noteHandOffStart(task: LiveTask, s: StepCtx): Promise<void> {
  const unit = task.state.units[s.unitId];
  const handOff = handOffOfDef(task.state, s.def.id);
  if (!handOff || !unit || !s.copyDir || isIntegrationUnit(unit)) return;
  if (!armOf(task, s).delegated || handOffBaseOf(task, handOff.handOffId)) return;
  const from = unitFrom(task, s.unitId, unit);
  if (typeof from !== 'string') return;
  const changed = await readChangedFiles(s.copyDir, from);
  if ('value' in changed) noteHandOffBase(task, handOff.handOffId, s.copyDir, changed.value);
}

async function ownershipFacts(
  task: LiveTask,
  s: StepCtx,
  delegated: () => boolean,
): Promise<{
  facts: Record<string, unknown>;
  refusal?: NonNullable<ReturnType<typeof delegatedScopeRefusal>>;
  changed?: string[];
  scope?: string[];
}> {
  const unit = task.state.units[s.unitId];
  if (!unit || !s.copyDir) return { facts: {} };
  // Кусок, переданный из сессии и отданный делегату (P228): пути куска уже путей единицы — правка
  // делегата другого файла единицы тоже «вне»; правки родителя к старту дочернего шага не в счёт.
  const handOff = isIntegrationUnit(unit) ? null : handOffOfDef(task.state, s.def.id);
  const handedToDelegate = handOff !== null && delegated();
  const handOffBase = handOff ? handOffBaseOf(task, handOff.handOffId) : undefined;
  const narrowed =
    handedToDelegate && handOffBase ? { paths: handOff!.fold.paths, base: handOffBase } : null;
  if (ownershipFree(unit) && !narrowed) {
    // Повтор куска на D у единицы с `**`: владение не судится, но растяжка и класс вида видят только
    // файлы куска, а не весь дифф единицы с правкой родителя до передачи (F-55).
    if (!handOff || !handOffBase) return { facts: {} };
    const base = unitFrom(task, s.unitId, unit);
    if (typeof base !== 'string') return { facts: {} };
    const read = await readChangedFiles(s.copyDir, base);
    if (!('value' in read)) return { facts: {} };
    const piece = narrowChanged(handOffBase, s.copyDir, read.value, handOff.fold.paths);
    return { facts: {}, changed: piece, scope: piece };
  }
  // Дифф — от того, от чего копия выросла (sha первой попытки): слияние голов параллельных
  // предшественников (`copy/predecessors-base.ts`) — не ветка последнего, иначе правки остальных
  // читались бы «чужими»; сдвинутая после ветка предшественника — тоже не основа.
  const from = unitFrom(task, s.unitId, unit);
  if (typeof from !== 'string') return { facts: { ownership: from.unknown } };
  const changed = await readChangedFiles(s.copyDir, from);
  if (!('value' in changed))
    return { facts: { ownership: 'unknown' in changed ? changed.unknown : 'absent' } };
  const judged = narrowed
    ? narrowChanged(narrowed.base, s.copyDir, changed.value, narrowed.paths)
    : changed.value;
  let verdict = decideOwnership(
    narrowed ? narrowed.paths : ownedNowIn(task.state.units, s.unitId),
    judged,
    FOLD_CASE,
  );
  // Авторство (P228, FIX3): файл вне путей передачи, который по журналу вызовов правила только
  // сессия родителя, — не правка делегата; он не судится, и черновик его не откатывает.
  const authored =
    narrowed && verdict.outside.length > 0
      ? attributeHandOff(
          linesOf(task),
          task.state,
          handOff!.fold.parentStepId,
          s.stepId,
          verdict.outside,
          s.copyDir,
          currentOs(),
        )
      : null;
  const kept = new Set(authored?.attribution.kept ?? []);
  const judgedNow = kept.size > 0 ? judged.filter((p) => !kept.has(p)) : judged;
  if (kept.size > 0) verdict = decideOwnership(narrowed!.paths, judgedNow, FOLD_CASE);
  // Основа снята со старта; без неё (ядро перезапускалось) суд — по путям всей единицы, и это названо.
  const noBase = handedToDelegate && !handOffBase;
  const reasons = [
    ...verdict.reasons,
    ...(authored ? attributionReasons(authored.attribution, authored.authors) : []),
    ...(noBase ? ['hand-off start snapshot is gone: judged against the unit paths'] : []),
  ];
  const refusal = delegatedScopeRefusal(verdict.verdict === 'outside' && delegated(), verdict);
  const line = task.append({
    kind: 'decision',
    actor: 'core',
    unitId: s.unitId,
    stepId: s.stepId,
    data: {
      decisionId: newId(),
      class: 'ownership',
      inputs: [],
      facts: [{ readClass: 'git.diff-unit', kind: 'value' }],
      numbers: { changed: judgedNow.length, outside: verdict.outside.length },
      reasons: refusal ? [...reasons, refusal.reason] : reasons,
      output: {
        verdict: verdict.verdict,
        outside: verdict.outside,
        ...(kept.size > 0 ? { parentKept: [...kept] } : {}),
        ...(refusal ? { refused: refusal.code } : {}),
      },
    },
  });
  if (verdict.verdict === 'outside') {
    task.append({
      kind: 'signal',
      actor: 'core',
      unitId: s.unitId,
      stepId: s.stepId,
      cause: line.seq,
      data: {
        signal: OWNERSHIP_SIGNAL,
        severity: 'warn',
        subject: s.unitId,
        detail: verdict.outside.join('\n'),
      },
    });
  }
  // Дочерний шаг передачи: растяжка и класс вида судят то же, что владение (F-16, F-38) — суженный
  // список без правок родителя до передачи; обычный шаг — весь дифф единицы.
  // Повтор куска на D (основа осталась от первой попытки): владение не сужается, но растяжка и класс
  // вида по-прежнему не вменяют ему правку родителя до передачи.
  const seen = narrowed
    ? judgedNow
    : handOff && handOffBase
      ? narrowChanged(handOffBase, s.copyDir, changed.value, handOff.fold.paths)
      : null;
  return {
    // Без снимка старта растяжка судит полный дифф единицы: причина названа и в факте шага (F-233).
    facts: {
      ownership: verdict.verdict,
      outside: verdict.outside.length,
      ...(noBase ? { handOffSnapshot: 'gone' } : {}),
    },
    ...(refusal ? { refusal } : {}),
    changed: seen ?? changed.value,
    ...(seen ? { scope: seen } : {}),
  };
}

export function splitHooks(deps: ConductorWiringDeps): ConductorHooks {
  return splitHooksWith(deps, splitEnvFor(deps));
}

/** Те же крючки над данной средой (тест подменяет пробы дорог и подъём вопроса). */
export function splitHooksWith(deps: ConductorWiringDeps, env: SplitEnv): ConductorHooks {
  const live = (taskId: string): LiveTask | undefined => deps.registry.live(taskId);
  return {
    async onUnitStart(u: UnitCtx) {
      const task = live(u.taskId);
      const unit = task?.state.units[u.unitId];
      if (!unit || ownershipFree(unit)) return { verdict: ok, sections: [] };
      const siblings = siblingBriefOf(task.state.units, u.unitId);
      return {
        verdict: ok,
        sections: [
          section(
            ownershipBrief(ownedNowIn(task.state.units, u.unitId), [], siblings, OWNERSHIP_ROOM),
          ),
        ],
      };
    },
    async preStep(s: StepCtx) {
      const task = live(s.taskId);
      if (!task) return { verdict: ok, sections: [] };
      await noteHandOffStart(task, s);
      if ((s.def.kind === 'plan' || s.def.kind === 'split') && task.state.task === 'estimating')
        return {
          verdict: ok,
          sections: [section(await planHint(task, deps)), await checksSection(task, deps)],
        };
      const unit = task.state.units[s.unitId];
      if (!unit || ownershipFree(unit)) return { verdict: ok, sections: [] };
      const outside = outsideOf(linesOf(task), s.unitId);
      // Каждый шаг единицы (работа, ревью, правка) видит соседей деления: их работа — не её.
      const siblings = siblingBriefOf(task.state.units, s.unitId);
      return {
        verdict: ok,
        sections: [
          section(
            ownershipBrief(
              ownedNowIn(task.state.units, s.unitId),
              outside,
              siblings,
              OWNERSHIP_ROOM,
            ),
          ),
        ],
      };
    },
    async postStep(s: StepCtx, claim) {
      const task = live(s.taskId);
      if (!task) return { verdict: ok, facts: {} };
      if (task.state.task === 'estimating') {
        const scenario = await scenarioSteps(task, env);
        if (!scenario) return { verdict: ok, facts: { split: 'scenario unresolved' } };
        const done = await runSplitPoint(
          task,
          { stepId: s.stepId, def: s.def },
          claim,
          scenario,
          env,
          await knownFilesOf(task),
        );
        if (!done) return { verdict: ok, facts: {} };
        if (done.outcome.decision.verdict === 'refused') {
          const verdict: HookVerdict = {
            ok: false,
            stop: 'step',
            code: 'split-refused',
            reason: done.outcome.decision.reasons.join('; '),
          };
          return { verdict, facts: { splitId: done.outcome.splitId } };
        }
        return {
          verdict: ok,
          facts: { splitId: done.outcome.splitId, then: done.after?.kind ?? null },
        };
      }
      // Журнал читается только тогда, когда суду нужна рука шага (шаг правки единицы с копией);
      // одна рука на конец шага — для владения, растяжки, класса и мутантов (F-210, F-212).
      let armSeen: TripwireArm | undefined;
      const arm = (): TripwireArm => (armSeen ??= armOf(task, s));
      const owned = await judgeOwnership(task, s, arm);
      if (owned.refusal) {
        // Отказ владения делегата, несущий катастрофу (секрет, ослабленный тест), называет её и
        // ставит единице метку «поймана растяжкой» — переделку растяжка судит (F-117).
        const caught = await judgeTripwire(task, s, arm, owned.scope);
        const named =
          caught.refusal && 'code' in caught.refusal && caught.refusal.code === TRIPWIRE_CODE;
        return {
          verdict: named ? caught.refusal! : owned.refusal,
          facts: { ...owned.facts, ...caught.facts },
        };
      }
      // Растяжка — раньше класса вида и мутантов: катастрофу не лечат ни паритет ключей, ни L4.
      const trip = await judgeTripwire(task, s, arm, owned.scope);
      let facts = { ...owned.facts, ...trip.facts };
      if (trip.refusal) return { verdict: trip.refusal, facts };
      const kind = await judgeKind(task, s, arm, owned.changed);
      facts = { ...facts, ...kind.facts };
      if (kind.refusal) return { verdict: kind.refusal, facts };
      if (!mayBeDelegated(task) || !arm().delegated) return { verdict: ok, facts };
      // L4 — после L2: правка вне путей отказана раньше, мутанты на чужом объёме не гоняются.
      const mutated = await delegatedMutateRung(task, s);
      return { verdict: mutated.refusal ?? ok, facts: { ...facts, ...mutated.facts } };
    },
  };
}
