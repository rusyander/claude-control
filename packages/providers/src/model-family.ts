import type { CapabilityClass } from './types.ts';

/**
 * Шаблоны одного семейства по границам звена имени (`-`): само имя, имя в начале, в конце и в
 * середине. Подстрочный `*sol*` принял бы «solar» и «gpt-isolation», а `*pro*` — «improved» и
 * «gemini-prod-x»: закрытый набор отнёс бы выдуманное имя к классу семейства (F-419, F-420).
 */
export const family = (name: string, capability: CapabilityClass) =>
  [name, `${name}-*`, `*-${name}`, `*-${name}-*`].map((pattern) => ({ pattern, capability }));
