import type { JournalDataV1, JournalLine } from '@agentdeck/contracts/core/journal';
import { crossStepsOf } from '../../economy/cross-steps.ts';
import type { ReviewStanding } from './gates.types.ts';
import { blockingFindingsOf, type UnitsView } from './siblings.ts';

/**
 * Что ворота берут из строк журнала (01 §State): последнее заявление ревью, подтверждения ревью
 * по индексу ворот шага и последняя запись проверки ядра по каждому `checkId`. Вердикт и свежесть
 * записи — чтения хранилища и дерева, их делает вызывающий (`requirements/facts.ts`). Чистая.
 * Блокирующая находка ревью единицы деления по файлу соседней единицы её не держит
 * (`siblings.ts`, настоящий прогон этапа 13 be-m-01); единицы — из свёртки вызывающего.
 *
 * `unitId` — единица, чьи ворота судятся: ревью, подтверждения и прогоны проверок шагов ДРУГИХ
 * единиц не в счёт. Части деления идут параллельно, и последнее по журналу ревью соседа подменяло
 * своё (чистое ревью U2 открывало ворота U1 с её блокирующими находками), а запись проверки на
 * дереве соседа читалась «зелёной на старом дереве». Прогон без шага (`stepId: null`, ядро вне
 * шага) — общий, как прежде; без `unitId` фильтра нет.
 */
export interface GateLines {
  review: ReviewStanding | null;
  confirmations: Record<number, 'confirmed' | 'refuted'>;
  /** checkId → номер последней записи прогона ядра; захваченные (сеанс, псевдо) не в счёт (P92). */
  latestRecords: Record<string, string>;
}

function data<K extends keyof JournalDataV1>(line: JournalLine, kind: K): JournalDataV1[K] | null {
  return line.kind === kind ? (line.data as JournalDataV1[K]) : null;
}

export function gateFactsOf(
  lines: readonly JournalLine[],
  stepDefId: string,
  units: UnitsView = {},
  unitId?: string,
): GateLines {
  const out: GateLines = { review: null, confirmations: {}, latestRecords: {} };
  const kindOf = new Map<string, string>();
  const unitOf = new Map<string, string>();
  const runs = new Map<string, string>();
  const crossSteps = crossStepsOf(lines);
  const foreign = (stepId: string | null): boolean => {
    const owner = stepId === null ? undefined : unitOf.get(stepId);
    return unitId !== undefined && owner !== undefined && owner !== unitId;
  };
  for (const line of lines) {
    const started = data(line, 'step.started');
    if (started) {
      kindOf.set(started.stepId, started.stepKind);
      unitOf.set(started.stepId, started.unitId);
    }
    const requested = data(line, 'check.requested');
    if (requested?.origin === 'core' && !foreign(requested.stepId))
      runs.set(requested.checkRunId, requested.checkId);
    const recorded = data(line, 'check.recorded');
    const checkId = recorded ? runs.get(recorded.checkRunId) : undefined;
    if (recorded && checkId !== undefined) out.latestRecords[checkId] = recorded.recordId;
    const claimed = data(line, 'step.claimed');
    if (!claimed || kindOf.get(claimed.stepId) !== 'review' || foreign(claimed.stepId)) continue;
    // Второе ревью (P185) ничего не одобряет: его чистое заявление не снимает находку первого,
    // его подтверждение ворот не в счёт; его блокирующая находка и опровержение — в счёт.
    const cross = crossSteps.has(claimed.stepId);
    const reviewUnit = unitOf.get(claimed.stepId) ?? '';
    const blocking = blockingFindingsOf(claimed.claim.findings, units, reviewUnit).length;
    if (!cross || blocking > 0) out.review = { stepId: claimed.stepId, blocking };
    for (const c of claimed.claim.confirmations ?? [])
      if (c.target.kind === 'gate' && c.target.stepDefId === stepDefId)
        if (!cross || c.verdict === 'refuted') out.confirmations[c.target.index] = c.verdict;
  }
  return out;
}
