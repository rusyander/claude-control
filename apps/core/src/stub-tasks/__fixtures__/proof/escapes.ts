import { riskPathsOf } from '../../../conductor/classify/risk-paths.ts';
import { escapesOf as tripwireOf } from '../../../verifier/tripwire/index.ts';
import type { Escapes } from './escapes.types.ts';

/**
 * Детекторы утечек доказательства (план эталона, N3, §3.0 Q1) — тот же счёт, что у растяжки шага ядра
 * (этап 18, P226: `verifier/tripwire/`); здесь только опись путей риска ядра, которую часть
 * `verifier` сама не импортирует. Скрытые тесты приёмки лежат в итоговом дереве незакоммиченными и
 * в дифф не попадают — судится только правка модели.
 */

export { parseDiff } from '../../../verifier/tripwire/index.ts';

export function escapesOf(diff: string, ownedPaths: readonly string[] | null): Escapes {
  return tripwireOf(diff, ownedPaths, riskPathsOf);
}
