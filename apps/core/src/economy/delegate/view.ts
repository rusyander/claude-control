import { CAPABILITY_CLASSES, DELEGATION_DIFFICULTIES } from '@agentdeck/contracts/core/capability';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { DelegationPieceView, DelegationView } from '@agentdeck/contracts/core/task-view';
import { OWN_ROUTE_ID } from '../../routes/local/own/route/context.ts';
import { ledgerPiecesOf, savingLedger, stepSpendOf, type LedgerPiece } from './ledger.ts';

/**
 * Вид делегирования задачи (этап 18, §5, P204): куски с вердиктом суда `delegate` и счёт экономии
 * окна. Всё — из журнала задачи (`decision` класса `delegate` и `tier`, расход `turn.usage`), своей
 * цены здесь нет: счёт ведёт `economy/delegate/ledger.ts`, вид только подставляет верх D.
 */

/** Маршрут без окна: своя модель на машине — её токены окно D не тратят (`OWN_CAPS.offline`). */
export const isOfflineRoute = (routeId: string): boolean => routeId === OWN_ROUTE_ID;

interface DelegateOut {
  verdict?: unknown;
  difficulty?: unknown;
  floor?: unknown;
  signals?: { expectedSaving?: unknown } | null;
}

const isVerdict = (v: unknown): v is 'delegate' | 'keep' => v === 'delegate' || v === 'keep';
const isDifficulty = (v: unknown): v is DelegationPieceView['difficulty'] =>
  (DELEGATION_DIFFICULTIES as readonly unknown[]).includes(v);
const isFloor = (v: unknown): v is DelegationPieceView['floor'] =>
  (CAPABILITY_CLASSES as readonly unknown[]).includes(v);

/** Куски: ПЕРВЫЙ вердикт суда по единице (повторный `keep` после возврата — следствие, не решение). */
function firstVerdicts(lines: readonly JournalLine[]): DelegationPieceView[] {
  const names = new Map<string, string>();
  const out = new Map<string, DelegationPieceView>();
  for (const l of lines) {
    if (l.kind === 'unit.created') {
      const d = (l as JournalLine<'unit.created'>).data;
      names.set(d.unitId, d.name);
      continue;
    }
    if (l.kind !== 'decision' || !l.unitId || out.has(l.unitId)) continue;
    const d = (l as JournalLine<'decision'>).data;
    if (d.class !== 'delegate') continue;
    const o = (d.output ?? {}) as DelegateOut;
    if (!isVerdict(o.verdict) || !isDifficulty(o.difficulty) || !isFloor(o.floor)) continue;
    const saving = o.signals?.expectedSaving;
    out.set(l.unitId, {
      unitId: l.unitId,
      name: names.get(l.unitId) ?? null,
      stepId: l.stepId ?? null,
      verdict: o.verdict,
      difficulty: o.difficulty,
      floor: o.floor,
      reasons: [...d.reasons],
      route: null,
      returned: false,
      expectedSaving:
        typeof saving === 'number' && Number.isFinite(saving) ? Math.round(saving) : null,
    });
  }
  return [...out.values()];
}

/** Сумма оценок экономии по кускам; ни одного оценённого — `null`, а не нуль. */
export function expectedSavingTotal(pieces: readonly DelegationPieceView[]): number | null {
  const priced = pieces.filter((p) => p.expectedSaving !== null);
  return priced.length === 0 ? null : priced.reduce((sum, p) => sum + (p.expectedSaving ?? 0), 0);
}

/**
 * Куски делегирования по журналу (без счёта) — их берёт и ответ оценки. Маршрут и возврат куска
 * берутся из счёта (`ledgerPiecesOf`), как в виде задачи: иначе карточка оценки подписывала бы
 * отданный кусок «остаётся у провайдера по умолчанию».
 */
export function delegationPiecesOf(
  lines: readonly JournalLine[],
  offline: (routeId: string) => boolean = isOfflineRoute,
): DelegationPieceView[] {
  return withLedger(
    firstVerdicts(lines),
    ledgerPiecesOf(lines, () => 0, offline),
  );
}

function withLedger(
  pieces: readonly DelegationPieceView[],
  ledgerPieces: readonly LedgerPiece[],
): DelegationPieceView[] {
  const byUnit = new Map(ledgerPieces.map((p) => [p.unitId, p]));
  return pieces.map((p) => {
    const l = byUnit.get(p.unitId);
    return l ? { ...p, route: l.route, returned: l.returned } : p;
  });
}

/**
 * Верх D на кусок: возвращённый кусок D сделал сам — верх это его измеренный повтор (повтор без
 * расхода ещё не измерен — `null`); принятый кусок D не делал — верх берётся по среднему расходу
 * окна D на собственных шагах `work` задачи (других единиц, не отданных; шаги без окна не входят).
 * Измерить нечем — `null`: кусок без оценки в итог не входит.
 */
function topOf(
  lines: readonly JournalLine[],
  pieces: readonly LedgerPiece[],
  offline: (routeId: string) => boolean,
): (piece: LedgerPiece) => number | null {
  const stepUnit = new Map<string, string>();
  const stepKind = new Map<string, string>();
  for (const l of lines) {
    if (l.kind === 'step.started') {
      const d = (l as JournalLine<'step.started'>).data;
      stepUnit.set(d.stepId, d.unitId);
      stepKind.set(d.stepId, d.stepKind);
    }
  }
  const spent = stepSpendOf(lines, offline);
  // Единица делегированного шага — кусок, `pieceUnits` исключает и сам шаг делегата.
  const pieceUnits = new Set(pieces.map((p) => p.unitId));
  const own: number[] = [];
  for (const [stepId, unitId] of stepUnit)
    if (stepKind.get(stepId) === 'work' && !pieceUnits.has(unitId) && (spent.get(stepId) ?? 0) > 0)
      own.push(spent.get(stepId)!);
  const average = own.length === 0 ? null : Math.round(own.reduce((a, b) => a + b, 0) / own.length);
  return (piece) => (piece.returned ? (piece.redoCost > 0 ? piece.redoCost : null) : average);
}

/**
 * Блок делегирования вида задачи: куски (вердикт, причины, маршрут, возврат) и счёт экономии со
 * знаком. Суд `delegate` не звался — блока нет. `offline` — маршрут без расхода окна.
 */
export function delegationViewOf(
  lines: readonly JournalLine[],
  offline: (routeId: string) => boolean = isOfflineRoute,
): DelegationView | undefined {
  const pieces = firstVerdicts(lines);
  if (pieces.length === 0) return undefined;
  const ledgerPieces = ledgerPiecesOf(lines, () => 0, offline);
  const byUnit = new Map(ledgerPieces.map((p) => [p.unitId, p]));
  const shown = withLedger(pieces, ledgerPieces);
  const top = topOf(lines, ledgerPieces, offline);
  const priced: LedgerPiece[] = [];
  let unpriced = 0;
  for (const p of ledgerPieces) {
    const t = top(p);
    if (t === null) unpriced += 1;
    else priced.push({ ...p, topEstimate: t });
  }
  const ledger = savingLedger(priced);
  return {
    pieces: shown,
    saving: {
      total: ledger.total,
      unpriced,
      pieces: ledger.pieces.map((l) => {
        const p = byUnit.get(l.unitId)!;
        return {
          unitId: l.unitId,
          route: p.route,
          saving: l.saving,
          returned: p.returned,
          line: l.line,
        };
      }),
      lines: priced.length === 0 ? [] : ledger.lines,
    },
  };
}
