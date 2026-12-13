import { describe, it, expect } from 'vitest';
import { integrationKeys } from '@entities/Integration';
import { DOMAIN_KEYS } from '@shared/api/query-keys';
import { keysForDomain } from './keysForDomain';
import { shouldReconnectOnWake } from './shouldReconnectOnWake';

describe('keysForDomain — what a change-stream domain resets', () => {
  it('settings resets the connections list (P207): a connection removed in another tab leaves the inbox strip', () => {
    expect(keysForDomain('settings')).toContainEqual(integrationKeys.connections);
  });

  it('file domains keep their own keys; an unknown domain resets nothing', () => {
    expect(keysForDomain('rules')).toBe(DOMAIN_KEYS.rules);
    expect(keysForDomain('nope')).toEqual([]);
  });
});

/**
 * Возвращение к вкладке.
 *
 * Регрессия, ради которой написано: поток изменений пересоздавался на КАЖДЫЙ
 * `visibilitychange`, а его `onopen` считал это переподключением и перечитывал
 * все разделы разом — Alt-Tab туда-обратно стоил панели полной перезагрузки
 * данных, да ещё и лишнего соединения из шести, что браузер даёт на источник.
 */
describe('shouldReconnectOnWake — пересоздавать ли поток изменений', () => {
  it('короткое переключение окна — поток живой, не трогаем', () => {
    expect(shouldReconnectOnWake({ awayMs: 1200, closed: false })).toBe(false);
  });

  it('долгое отсутствие (сон машины, спящая вкладка) — переподключаемся', () => {
    expect(shouldReconnectOnWake({ awayMs: 5 * 60_000, closed: false })).toBe(true);
  });

  it('поток закрыт — переподключаемся, сколько бы нас ни не было', () => {
    expect(shouldReconnectOnWake({ awayMs: 0, closed: true })).toBe(true);
  });
});
