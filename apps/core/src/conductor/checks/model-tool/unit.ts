import type { CheckAnswer } from '@agentdeck/contracts/core/records';
import { maskSink } from '../../../context/sinks/index.ts';
import { registryChecksLine } from '../request/refusals.ts';
import type { Mask, ModelCheckVerdict, UnitBody } from './types.ts';

/** Ответ входа одной единицы — в строку ответа модели (причина без пути файла, класс вердикта назван). */

/** Класс вердикта и названная причина вместе: одно «env» модели ничего не подсказывает. */
function ranReason(answer: Extract<CheckAnswer, { kind: 'ran' }>): string | null {
  if (!('reason' in answer.verdict)) return answer.note ?? null;
  return answer.note ? `${answer.verdict.reason}: ${answer.note}` : answer.verdict.reason;
}

export function unitOf(
  unit: string,
  answer: CheckAnswer,
  registryChecks: readonly string[],
): UnitBody {
  switch (answer.kind) {
    case 'replay':
      return {
        unit,
        verdict: answer.verdict,
        reason: answer.header,
        recordId: answer.recordId,
        failing: [],
      };
    case 'ran': {
      const failing = answer.failing.map((f) => (f.file ? `${f.file} > ${f.name}` : f.name));
      // Зелёный без записи — не зелёный: доказательства нет, `step_done` его не примет (P44).
      if (answer.recordId === null && answer.verdict.kind.startsWith('pass'))
        return {
          unit,
          verdict: 'no-verdict',
          reason: `${answer.verdict.kind} not recorded: ${answer.note ?? 'store refused the write'}`,
          recordId: null,
          failing,
        };
      return {
        unit,
        verdict: answer.verdict.kind,
        reason: ranReason(answer),
        recordId: answer.recordId,
        failing,
      };
    }
    case 'absent':
      return {
        unit,
        verdict: 'fail',
        reason: `absent: not in the registry; ${registryChecksLine(registryChecks)}`,
        recordId: answer.recordId,
        failing: [],
      };
    case 'running':
    case 'leased':
      return {
        unit,
        verdict: 'running',
        reason: 'still running: call check again with the same arguments to join it',
        recordId: null,
        failing: [],
      };
    case 'defer':
      return {
        unit,
        verdict: 'deferred',
        reason: `${answer.until}: ${answer.reason}`,
        recordId: null,
        failing: [],
      };
    case 'refuse':
      return {
        unit,
        verdict: 'refused',
        reason: answer.unmet.map((u) => `${u.code} ${u.subject} → ${u.next}`).join('; '),
        recordId: null,
        failing: [],
      };
    case 'narrow':
      return {
        unit,
        verdict: 'narrowed',
        reason: `${answer.reason}; changed units: ${answer.units.join(', ') || 'none'}`,
        recordId: null,
        failing: [],
      };
  }
}

export const maskOf =
  (known: readonly string[] = []): Mask =>
  (text) =>
    maskSink(text, 'excerpt', known).text;

/**
 * Выдержка — выход к модели (P61, 03 §Context «check excerpts»): причина и имена падений несут
 * вывод проверки, где бывает ключ из окружения. Маска — на каждом поле ДО склейки и среза в 4000:
 * срез посреди ключа оставил бы хвост, который детектор уже не узнает.
 */
export function maskedUnit(unit: UnitBody, mask: Mask): UnitBody {
  return {
    ...unit,
    reason: unit.reason === null ? null : mask(unit.reason),
    failing: unit.failing.map(mask),
  };
}

/** Худший вердикт решает: красный > без вердикта > идёт > отложено/отказ/сужено > зелёный. */
export const RANK: Record<ModelCheckVerdict, number> = {
  fail: 7,
  'no-verdict': 6,
  running: 5,
  refused: 4,
  deferred: 3,
  narrowed: 2,
  'pass-flaky': 1,
  pass: 0,
};
