import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { isIntegrationGreen, isIntegrationUnit } from '../gates/index.ts';
import type { OpenAfterPublish } from '../next/next.types.ts';
import { integrationOnly, passedOnTo, unitRequirementScope } from './unit-scope.ts';

/**
 * Вход суда `next` для остатка D5 (`next/after-publish.ts`): открытые требования зоны каждой
 * рабочей единицы деления, уже сдавшей MR. Чистый `next` журнала не читает, а зона единицы
 * (`unit-scope.ts`) судится по строкам извлечения и сверки — считает исполнитель.
 *
 * P216: требование, переданное единице отпуском соседа, открывает ей ответ с номера строки
 * отпуска, а не с извлечения (другого повода для круга ответа нет: извлечение давно позади). И
 * единица интеграции, уже зелёная, получает запись по требованиям, которые судит только она:
 * `integrationRoundOf` по ней начинает новый круг ворот, ответа там нет.
 */

const AFTER_PUBLISH: ReadonlySet<string> = new Set(['published', 'answering']);
const OPEN: ReadonlySet<string> = new Set(['open', 'unknown']);

/** Есть рабочая единица деления после MR — только тогда исполнителю нужен журнал. */
export function publishedSplitUnits(state: TaskFoldState): string[] {
  return Object.entries(state.units)
    .filter(([, u]) => u.splitId !== null && !isIntegrationUnit(u) && AFTER_PUBLISH.has(u.state))
    .map(([id]) => id);
}

/** Единицы интеграции деления, уже зелёные: у них журнал нужен ради возвращённых требований. */
export function greenIntegrations(state: TaskFoldState): string[] {
  return Object.entries(state.units)
    .filter(([, u]) => u.splitId !== null && isIntegrationGreen(u))
    .map(([id]) => id);
}

export function openAfterPublish(
  state: TaskFoldState,
  lines: readonly JournalLine[],
): Record<string, OpenAfterPublish> {
  const out: Record<string, OpenAfterPublish> = {};
  const entry = (unitId: string, ids: [string, { ordinal: number }][]) => {
    if (ids.length === 0) return;
    const set = new Set(ids.map(([id]) => id));
    // Переданное отпуском открывает ответ с его строки (не с извлечения, давно прошедшего).
    const passed = Math.max(
      0,
      ...[...passedOnTo(state, lines, unitId)].filter(([id]) => set.has(id)).map(([, p]) => p.seq),
    );
    out[unitId] = {
      labels: ids.map(([, r]) => `R${r.ordinal}`),
      sinceSeq: Math.max(openedAt(lines, set), passed),
    };
  };
  for (const unitId of publishedSplitUnits(state)) {
    const scope = unitRequirementScope(state, lines, unitId);
    entry(
      unitId,
      Object.entries(state.requirements)
        .filter(([id, r]) => (!scope || scope.has(id)) && OPEN.has(r.verdict))
        .sort((a, b) => a[1].ordinal - b[1].ordinal),
    );
  }
  for (const unitId of greenIntegrations(state)) {
    const held = new Set(integrationOnly(state, lines, unitId));
    entry(
      unitId,
      Object.entries(state.requirements)
        .filter(([id, r]) => held.has(id) && OPEN.has(r.verdict))
        .sort((a, b) => a[1].ordinal - b[1].ordinal),
    );
  }
  return out;
}

/**
 * Последняя строка, открывшая одно из требований: извлечение или вердикт, вернувший его из
 * закрытого в открытое. Смена `open` ↔ `unknown` внутри открытого требования не открывает: иначе
 * каждая такая смена (нечитаемое доказательство, шаг без `step_done`) давала бы шагу ответа ещё
 * круг мимо предела кругов.
 */
function openedAt(lines: readonly JournalLine[], ids: ReadonlySet<string>): number {
  let seq = 0;
  const wasOpen = new Set<string>();
  for (const l of lines) {
    if (l.kind === 'requirement.extracted') {
      const d = l.data as JournalLine<'requirement.extracted'>['data'];
      if (!ids.has(d.requirementId)) continue;
      seq = l.seq;
      wasOpen.add(d.requirementId);
    } else if (l.kind === 'requirement.verdict') {
      const d = l.data as JournalLine<'requirement.verdict'>['data'];
      if (!ids.has(d.requirementId)) continue;
      if (!OPEN.has(d.verdict)) {
        wasOpen.delete(d.requirementId);
      } else if (!wasOpen.has(d.requirementId)) {
        seq = l.seq;
        wasOpen.add(d.requirementId);
      }
    }
  }
  return seq;
}

/**
 * Открытые требования зоны единицы для вопроса точки 6: «R<n> текст» — так же, как их называют
 * красный сигнал шага и отказ публикации. Единица вне деления судит все требования задачи.
 */
export function openRequirementRows(
  state: TaskFoldState,
  lines: readonly JournalLine[],
  unitId: string,
): { ordinal: number; text: string }[] {
  const scope = unitRequirementScope(state, lines, unitId);
  return Object.entries(state.requirements)
    .filter(([id, r]) => (!scope || scope.has(id)) && OPEN.has(r.verdict))
    .map(([, r]) => ({ ordinal: r.ordinal, text: r.text }))
    .sort((a, b) => a.ordinal - b.ordinal);
}
