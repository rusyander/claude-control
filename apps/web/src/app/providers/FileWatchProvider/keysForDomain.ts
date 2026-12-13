import { DOMAIN_KEYS } from '@shared/api/query-keys';
import { integrationKeys } from '@entities/Integration';

/**
 * Какие ключи кэша сбросить по домену потока изменений. `settings` — кроме самих настроек (их
 * перечитывает `refreshSettingsFromServer`, применяя язык, тему и провайдера) ещё и список
 * подключений систем (P207): сервер шлёт этот домен после правки, удаления и проверки подключения, и
 * полоса окна входящих в соседней вкладке без этого держала бы удалённое подключение до F5.
 */
export function keysForDomain(domain: string): readonly (readonly string[])[] {
  if (domain === 'settings') return [integrationKeys.connections];
  return DOMAIN_KEYS[domain] ?? [];
}
