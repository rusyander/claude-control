import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { ADDED_REQUIREMENT_REF } from '@agentdeck/contracts/core/model-tools';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import {
  isIntegrationUnit,
  namesOwnWork,
  namesSiblingWorkOnly,
  reachableByAfter,
  siblingScopeOf,
} from '../gates/index.ts';
import { movesOf, type Moves } from './moves.ts';
import { releasesOf, type Releases } from './releases.ts';

/**
 * Требования единицы деления (настоящие прогоны этапа 13, go-s-01 / be-m-01 / ts-s-01): судья
 * требований и готовность публикации смотрели на ВСЕ требования задачи. Единица README (R7)
 * получала отказ публикации «R1…R6 — нет доказанного изменения», пока соседняя единица ещё
 * работала, а суд её шагов перечитывал доказательства соседей против своего диффа и писал их
 * требования обратно в `open` — соседи отказывали друг другу по кругу, правки сдвигали головы,
 * интеграция исчерпывала круги.
 *
 * Требование вне зоны единицы — только то, что план отдал ДРУГОМУ куску (`units[].acRefs`
 * шага плана, предложившего её деление, — не плана внутри единицы; `added:<n>` — по `requirement.reviewed` того шага)
 * или что извлёк шаг соседней рабочей единицы того же деления, или что извлёк шаг самой единицы,
 * но текст называет пути только соседних рабочих единиц (`gates/siblings.ts`; be-m-01: ревью U1
 * извлекло миграцию U3 и контракт U2 своими требованиями). Такое отданное соседом требование
 * держит единица, чей путь его текст называет (D5, ts-l-02: R9 по `messages.ts` cli, извлечённое
 * планом core-lib, не держал никто, кроме интеграции). Требование, отданное нескольким
 * кускам, остаётся у куска, только если ни один другой кусок с ним не идёт после него (`after`
 * единиц деления, транзитивно; кусок ↔ единица по имени): у более раннего оно — чужое. Настоящий
 * прогон ts-s-01: R6 «тесты новых валют, включая форматирование» было и у таблицы валют U1, и у
 * форматирования U2 после неё — ревью U1 требовало тестов, невыполнимых без money.ts из U2, круги
 * кончились. Куски без порядка между собой держат общее все (осторожно, как прежде); единица
 * интеграции видит только ничьё (`integrationScope`). Всё прочее (требование ни в одном
 * куске, добавленное позже, извлечённое единицей интеграции или шагом задачи до деления) остаётся
 * обязательным для каждой единицы — осторожно: лишний отказ лучше молча потерянного требования.
 *
 * `null` — единица не из деления или её куска нет ни в одном плане: её требования — все
 * требования задачи (как было до деления и как у задачи без него).
 *
 * Цепочка держателей (P216, настоящий прогон этапа 13 ts-l-03, 24.11): R2/R4 отданы куску
 * core-archive и куску docs-gate, идущему после неё, — у core-archive они чужие. Ревью docs-gate
 * подтвердило им n/a «владеет core-archive, дерево требования НЕ выполняет», и n/a закрыл
 * требования для всех: `archiveAccount` остался без проверки остатка, задача кончилась `done`.
 * Подтверждённое ревью `n/a` единицы деления — ОТПУСК: единица говорит «это не моя работа» и
 * передаёт требование дальше, а закрыть его для задачи может лишь держатель, у которого дальше
 * передавать некому. Отпущенное требование единица больше не держит; оставшимся держателям
 * (кусок, у которого оно было «чужим», пока идущий после него не отпустил его) оно возвращается;
 * если не осталось рабочих — его судит интеграция (`integrationOnly`); если и она отпустила или не
 * держит — отпуск закрывает его n/a, как раньше.
 *
 * Переход (G1, ts-l-03 от 25.11, `moves.ts`): вердикт держателя опирался на код, который позже
 * изменила другая единица, — требование судит изменившая единица (держатель раньше неё) или никто
 * (параллельная правка: судит интеграция); у остальных оно чужое. Кусок роли `integrate`/`review`
 * в рабочей единице (G2a, ts-l-04 от 25.11) общего с ранним исполнителем не забирает: запрос
 * главнее плана, исполнитель держит строки, которые исполняет.
 */

const PLAN_KINDS: ReadonlySet<string> = new Set(['plan', 'split']);

type Piece = { name: string; acRefs?: readonly string[]; role?: string };

/** Роли кусков, исполняющих работу: общее с ними — их, когда они идут позже. */
const WORKING_ROLES: ReadonlySet<string> = new Set(['implement', 'mechanical']);

/**
 * Кусок забирает общие требования у ранее идущего, только если исполняет работу: роль `implement`
 * или `mechanical` (роль не названа — как `implement`), либо это единица интеграции. Кусок роли
 * `integrate`/`review` в рабочей единице (G2a, ts-l-04) держит всё, но ничего не отнимает.
 */
function takesOver(state: TaskFoldState, splitUnits: readonly string[], p: Piece): boolean {
  if (p.role === undefined || WORKING_ROLES.has(p.role)) return true;
  return splitUnits.some(
    (id) => state.units[id]?.name === p.name && isIntegrationUnit(state.units[id]),
  );
}

/** id требований, добавленных сверкой шага (`requirement.reviewed.added`, порядок `added:<n>`). */
function addedBy(lines: readonly JournalLine[], stepId: string): readonly string[] {
  let added: readonly string[] = [];
  for (const l of lines) {
    if (l.kind !== 'requirement.reviewed') continue;
    const d = l.data as JournalLine<'requirement.reviewed'>['data'];
    if (d.stepId === stepId) added = d.added;
  }
  return added;
}

/** Шаг плана, предложивший деление (`split.proposed.stepId`); null — деление не из плана. */
function proposerOf(lines: readonly JournalLine[], splitId: string): string | null {
  let stepId: string | null = null;
  for (const l of lines) {
    if (l.kind !== 'split.proposed') continue;
    const d = l.data as JournalLine<'split.proposed'>['data'];
    if (d.splitId === splitId) stepId = d.stepId ?? null;
  }
  return stepId;
}

/**
 * План деления единицы: заявление шага, предложившего её деление, иначе последний шаг плана с её
 * куском (повтор плана заменяет прежний). Планы шагов внутри единиц этого деления не в счёт:
 * свой шаг плана единицы называет только её кусок (настоящий прогон be-m-01e: U1 и U2 по своим
 * планам потеряли «чужое», контракт U3 R5/R6 вернулся к ним, публикация отказывала «нет
 * доказанного изменения»), а U3 свой кусок в нём ещё и переименовал.
 */
function planOf(
  state: TaskFoldState,
  lines: readonly JournalLine[],
  splitId: string,
  name: string,
): { stepId: string; pieces: readonly Piece[] } | null {
  const inSplit = new Set(state.splits[splitId]?.units ?? []);
  const proposer = proposerOf(lines, splitId);
  let best: { seq: number; stepId: string; pieces: readonly Piece[] } | null = null;
  for (const [stepId, step] of Object.entries(state.steps)) {
    const claim = step.claim;
    if (!claim || !PLAN_KINDS.has(step.stepKind) || inSplit.has(step.unitId)) continue;
    const pieces = claim.call.units ?? [];
    if (!pieces.some((p) => p.name === name)) continue;
    if (stepId === proposer) return { stepId, pieces };
    if (best && claim.seq <= best.seq) continue;
    best = { seq: claim.seq, stepId, pieces };
  }
  return best ? { stepId: best.stepId, pieces: best.pieces } : null;
}

/** Зона рабочей единицы деления и то, что в ней её собственное (кусок плана, извлечённое её шагом). */
interface WorkScope {
  scope: ReadonlySet<string>;
  owned: ReadonlySet<string>;
}

export function unitRequirementScope(
  state: TaskFoldState,
  lines: readonly JournalLine[],
  unitId: string,
  releases: Releases = releasesOf(state, lines),
  moves: Moves = movesOf(state, lines),
): ReadonlySet<string> | null {
  const unit = state.units[unitId];
  if (!unit || unit.splitId === null) return null;
  if (isIntegrationUnit(unit))
    return integrationScope(state, lines, unitId, unit.splitId, releases, moves);
  return workScope(state, lines, unitId, releases, moves)?.scope ?? null;
}

/**
 * Кто держит каждое требование деления единицы (id требования → единицы-держатели) после всех
 * отпусков; `null` — единица не из деления или её зона не сужена (нет плана): её n/a закрывает
 * требование, как до P216. Рабочая единица без плана держит всё; интеграция — своё
 * (`integrationOnly`).
 */
export function holdersOf(
  state: TaskFoldState,
  lines: readonly JournalLine[],
  unitId: string,
): ReadonlyMap<string, string[]> | null {
  const unit = state.units[unitId];
  if (!unit || unit.splitId === null) return null;
  const releases = releasesOf(state, lines);
  const moves = movesOf(state, lines);
  if (unitRequirementScope(state, lines, unitId, releases, moves) === null) return null;
  const out = new Map<string, string[]>();
  const hold = (id: string, by: string) => out.set(id, [...(out.get(id) ?? []), by]);
  for (const id of state.splits[unit.splitId]?.units ?? []) {
    if (isIntegrationUnit(state.units[id])) {
      for (const r of integrationOnly(state, lines, id, releases, moves)) hold(r, id);
      continue;
    }
    const work = workScope(state, lines, id, releases, moves);
    for (const r of work ? work.scope : Object.keys(state.requirements)) hold(r, id);
  }
  return out;
}

/**
 * Отпуск единицы `unitId` по требованию `id` передаётся дальше, когда у требования есть другой
 * держатель: единица его уже не держит (отпуск вынул его из её зоны), и n/a не закрывает
 * требование. Нет держателей (или зона не сужена) — отпуск закрывает его n/a.
 */
export function passesOn(
  holders: ReadonlyMap<string, string[]> | null,
  unitId: string,
  id: string,
): boolean {
  const by = holders?.get(id) ?? [];
  return by.length > 0 && !by.includes(unitId);
}

/** Требование, переданное единице отпуском другой единицы деления: кто, почему, в какой строке. */
export interface PassedOn {
  by: string;
  reason: string;
  seq: number;
}

/**
 * Требования зоны единицы, которые ей передали: последний отпуск другой единицы того же деления
 * (имя единицы, причина без обёртки, строка решения). Бриф называет их единице, а проверка после
 * публикации читает по ним, с какой строки ей отвечать.
 */
export function passedOnTo(
  state: TaskFoldState,
  lines: readonly JournalLine[],
  unitId: string,
): Map<string, PassedOn> {
  const out = new Map<string, PassedOn>();
  const unit = state.units[unitId];
  if (!unit || unit.splitId === null) return out;
  const releases = releasesOf(state, lines);
  const scope = unitRequirementScope(state, lines, unitId, releases);
  if (!scope) return out;
  for (const id of state.splits[unit.splitId]?.units ?? []) {
    if (id === unitId) continue;
    for (const [req, r] of releases.get(id) ?? [])
      if (scope.has(req) && (out.get(req)?.seq ?? 0) < r.seq)
        out.set(req, { by: state.units[id]?.name ?? id, reason: r.reason, seq: r.seq });
  }
  return out;
}

/**
 * Зона единицы интеграции (настоящий прогон этапа 13 ts-l-03, тот же класс, что be-m-01b и
 * 001j ts-s-01): требования, которые не держит ни одна рабочая единица деления — ни в одном куске,
 * извлечённые самой интеграцией, шагом задачи до деления или отданные соседом никому. Судья
 * интеграции перечитывал запись CLI, процитированную её вердиктом, в СВОЕЙ копии, ключ записи там
 * не сходился, R8 уходило в `open`, и публикация CLI получала отказ на уже зелёной интеграции.
 * Правильность общего дерева — собственные проверки ворот интеграции, а не вердикты чужих
 * требований. Ни у одной рабочей единицы нет плана — `null` (судит всё, как прежде).
 */
function integrationScope(
  state: TaskFoldState,
  lines: readonly JournalLine[],
  unitId: string,
  splitId: string,
  releases: Releases,
  moves: Moves,
): ReadonlySet<string> | null {
  const owned = new Set<string>();
  let planned = false;
  for (const id of state.splits[splitId]?.units ?? []) {
    if (id === unitId || isIntegrationUnit(state.units[id])) continue;
    const work = workScope(state, lines, id, releases, moves);
    if (!work) continue;
    planned = true;
    for (const r of work.owned) owned.add(r);
  }
  if (!planned) return null;
  // Отпущенное самой интеграцией она больше не держит: его держит кусок, у которого оно было
  // чужим, а если держать некому — отпуск закрывает его.
  const released = releases.get(unitId);
  return new Set(
    Object.keys(state.requirements).filter((id) => !owned.has(id) && !released?.has(id)),
  );
}

function workScope(
  state: TaskFoldState,
  lines: readonly JournalLine[],
  unitId: string,
  releases: Releases,
  moves: Moves,
): WorkScope | null {
  const unit = state.units[unitId];
  if (!unit || unit.splitId === null) return null;
  const plan = planOf(state, lines, unit.splitId, unit.name);
  if (!plan) return null;
  const added = addedBy(lines, plan.stepId);
  const resolve = (refs: readonly string[] = []): string[] =>
    refs.map((ref) => {
      const m = ADDED_REQUIREMENT_REF.exec(ref);
      return m ? (added[Number(m[1])] ?? ref) : ref;
    });
  const splitUnits = state.splits[unit.splitId]?.units ?? [];
  const later = new Set(
    [...reachableByAfter(state.units, splitUnits, unitId, 'later')].map(
      (id) => state.units[id]?.name,
    ),
  );
  const own = new Set(resolve(plan.pieces.find((p) => p.name === unit.name)?.acRefs));
  const elsewhere = new Set<string>();
  const releasedBy = (name: string, id: string): boolean => {
    const holder = splitUnits.find((u) => state.units[u]?.name === name);
    return holder !== undefined && releases.get(holder)?.has(id) === true;
  };
  for (const p of plan.pieces) {
    if (p.name === unit.name) continue;
    // Общее с куском, идущим позже, — его: раньше оно выполнимо не целиком (ts-s-01, R6). Пока
    // тот кусок не отпустил его: подтверждённое ревью n/a — «не моя работа», требование
    // возвращается к более раннему (P216, ts-l-03: n/a docs-gate не закрывает R2/R4 за core-archive).
    // Кусок ревью/интеграции рабочей единицы (G2a, ts-l-04: `gate` роли `integrate`) общего не
    // забирает: исполнитель держит строки запроса, которые исполняет, — запрос главнее плана.
    const runsLater = later.has(p.name) && takesOver(state, splitUnits, p);
    for (const id of resolve(p.acRefs))
      if (!own.has(id) || (runsLater && !releasedBy(p.name, id))) elsewhere.add(id);
  }
  // Своё отпущенное единица больше не держит: оно у других держателей или у интеграции.
  for (const id of releases.get(unitId)?.keys() ?? []) elsewhere.add(id);
  const siblings = new Set(
    splitUnits.filter((id) => id !== unitId && !isIntegrationUnit(state.units[id])),
  );
  const paths = siblingScopeOf(state.units, unitId);
  const mine = new Set(own);
  for (const l of lines) {
    if (l.kind !== 'requirement.extracted') continue;
    const d = l.data as JournalLine<'requirement.extracted'>['data'];
    if (own.has(d.requirementId)) continue;
    const by = d.stepId ? state.steps[d.stepId]?.unitId : undefined;
    if (by !== undefined && siblings.has(by)) {
      // Сосед отдал извлечённое (ts-l-02, D5: план core-lib — R9 по `messages.ts` cli): его
      // текст называет мой путь — требование моё, иначе его не держал никто, кроме интеграции.
      if (droppedToMe(state, by, d.text, unit.ownedPaths)) mine.add(d.requirementId);
      else elsewhere.add(d.requirementId);
    }
    // Свой шаг извлёк работу соседа (be-m-01: ревью U1 — R13 миграция U3, R14 контракт U2):
    // текст называет только пути соседних единиц — требование их (держат те, чей путь назван).
    else if (by === unitId && paths && namesSiblingWorkOnly(d.text, paths))
      elsewhere.add(d.requirementId);
    else if (by === unitId) mine.add(d.requirementId);
  }
  // Переход (G1): требование судит изменившая единица, пока она его не отпустила; у остальных
  // оно чужое — вердикт опирался на код, который теперь не их.
  for (const m of moves.values()) {
    const releasedSince = (releases.get(unitId)?.get(m.id)?.seq ?? 0) > m.at;
    if (m.to === unitId && !releasedSince) {
      elsewhere.delete(m.id);
      mine.add(m.id);
    } else elsewhere.add(m.id);
  }
  return {
    scope: new Set(Object.keys(state.requirements).filter((id) => !elsewhere.has(id))),
    owned: new Set([...mine].filter((id) => !elsewhere.has(id))),
  };
}

/**
 * Требование, извлечённое шагом соседа `by`, сосед у себя не держит (текст называет пути только
 * соседних единиц — то же правило, что у `workScope` для своего шага), а текст называет свой путь
 * единицы: держит та, чей путь назван (несколько — все, осторожно).
 */
function droppedToMe(
  state: TaskFoldState,
  by: string,
  text: string,
  ownedPaths: readonly string[],
): boolean {
  const theirs = siblingScopeOf(state.units, by);
  return theirs !== null && namesSiblingWorkOnly(text, theirs) && namesOwnWork(text, ownedPaths);
}

/**
 * Требования, которые судит ТОЛЬКО единица интеграции (D5, настоящий прогон этапа 13 ts-l-02): в
 * её зоне и ни в одной зоне рабочих единиц деления — кусок интеграции в плане, кусок без единицы.
 * Готовность публикации рабочих единиц их не читает, своей публикации у интеграции нет: открытое
 * такое требование молча терялось, задача кончалась `done`. Не единица интеграции, зона без
 * сужения или рабочая единица без плана (держит всё) — пусто.
 */
export function integrationOnly(
  state: TaskFoldState,
  lines: readonly JournalLine[],
  unitId: string,
  releases: Releases = releasesOf(state, lines),
  moves: Moves = movesOf(state, lines),
): string[] {
  const unit = state.units[unitId];
  if (!unit || unit.splitId === null || !isIntegrationUnit(unit)) return [];
  const scope = integrationScope(state, lines, unitId, unit.splitId, releases, moves);
  if (!scope) return [];
  const held = new Set<string>();
  for (const id of state.splits[unit.splitId]?.units ?? []) {
    if (id === unitId || isIntegrationUnit(state.units[id])) continue;
    const work = workScope(state, lines, id, releases, moves);
    if (!work) return [];
    for (const r of work.scope) held.add(r);
  }
  return [...scope].filter((id) => !held.has(id));
}

// Фасад: чтение зоны (вход судьи, открытые строки) живёт в `scope-views.ts`, отпуски — в
// `releases.ts`; путь импорта `unit-scope.ts` остаётся прежним для всех читателей.
export { openInScope, openInScopeRows, withinScope, type OpenRow } from './scope-views.ts';
export type { Release } from './releases.ts';
