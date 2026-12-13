import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { ownedNow } from '../../policy/ownership/index.ts';
import { isIntegrationUnit, reachableByAfter, touchedOwnedOf } from '../gates/index.ts';
import { MOVE_FILES_MAX, type Move } from './moves.ts';
import { holdersOf } from './unit-scope.ts';

/**
 * Переходы, которые вызвал шаг единицы `unitId` (G1, `moves.ts`): требование с вердиктом
 * «выполнено» (`covered`) или «не применимо» (`n/a`), чей держатель — ДРУГАЯ рабочая единица, чьи
 * пути (плановые и переданные) шаг только что изменил. Вердикт держателя опирался на то дерево;
 * дерево изменила единица `unitId`, и вердикт больше не стоит.
 *
 * Держатель, идущий позже `unitId`, не в счёт: он увидит правку и переделает работу сам.
 *
 * Куда переходит: к `unitId`, если все затронутые держатели идут раньше неё по `after` (единица,
 * идущая позже, видит их код и может судить заново); иначе — параллельная правка, судить некому,
 * `to: null` — требование судит интеграция. Единица интеграции переходов не вызывает: её дифф —
 * всё дерево, а не чужая правка. Снятое человеком (`waived`), открытое и не вынесенное судом
 * (`open`, `unknown`) не переходит: ему нечего перерешать. Требование, уже перешедшее, открыто
 * (оно не `covered`) и повторно не переходит, пока единица его не закроет заново.
 */
export function detectMoves(
  state: TaskFoldState,
  lines: readonly JournalLine[],
  unitId: string,
  changed: readonly string[],
): Move[] {
  const unit = state.units[unitId];
  if (!unit || unit.splitId === null || isIntegrationUnit(unit) || changed.length === 0) return [];
  const holders = holdersOf(state, lines, unitId);
  if (!holders) return [];
  const splitUnits = state.splits[unit.splitId]?.units ?? [];
  const earlier = reachableByAfter(state.units, splitUnits, unitId, 'earlier');
  // Держатель, идущий ПОСЛЕ этой единицы, её правку увидит и сам переделает свою работу: его вердикт
  // на дерево до правки не опирался (кусок `gate` роли `integrate` держит все пути пакетов, ts-l-04).
  const later = reachableByAfter(state.units, splitUnits, unitId, 'later');
  const at = lines.at(-1)?.seq ?? 0;
  const touchedBy = new Map<string, string[]>();
  const touchedOf = (holder: string): string[] => {
    let files = touchedBy.get(holder);
    if (!files) {
      const h = state.units[holder];
      files = h ? touchedOwnedOf(changed, ownedNow(h)) : [];
      touchedBy.set(holder, files);
    }
    return files;
  };
  const out: Move[] = [];
  for (const [id, by] of holders) {
    const verdict = state.requirements[id]?.verdict;
    if (verdict !== 'covered' && verdict !== 'n/a') continue;
    const touched = by.filter(
      (h) =>
        h !== unitId &&
        !later.has(h) &&
        !isIntegrationUnit(state.units[h]) &&
        touchedOf(h).length > 0,
    );
    if (touched.length === 0) continue;
    const files = [...new Set(touched.flatMap(touchedOf))].slice(0, MOVE_FILES_MAX);
    out.push({
      id,
      from: touched,
      to: touched.every((h) => earlier.has(h)) ? unitId : null,
      by: unitId,
      files,
      at,
    });
  }
  return out;
}
