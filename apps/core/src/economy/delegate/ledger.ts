import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { budgetTokens } from '../cost.ts';

/**
 * Счёт экономии делегирования (этап 18, §3.7, P204): кусок, отданный делегату, экономит то, что
 * стоил бы на верхнем выборе D, за вычетом всего, что он стоил на деле, — расход окна у делегата
 * (офлайн-маршрут — ноль), повтор на D после возврата и лишнее ревью на D. Экономия показывается
 * со своим знаком: возвращённый кусок обычно уходит в минус, и счёт это не прячет. Чистая функция.
 */

export interface LedgerPiece {
  unitId: string;
  /** Тройка делегата (`adapter/route/model`). */
  route: string;
  /** Что кусок стоил бы на верхнем выборе D, токенов бюджета. */
  topEstimate: number;
  /** Расход окна у делегата: офлайн-маршрут — ноль, токены там окно не тратят. */
  delegateCost: number;
  /** Повтор на D после возврата (`delegated-failure`). */
  redoCost: number;
  /** Ревью на D работы делегата сверх того, что было бы и без делегирования. */
  reviewCost: number;
  /** Кусок возвращён на D. */
  returned: boolean;
}

export interface LedgerLine {
  unitId: string;
  saving: number;
  line: string;
}

export interface SavingLedger {
  pieces: LedgerLine[];
  total: number;
  /** Строки отчёта: по куску и итог, со знаком. */
  lines: string[];
}

const signed = (n: number): string => (n > 0 ? `+${n}` : `${n}`);

/** Часть метки маршрута: строка тира без поля — `-`, а не `undefined`; модель CLI по умолчанию (`null`) — как в `capabilityOf`. */
const labelPart = (v: unknown): string =>
  v === undefined ? '-' : v === null ? 'cli default' : String(v);

export function savingOf(p: LedgerPiece): number {
  return p.topEstimate - p.delegateCost - p.redoCost - p.reviewCost;
}

export function savingLedger(pieces: readonly LedgerPiece[]): SavingLedger {
  const lines: LedgerLine[] = pieces.map((p) => {
    const saving = savingOf(p);
    return {
      unitId: p.unitId,
      saving,
      line: `${p.route}: top ${p.topEstimate} − delegate ${p.delegateCost} − redo ${p.redoCost} − review ${p.reviewCost} = ${signed(saving)}${p.returned ? ' (returned to the default provider)' : ''}`,
    };
  });
  const total = lines.reduce((sum, l) => sum + l.saving, 0);
  return {
    pieces: lines,
    total,
    lines: [...lines.map((l) => l.line), `delegation saving ${signed(total)} budget tokens`],
  };
}

interface TierOut {
  delegated?: unknown;
  route?: unknown;
  adapter?: unknown;
  model?: unknown;
  cause?: { why?: unknown } | null;
}

/**
 * Расход окна по шагам, токены бюджета. Повтор того же `sessionId|messageId` ЗАМЕНЯЕТ прежнюю строку
 * (ход собирается частями, писатель дописывает выросшую строку — как в `price.ts` и `learned/derive.ts`).
 * Сеанс без окна не считается: его отметил суд `tier` (`data.numbers.offline` строки решения — флаг
 * из реестра маршрутов, а не по одному id), нет отметки до старта сеанса — решает `offline` по его
 * маршруту.
 */
export function stepSpendOf(
  lines: readonly JournalLine[],
  offline: (routeId: string) => boolean,
): Map<string, number> {
  const sessionStep = new Map<string, string>();
  const sessionRoute = new Map<string, string>();
  // Флаг судит маршрут сеанса, а не весь шаг: шаг меняет маршрут (перезапуск после парковки, смена
  // при отказе окна), и перед каждым сеансом суд `tier` пишет свою строку. Сеанс берёт флаг
  // последней строки `tier` своего шага до его старта.
  const stepFlag = new Map<string, boolean>();
  const sessionFree = new Map<string, boolean>();
  const rows = new Map<string, { step: string; session: string; route: string; tokens: number }>();
  let unkeyed = 0;
  for (const l of lines) {
    if (l.kind === 'decision' && l.stepId) {
      const d = (l as JournalLine<'decision'>).data;
      // Числа решения лежат в `data.numbers` рядом с `output` (`tierDecisionBody`), не внутри него.
      const flag = (d.numbers as Record<string, unknown> | null | undefined)?.offline;
      if (d.class === 'tier' && (flag === 0 || flag === 1)) stepFlag.set(l.stepId, flag === 1);
    } else if (l.kind === 'session.started') {
      const d = (l as JournalLine<'session.started'>).data;
      sessionStep.set(d.sessionId, d.stepId);
      sessionRoute.set(d.sessionId, d.route.id);
      const flag = stepFlag.get(d.stepId);
      if (flag !== undefined) sessionFree.set(d.sessionId, flag);
    } else if (l.kind === 'turn.usage') {
      const d = (l as JournalLine<'turn.usage'>).data;
      const step = sessionStep.get(d.sessionId);
      const route = sessionRoute.get(d.sessionId);
      if (!step || route === undefined) continue;
      const key = d.messageId ? `${d.sessionId}|${d.messageId}` : `#${(unkeyed += 1)}`;
      rows.delete(key);
      rows.set(key, { step, session: d.sessionId, route, tokens: budgetTokens(d) });
    }
  }
  const spent = new Map<string, number>();
  for (const r of rows.values()) {
    if (sessionFree.get(r.session) ?? offline(r.route)) continue;
    spent.set(r.step, (spent.get(r.step) ?? 0) + r.tokens);
  }
  return spent;
}

/**
 * Куски счёта по журналу задачи: расход шагов единицы по сессиям (`turn.usage` → токены бюджета),
 * делегированные шаги — по строке `tier` с `delegated:true`, повтор — шаги той же единицы с
 * причиной `delegated-failure`, ревью — шаги вида `review` единицы. `topEstimate` — оценка верхнего
 * выбора на кусок (вход: учёт ведёт оценка задачи); `offline` — маршрут без окна.
 */
export function ledgerPiecesOf(
  lines: readonly JournalLine[],
  topEstimate: (unitId: string) => number,
  offline: (routeId: string) => boolean,
): LedgerPiece[] {
  const stepUnit = new Map<string, string>();
  const stepKind = new Map<string, string>();
  const tiers = new Map<string, TierOut>();
  for (const l of lines) {
    if (l.kind === 'step.started') {
      const d = (l as JournalLine<'step.started'>).data;
      stepUnit.set(d.stepId, d.unitId);
      stepKind.set(d.stepId, d.stepKind);
    } else if (l.kind === 'decision' && l.stepId) {
      const d = (l as JournalLine<'decision'>).data;
      if (d.class === 'tier' && d.output) tiers.set(l.stepId, d.output as TierOut);
    }
  }
  const spent = stepSpendOf(lines, offline);
  const pieces = new Map<string, LedgerPiece>();
  for (const [stepId, out] of tiers) {
    const unitId = stepUnit.get(stepId);
    if (!unitId || out.delegated !== true) continue;
    pieces.set(unitId, {
      unitId,
      route: `${labelPart(out.adapter)}/${labelPart(out.route)}/${labelPart(out.model)}`,
      topEstimate: topEstimate(unitId),
      delegateCost: 0,
      redoCost: 0,
      reviewCost: 0,
      returned: false,
    });
  }
  // Ревью работы делегата до возврата — лишнее (её всё равно переделали); после возврата и у
  // принятого куска ревью было бы и без делегирования.
  const pendingReview = new Map<string, number>();
  for (const [stepId, out] of tiers) {
    const unitId = stepUnit.get(stepId) ?? '';
    const piece = pieces.get(unitId);
    if (!piece) continue;
    const cost = spent.get(stepId) ?? 0;
    if (out.delegated === true) piece.delegateCost += cost;
    else if (out.cause?.why === 'delegated-failure') {
      piece.redoCost += cost;
      piece.reviewCost += pendingReview.get(unitId) ?? 0;
      pendingReview.delete(unitId);
      piece.returned = true;
    } else if (piece.returned) {
      if (stepKind.get(stepId) !== 'review') piece.redoCost += cost;
    } else if (stepKind.get(stepId) === 'review')
      pendingReview.set(unitId, (pendingReview.get(unitId) ?? 0) + cost);
  }
  return [...pieces.values()];
}
