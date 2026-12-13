import type { TaskFoldState, UnitRecord } from '../../journal/reduce/reduce.types.ts';
import { toSlashes } from '../../lib/glob/glob.ts';
import { foldsCaseAt } from '../../platform/paths.ts';
import {
  decideOwnership,
  namesAnyOf,
  namesOnlySiblingPaths,
  ownedBySibling,
  ownedNow,
  type ConsequenceMate,
  type ConsequenceView,
  type SiblingUnit,
} from '../../policy/ownership/index.ts';
import { integrationOf, isIntegrationUnit } from './integrated.ts';

/**
 * Соседи единицы деления (настоящий прогон этапа 13 be-m-01): ревью единицы моделей (U1) подняло
 * блокирующие находки по `schema/openapi.yaml` и миграции — файлам, которые план отдал соседним
 * единицам U2 и U3, — и тот же шаг извлёк их работу новыми требованиями; находки держали U1 в
 * правке, правка сделала работу соседей второй раз и готовила конфликт на интеграции.
 *
 * Здесь один ответ на «чьё это»: свои пути единицы против путей соседних рабочих единиц того же
 * деления (маски от корня копии, регистр — как у суда владения `conductor-wiring/split.ts`).
 * Блокирующая находка по файлу соседа единицу не держит — её читают ворота ревью
 * (`journal-view.ts`) и `conductor/next` (`attempts.ts`) одним помощником; требование, которое
 * шаг единицы извлёк по путям только соседа, — вне её зоны (`requirements/unit-scope.ts`).
 * Единица интеграции и единица без деления видят всё (`null`): интеграция и проверяет целое.
 */

/** Регистр путей владения: том по умолчанию ОС (Windows и macOS нечувствительны). */
export const OWNERSHIP_FOLD_CASE = foldsCaseAt(undefined);

type UnitFacts = Pick<
  UnitRecord,
  'name' | 'ownedPaths' | 'after' | 'splitId' | 'role' | 'handedOver'
> &
  Partial<Pick<UnitRecord, 'repoKey' | 'state'>>;
export type UnitsView = Readonly<Record<string, UnitFacts>>;

export interface SiblingScope {
  own: readonly string[];
  /** Пути каждой соседней рабочей (не интеграционной) единицы того же деления. */
  siblings: readonly (readonly string[])[];
}

type Finding = { file: string; severity: string };

/** Единицы того же деления, кроме самой (`null` — единица не из деления). */
function splitMates<U extends UnitFacts>(
  units: Readonly<Record<string, U>>,
  unitId: string,
): [string, U][] | null {
  const unit = units[unitId];
  if (!unit || unit.splitId === null) return null;
  return Object.entries(units).filter(([id, u]) => id !== unitId && u.splitId === unit.splitId);
}

/**
 * Свои пути и пути соседних рабочих единиц. `null` — единица не из деления, единица интеграции
 * или соседей с путями нет: находки и требования судятся как прежде.
 */
export function siblingScopeOf(units: UnitsView, unitId: string): SiblingScope | null {
  const unit = units[unitId];
  const mates = splitMates(units, unitId);
  if (!unit || !mates || isIntegrationUnit(unit)) return null;
  const siblings = mates.filter(([, u]) => !isIntegrationUnit(u)).map(([, u]) => u.ownedPaths);
  return siblings.length > 0 ? { own: unit.ownedPaths, siblings } : null;
}

/**
 * Часть деления для итогового шлюза (s13, ts-l-01): части атомарного переименования не проходили
 * проверку на весь репо, красную только от единиц соседей, и интеграция, которая судит целое, не
 * запускалась. Часть судится по своим единицам, целое — интеграцией. Только когда за частью стоит
 * единица интеграции: у деления-цепочки её нет, и её части остаются под прежним судом (без
 * интеграции отложенное никто бы не рассудил).
 */
export function gatePartOf(
  state: TaskFoldState,
  unitId: string,
): (SiblingScope & { foldCase: boolean }) | null {
  if (!integrationOf(state, unitId)) return null;
  const scope = siblingScopeOf(state.units, unitId);
  return scope ? { ...scope, foldCase: OWNERSHIP_FOLD_CASE } : null;
}

/**
 * Блокирующие находки, которые держат единицу: без находок по файлам соседей. Находка без файла,
 * по ничьему файлу или по своему — остаётся. ОДИН помощник для ворот ревью и `conductor/next`.
 */
export function blockingFindingsOf<F extends Finding>(
  findings: readonly F[] | undefined,
  units: UnitsView,
  unitId: string,
): F[] {
  return ownFindingsOf(findings, units, unitId).own.filter((f) => f.severity === 'blocking');
}

/**
 * Находки любой важности без находок по файлам соседей и число отброшенных: бриф правки
 * (`conductor-wiring/fix-brief.ts`) — правка, получившая замечание по файлу соседа, шла чинить
 * чужой файл (be-m-01, этап 13). Правило «чьё» — то же, что у `blockingFindingsOf`.
 */
export function ownFindingsOf<F extends Pick<Finding, 'file'>>(
  findings: readonly F[] | undefined,
  units: UnitsView,
  unitId: string,
): { own: F[]; sibling: number } {
  const scope = siblingScopeOf(units, unitId);
  const all = findings ?? [];
  if (!scope) return { own: [...all], sibling: 0 };
  const own = all.filter(
    (f) => !ownedBySibling(f.file, scope.own, scope.siblings, OWNERSHIP_FOLD_CASE),
  );
  return { own, sibling: all.length - own.length };
}

/** Текст требования называет пути только соседних единиц (не свои). */
export function namesSiblingWorkOnly(text: string, scope: SiblingScope): boolean {
  return namesOnlySiblingPaths(text, scope.own, scope.siblings, OWNERSHIP_FOLD_CASE);
}

/** Текст требования называет хотя бы один из своих путей единицы. */
export function namesOwnWork(text: string, own: readonly string[]): boolean {
  return namesAnyOf(text, own, OWNERSHIP_FOLD_CASE);
}

/**
 * Изменённые файлы, попавшие в пути владения (маски от корня копии, регистр — как у суда
 * владения): то, что единица, владеющая `owned`, потеряла бы под чужой правкой (G1, ts-l-03).
 */
export function touchedOwnedOf(changed: readonly string[], owned: readonly string[]): string[] {
  if (owned.length === 0 || changed.length === 0) return [];
  const outside = new Set(decideOwnership(owned, changed, OWNERSHIP_FOLD_CASE).outside);
  return changed.filter((f) => !outside.has(f));
}

/** Единицы, связанные с этой по `after` транзитивно в одну сторону (цикл не зацикливает обход). */
export function reachableByAfter(
  units: UnitsView,
  ids: readonly string[],
  unitId: string,
  direction: 'later' | 'earlier',
): ReadonlySet<string> {
  const found = new Set<string>();
  const linked = (from: string, to: string): boolean => (units[from]?.after ?? []).includes(to);
  for (let grew = true; grew;) {
    grew = false;
    for (const id of ids) {
      if (id === unitId || found.has(id)) continue;
      const hit = [unitId, ...found].some((k) =>
        direction === 'later' ? linked(id, k) : linked(k, id),
      );
      if (!hit) continue;
      found.add(id);
      grew = true;
    }
  }
  return found;
}

/** Остальные единицы деления для раздела владения брифа: имя, роль, пути, порядок. */
export function siblingBriefOf(units: UnitsView, unitId: string): SiblingUnit[] {
  const unit = units[unitId];
  const mates = splitMates(units, unitId);
  if (!unit || !mates || isIntegrationUnit(unit)) return [];
  const ids = mates.map(([id]) => id);
  const later = reachableByAfter(units, ids, unitId, 'later');
  const earlier = reachableByAfter(units, ids, unitId, 'earlier');
  const orderOf = (id: string): SiblingUnit['order'] => {
    if (earlier.has(id)) return 'before';
    return later.has(id) ? 'after' : 'parallel';
  };
  // Маска, которая теперь и у этой единицы (план отдал её ранее идущему, а красное передало сюда
  // следующему), в списке соседа не называется: бриф иначе звал бы файл и «твоим», и «чужим».
  const mine = new Set(
    ownedNowIn(units, unitId).map((p) =>
      OWNERSHIP_FOLD_CASE ? toSlashes(p).toLowerCase() : toSlashes(p),
    ),
  );
  const isMine = (p: string): boolean =>
    mine.has(OWNERSHIP_FOLD_CASE ? toSlashes(p).toLowerCase() : toSlashes(p));
  return mates.map(([id, u]) => ({
    name: u.name,
    ...(u.role ? { role: u.role } : {}),
    ownedPaths: ownedNowIn(units, id).filter((p) => !isMine(p)),
    order: orderOf(id),
    integration: isIntegrationUnit(u),
  }));
}

/** Факты единицы для суда «чьё красное»: к общим — репозиторий и ход единицы. */
type ConsequenceFacts = UnitFacts & Pick<UnitRecord, 'repoKey' | 'state'>;

/** Единицы, ещё не начатые: копия соседа не выросла, файл из его ветки ещё не разошёлся. */
const NOT_STARTED: ReadonlySet<string> = new Set(['planned', 'blocked']);
/** Ранее идущий сосед правит свои файлы только в работе и в круге ответа ревьюерам. */
const EARLIER_EDITING: ReadonlySet<string> = new Set(['running', 'answering']);

/**
 * Сосед правит файлы сейчас: идущий позже — с начала своей работы (его копия выросла и осталась
 * такой), идущий раньше — пока в работе или в круге ответа. Передача его файла другой единице
 * держится, пока он не правит: его правка и правка получателя того же файла не сводятся.
 */
function editingNow(relation: ConsequenceMate['relation'], state: string | undefined): boolean {
  if (relation === 'later') return state !== undefined && !NOT_STARTED.has(state);
  if (relation === 'earlier') return state !== undefined && EARLIER_EDITING.has(state);
  return false;
}

/**
 * Свои пути единицы сейчас: плановые и переданные красным следствием (`unit.owned`), кроме
 * переданных, чей прежний владелец уже правит файл (его единица начата после передачи, либо она
 * вернулась в круг ответа). Передача одна на момент, когда файл ничей в работе; единица, вернувшаяся
 * в правку после начала соседа, файла уже не берёт: красное в нём — `split-conflict`, а не вторая
 * правка того же файла рядом с соседом.
 */
export function ownedNowIn(units: Readonly<Record<string, UnitFacts>>, unitId: string): string[] {
  const unit = units[unitId];
  if (!unit) return [];
  const handed = unit.handedOver ?? [];
  const mates = handed.length > 0 ? splitMates(units, unitId) : null;
  if (!mates) return ownedNow(unit);
  const work = mates.filter(([, u]) => !isIntegrationUnit(u) && u.repoKey === unit.repoKey);
  const ids = work.map(([id]) => id);
  const later = reachableByAfter(units, ids, unitId, 'later');
  const earlier = reachableByAfter(units, ids, unitId, 'earlier');
  const editing = (id: string): boolean =>
    editingNow(
      earlier.has(id) ? 'earlier' : later.has(id) ? 'later' : 'parallel',
      units[id]?.state,
    );
  const kept = handed.filter((h) => !h.from.some(editing));
  return ownedNow({ ownedPaths: unit.ownedPaths, handedOver: kept });
}

/**
 * Вид деления для суда «чьё красное» (`policy/ownership/handover.ts`): соседи единицы той же части
 * (то же деление, тот же репозиторий, не интеграция) с порядком по `after`, ходом и наличием
 * интеграции, ждущей обоих. `null` — единица не из деления, единица интеграции или держит всё
 * (`**`): суду делить нечего.
 */
export function consequenceViewOf(
  units: Readonly<Record<string, ConsequenceFacts>>,
  unitId: string,
): ConsequenceView | null {
  const unit = units[unitId];
  const mates = splitMates(units, unitId);
  if (!unit || !mates || isIntegrationUnit(unit) || unit.ownedPaths.includes('**')) return null;
  const work = mates.filter(([, u]) => !isIntegrationUnit(u) && u.repoKey === unit.repoKey);
  const ids = work.map(([id]) => id);
  const later = reachableByAfter(units, ids, unitId, 'later');
  const earlier = reachableByAfter(units, ids, unitId, 'earlier');
  const integrations = mates.filter(([, u]) => isIntegrationUnit(u)).map(([, u]) => u.after);
  return {
    own: ownedNowIn(units, unitId),
    foldCase: OWNERSHIP_FOLD_CASE,
    mates: work.map(([id, u]) => ({
      unitId: id,
      name: u.name,
      paths: ownedNow(u),
      relation: earlier.has(id) ? 'earlier' : later.has(id) ? 'later' : 'parallel',
      started: !NOT_STARTED.has(u.state),
      editing: editingNow(
        earlier.has(id) ? 'earlier' : later.has(id) ? 'later' : 'parallel',
        u.state,
      ),
      integration: integrations.some((after) => after.includes(unitId) && after.includes(id)),
    })),
  };
}
