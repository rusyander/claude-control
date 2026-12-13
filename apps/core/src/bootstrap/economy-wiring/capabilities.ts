import type { CapabilityFacts } from '@agentdeck/contracts/core/capability';
import type { AdapterRegistry } from '../../adapters/index.ts';

/**
 * Факты способности по id переходника (этап 18, §3.2) — одна запись на загрузку, из классов,
 * которые каждый переходник построил сам по фактам запуска своего CLI (P108: пакет фактов читают
 * только переходники своего CLI). Суд `tier` и разрешитель класса (`economy/capability`) получают
 * их данными. Переходник без классов в записи отсутствует — для суда всё на нём `unknown`.
 */
export function capabilitiesOf(
  adapters: Pick<AdapterRegistry, 'all'>,
): Readonly<Record<string, CapabilityFacts>> {
  const out: Record<string, CapabilityFacts> = {};
  for (const adapter of adapters.all())
    if (adapter.capability) out[adapter.id] = adapter.capability;
  return out;
}
