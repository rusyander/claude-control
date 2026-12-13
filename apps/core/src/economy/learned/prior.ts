import type { CapabilityClass, DelegationDifficulty } from '@agentdeck/contracts/core/capability';
import type { FirstPassSample, SampleArm } from '@agentdeck/contracts/core/economy';
import type { LeadRole } from '@agentdeck/contracts/core/lead';
import { roleOfKey } from './derive.ts';
import type { LearnedTable } from './learned.types.ts';

/**
 * Пробы по рукам и совокупность класса способности (этап 18, §3.7). Кольцо подъёма потолка — только
 * рука `ceiling` (P223, ref B1): пониженная проба меряет ступень ниже, делегированная — чужой
 * маршрут; съешь их кольцо потолка — и потолок поднимался бы за чужие провалы.
 */

const armOf = (s: FirstPassSample): SampleArm => s.arm ?? 'ceiling';

export const armRing = (samples: readonly FirstPassSample[], arm: SampleArm): FirstPassSample[] =>
  samples.filter((s) => armOf(s) === arm);

export interface PriorQuery {
  project: string;
  role: LeadRole | null;
  capability: CapabilityClass;
  /** Нет — любой трудности. */
  difficulty?: DelegationDifficulty;
}

/**
 * Совокупность (проект, роль, класс способности, трудность) — априор холодного маршрута (P201):
 * пробы всех ключей проекта с той же ролью, чья модель того же класса (записанного или выведенного
 * из нынешней таблицы), любой руки — класс назван по модели, которая пробу дала. По времени.
 * Проба без класса (журнал до этапа 18 и вывода нет) в совокупность не входит.
 */
export function capabilityPriorOf(table: LearnedTable, q: PriorQuery): FirstPassSample[] {
  const out: FirstPassSample[] = [];
  for (const [id, samples] of Object.entries(table.firstPass ?? {})) {
    const key = table.firstPassKeys?.[id];
    if (!key || key.project !== q.project || roleOfKey(key) !== q.role) continue;
    for (const s of samples)
      if (
        s.capability === q.capability &&
        (q.difficulty === undefined || s.difficulty === q.difficulty)
      )
        out.push(s);
  }
  return out.sort((a, b) => a.at - b.at);
}
