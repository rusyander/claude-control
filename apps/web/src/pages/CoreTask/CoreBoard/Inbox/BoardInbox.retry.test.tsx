import { beforeAll, describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { i18n } from '@shared/config/i18n';
import { BoardInbox } from './BoardInbox';
import type { useInboxConfig } from './inboxApi';

/**
 * F-385: перезапрос ошибочной настройки раз в 10 с переводит запрос в «pending» без данных и
 * стирает ошибку; строка над доской остаётся красной («читаю ещё раз»), а не мигает серым
 * «Читаю…». Первое чтение (ошибок не было) по-прежнему серое «Читаю…».
 */
type Config = ReturnType<typeof useInboxConfig>;

const config = (more: Record<string, unknown>) =>
  ({
    data: undefined,
    error: null,
    isError: false,
    isPending: true,
    isLoading: true,
    errorUpdateCount: 0,
    ...more,
  }) as unknown as Config;

const html = (c: Config) =>
  renderToStaticMarkup(<BoardInbox config={c} dialog={null} onDialog={() => {}} />);

describe('F-385: the inbox bar while an errored settings read is retried', () => {
  beforeAll(async () => {
    await i18n.changeLanguage('ru');
  });

  it('the first read: grey «Читаю настройку ядра…»', () => {
    const out = html(config({}));
    expect(out).toContain('Читаю настройку ядра…');
    expect(out).not.toContain('читаю ещё раз');
  });

  it('a retry after an error: stays an error line, never the grey loading text', () => {
    const out = html(config({ errorUpdateCount: 1 }));
    expect(out).toContain('Настройка ядра не читается, читаю ещё раз…');
    expect(out).not.toContain('Читаю настройку ядра…');
  });
});
