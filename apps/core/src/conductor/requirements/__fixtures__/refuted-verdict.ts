import { decideRequirements } from '../decide.ts';

/**
 * Данные строки `requirement.verdict`, какую пишет настоящий судья: ревью опровергло требование
 * (`confirmations[]`, вердикт `refuted`) — `decideRequirements` даёт `open`, пустые `evidence` и
 * причину «refuted by review <шаг>: <текст>». Руками собранная строка с доказательством такой формы
 * не бывает, и тест на ней зелёный там, где настоящий путь сломан (rr-l-01, R6).
 */
export function refutedVerdictData(
  requirementId: string,
  ordinal: number,
  reviewStepId: string,
  reason: string,
): {
  requirementId: string;
  verdict: 'open';
  evidence: string[];
  reason: string;
  decisionSeq: number;
} {
  const decision = decideRequirements({
    requirements: [
      { id: requirementId, ordinal, text: `r${ordinal}`, source: 'request', stepId: null, seq: 1 },
    ],
    waivers: [],
    claims: [
      {
        seq: 2,
        stepId: reviewStepId,
        stepKind: 'review',
        claim: {
          stepId: reviewStepId,
          outcome: 'done',
          requirements: [],
          summary: 's',
          confirmations: [
            { target: { kind: 'requirement', id: requirementId }, verdict: 'refuted', reason },
          ],
        },
      },
    ],
    derived: [],
    reviews: [],
    evidence: {},
  });
  const judged = decision.requirements[0]!;
  if (judged.verdict !== 'open') throw new Error(`fixture: expected open, got ${judged.verdict}`);
  return {
    requirementId,
    verdict: 'open',
    evidence: judged.evidence,
    reason: judged.reason,
    decisionSeq: 2,
  };
}
