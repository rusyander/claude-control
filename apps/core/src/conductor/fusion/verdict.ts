import type { FusionLabel } from '@agentdeck/contracts/core/fusion';
import type { JournalDataV1 } from '@agentdeck/contracts/core/journal';
import type { StepDoneCall } from '@agentdeck/contracts/core/model-tools';
import { planHashOf } from './candidates.ts';
import type { FusionCandidates } from './fusion.types.ts';

/**
 * Суд вызова `step_done` кандидата и судьи (P229a, P229b). Ошибки идут тем же путём, что прочие
 * ошибки вызова (P72: раз — список, потом отказ), и раньше суда деления: пропущенный вердикт не
 * тратит отказ деления (P220).
 */

/** Поля, которых у кандидата нет: извлечение требований, сверка, подтверждения, вердикт. */
const CANDIDATE_FOREIGN = ['extracted', 'requirementsReview', 'confirmations', 'fusion'] as const;

export function candidateIssuesOf(call: StepDoneCall): string[] {
  const issues: string[] = [];
  if (call.outcome === 'done' && (call.units?.length ?? 0) === 0)
    issues.push('fusion-candidate: a candidate plan names its units in step_done.units');
  for (const field of CANDIDATE_FOREIGN)
    if ((call as Record<string, unknown>)[field] !== undefined)
      issues.push(`fusion-candidate: field ${field} is not for a candidate plan; send units only`);
  return issues;
}

const labels = (c: FusionCandidates): FusionLabel[] => c.proposed.map((p) => p.label);

/**
 * Вердикт судьи над сданными кандидатами. Кандидатов нет — поля быть не должно (план идёт как
 * обычный). Есть — вердикт обязателен у каждого вызова, который сдаёт или частично сдаёт план
 * (`done`, `partial`), с кусками и без: иначе планы кандидатов пропали бы без следа (F-66, F-116).
 * `blocked` — судья не может идти дальше: вердикт ему не нужен (счётного отказа за его отсутствие
 * нет, F-254, F-266), строка не пишется (F-242); названный вердикт всё равно судится (F-228).
 * `pick` — куски байт в байт как у кандидата (иначе это слияние, и его надо
 * так и назвать), `merge` — хотя бы один сданный кандидат и свои куски, `own` — ни одного кандидата
 * и куски, не равные ничьим (F-255): совпавшие байт в байт — это `pick`.
 */
export function judgeIssuesOf(call: StepDoneCall, candidates: FusionCandidates): string[] {
  const fusion = call.fusion;
  const have = labels(candidates);
  if (have.length === 0)
    return fusion === undefined
      ? []
      : ['fusion-no-candidates: no candidate plan was proposed; drop the fusion field'];
  if (fusion === undefined)
    return call.outcome === 'blocked'
      ? []
      : [
          `fusion-verdict-missing: candidate plans ${have.join(', ')} are in your brief; name fusion.verdict (pick, merge or own) with reasons`,
        ];
  const issues: string[] = [];
  const from = fusion.from ?? [];
  const unknown = [...from, ...(fusion.picked ? [fusion.picked] : [])].filter(
    (l) => !have.includes(l),
  );
  if (unknown.length > 0)
    issues.push(
      `fusion-unknown-candidate: ${[...new Set(unknown)].join(', ')} proposed no plan; proposed: ${have.join(', ')}`,
    );
  // `pick` и `merge` — план, который судья отдаёт делению: без кусков вердикт записался бы
  // («слияние C1, C2»), а план не делился вовсе. `own` без кусков связен — свой план без деления.
  const noUnits = (call.units?.length ?? 0) === 0;
  const callHash = noUnits ? null : planHashOf(call.units ?? []);
  const same = candidates.proposed.filter((p) => p.planHash === callHash).map((p) => p.label);
  if (noUnits && fusion.verdict !== 'own')
    issues.push(
      `fusion-${fusion.verdict}-units: ${fusion.verdict} sends the resulting units in step_done.units`,
    );
  if (fusion.verdict === 'pick') {
    if (!fusion.picked) issues.push('fusion-pick-unnamed: pick names fusion.picked');
    else if (have.includes(fusion.picked) && !noUnits) {
      const cand = candidates.proposed.find((p) => p.label === fusion.picked)!;
      if (planHashOf(call.units ?? []) !== cand.planHash)
        issues.push(
          `fusion-pick-differs: your units differ from ${fusion.picked}'s; send its units unchanged or answer merge`,
        );
    }
    if (from.some((l) => l !== fusion.picked))
      issues.push('fusion-pick-from: pick takes one candidate; several are a merge');
  } else if (fusion.verdict === 'merge') {
    if (fusion.picked) issues.push('fusion-merge-picked: merge names fusion.from, not picked');
    if (from.length === 0)
      issues.push('fusion-merge-from: merge names the candidates it takes from');
    else if (new Set(from).size !== from.length)
      issues.push('fusion-merge-from: merge names each candidate once');
    else if (!noUnits) {
      // Куски байт в байт как у кандидата — `pick` под другим именем (F-229, F-255): слияние из
      // одного кандидата с его же кусками, из другого или из нескольких, из которых не все дали
      // эти куски. Все названные кандидаты дали одно и то же — слиянию нечего выбирать, оно честно.
      if (from.length === 1 && same.includes(from[0]!))
        issues.push(
          `fusion-merge-one: merge of ${from[0]} alone with its units unchanged is a pick; answer pick`,
        );
      else if (same.length > 0 && !from.every((l) => same.includes(l)))
        issues.push(identical('merge', same));
    }
  } else {
    if (fusion.picked || from.length > 0)
      issues.push('fusion-own-from: own takes no candidate; name none');
    if (same.length > 0) issues.push(identical('own', same));
  }
  return issues;
}

/** Отказ: куски вердикта `verdict` совпали байт в байт с планом кандидата — это `pick`. */
const identical = (verdict: 'merge' | 'own', same: FusionLabel[]): string =>
  `fusion-${verdict}-identical: your units are byte-identical to ${same.join(', ')}'s plan, which is a pick; answer pick`;

/** Строка `fusion.judged` принятого вердикта. */
export function fusionJudgedOf(
  judgeStepId: string,
  fusion: NonNullable<StepDoneCall['fusion']>,
  candidates: FusionCandidates,
): JournalDataV1['fusion.judged'] {
  const picked = fusion.verdict === 'pick' ? (fusion.picked ?? null) : null;
  return {
    judgeStepId,
    verdict: fusion.verdict,
    picked,
    from: fusion.verdict === 'merge' ? [...(fusion.from ?? [])] : picked ? [picked] : [],
    reasons: [...fusion.reasons],
    candidates: candidates.proposed.map((p) => ({
      label: p.label,
      stepId: p.stepId,
      adapter: p.adapter,
      route: p.route,
      model: p.model,
      planHash: p.planHash,
      units: p.units.length,
    })),
    failed: candidates.failed.map((f) => ({
      label: f.label,
      stepId: f.stepId,
      reason: f.reason.slice(0, 2000),
    })),
  };
}
