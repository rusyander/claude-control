import { LOWERING_DEFAULT } from '@agentdeck/contracts/core/lead';
import { loweringFor, loweringOf } from '../../../economy/learned/index.ts';
import type { RunEconomy } from '../run.types.ts';

/**
 * Стенд без жребия пробы понижения. В пробе холодного ключа (R0/R1, профиль не «Максимум качества»)
 * ~10 % единиц понижаются на ступень по хешу случайных идентификаторов задачи и единицы: тест, чей
 * вердикт читает модель или причины строки `tier`, краснел раз в десять-двадцать прогонов, без
 * подсказки в тесте. Здесь ответ ключа понижения идёт тем же путём, что в сборке (`loweringFor` над
 * выученным стенда, холодный ключ — над пустой историей), но обе случайные руки закрыты: у пробы
 * доля 0 (единица — на потолке), у `lowered-default` удержание 0 (единица всегда понижена; рука
 * удержания, 10 % по тому же хешу, иначе оставляла бы раз в десять прогонов единицу на потолке,
 * F-152). Путь договора (механика, полный договор) и заморозка растяжкой не тронуты — они
 * детерминированы и по ним тесты и написаны. Тест о самой пробе зовёт стенд с `probe: true`: там
 * жребий настоящий, а его исход тест закрепляет сам.
 */
export function withoutProbe(economy: RunEconomy): RunEconomy {
  const base = economy.routingEnv;
  if (!base) return economy;
  return {
    ...economy,
    routingEnv: (task) => {
      const env = base(task);
      const table = env.learned?.() ?? null;
      return {
        ...env,
        tier: {
          ...env.tier,
          learnedLowering: (q) => {
            const outcome = table
              ? loweringFor(table, q, LOWERING_DEFAULT)
              : loweringOf(q, [], LOWERING_DEFAULT);
            if (outcome.state === 'probing') return { ...outcome, probeShare: 0 };
            if (outcome.state === 'lowered-default') return { ...outcome, holdout: 0 };
            return outcome;
          },
        },
      };
    },
  };
}
