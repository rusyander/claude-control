import { CONNECTION_KINDS } from '@agentdeck/contracts/integration-connections';
import type { AppState } from './app-store.types.ts';

/**
 * Импорт снимка не стирает дополнительные подключения этой машины (P207, умолчание 14 плана).
 *
 * Снимок старой версии (или с машины, где второго сайта нет) у вида не несёт поля `extra` вовсе —
 * это «не знаю», а не «удалить»: ключи дополнительных подключений лежат в хранилище секретов
 * здешней машины, и без записи `extra` они осиротели бы. Пустой массив `[]` в снимке — явное
 * «подключений нет», его импорт честно применяет.
 */
export function keepLocalConnectionExtras(local: AppState, raw: unknown, next: AppState): void {
  const imported = integrationsOf(raw);
  for (const kind of CONNECTION_KINDS) {
    const site = imported?.[kind];
    if (isObj(site) && site.extra !== undefined) continue;
    const own = local.settings?.integrations?.[kind]?.extra;
    if (!own || own.length === 0) continue;
    const target = next.settings.integrations[kind];
    // Вид — объединение двух форм (Atlassian | форж), extra своего вида ложится на свой вид.
    (target as { extra?: unknown[] }).extra = structuredClone(own);
  }
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function integrationsOf(raw: unknown): Record<string, unknown> | undefined {
  if (!isObj(raw) || !isObj(raw.settings)) return undefined;
  const integrations = raw.settings.integrations;
  return isObj(integrations) ? integrations : undefined;
}
