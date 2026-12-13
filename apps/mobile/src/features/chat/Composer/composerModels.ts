import type { ModelInfo } from '@agentdeck/contracts';
import { newestPerFamily } from '@agentdeck/contracts/model-picks';

/** Чипов модели не больше этого: ряд на телефоне иначе занимает весь экран. */
const MAX_CHIPS = 8;

/**
 * Модели-чипы композера: та же выборка, что у панели (`newestPerFamily` —
 * свежая модель семейства, выбранная остаётся), не больше восьми. Выбранная
 * модель за пределом восьми дописывается в конец — иначе ни один чип не горит,
 * и выбор не видно.
 */
export function composerModels(models: readonly ModelInfo[], selected: string): ModelInfo[] {
  const picks = newestPerFamily(models, selected);
  const shown = picks.slice(0, MAX_CHIPS);
  const chosen = picks.find((model) => model.id === selected);
  if (chosen && !shown.includes(chosen)) shown.push(chosen);
  return shown;
}
