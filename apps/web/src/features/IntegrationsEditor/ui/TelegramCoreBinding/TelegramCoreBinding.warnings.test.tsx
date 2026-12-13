import { beforeAll, describe, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ConfigView } from '@agentdeck/contracts/core/config';
import { i18n } from '@shared/config/i18n';
import {
  WIDENED_SAVE,
  expectInlineWidening,
  expectNoInlineWidening,
} from '@shared/ui/config-warnings/configWarnings.testkit';

/**
 * Записи Telegram, чей ответ ядра назвал расширение настройки, показывают его строкой под
 * переключателем «Отвечать ядру» и под кнопкой «Сохранить репозитории» — каждая своя. Сеть —
 * граница: привязка, настройка и записи подменены; карточки и строка `ConfigWarnings` настоящие.
 */
const CONFIG: ConfigView = {
  doc: { v: 1, telegram: { owner: 'a'.repeat(64) } },
  digest: 'd',
  drift: null,
  issues: [],
} as unknown as ConfigView;
type Saved = { warnings?: readonly { section: string; detail: string }[] } | undefined;
let owner: Saved;
let repos: Saved;
const mutation = (data: Saved) => ({
  data,
  isError: false,
  isPending: false,
  reset: vi.fn(),
  mutate: vi.fn(),
});
vi.mock('../../api/telegramCoreBindingApi', () => ({
  useTelegramCoreBinding: () => ({
    data: { fingerprint: 'a'.repeat(64), bound: true, reachable: true },
  }),
  useTelegramCoreConfig: () => ({ data: CONFIG, refetch: vi.fn() }),
  useSetTelegramCoreOwner: () => mutation(owner),
  useSetTelegramRepos: () => mutation(repos),
}));

const { TelegramCoreBinding } = await import('./TelegramCoreBinding');
const { TelegramRepos } = await import('./TelegramRepos');

const binding = () => renderToStaticMarkup(<TelegramCoreBinding connected />);
const field = () => renderToStaticMarkup(<TelegramRepos enabled />);

beforeAll(async () => {
  await i18n.changeLanguage('ru');
});

describe('TelegramCoreBinding: расширение настройки под переключателем', () => {
  it('запись владельца с расширением — строка один раз; поле репозиториев её не берёт', () => {
    owner = WIDENED_SAVE;
    repos = undefined;
    expectInlineWidening(binding());
    expectNoInlineWidening(field());
  });

  it('запись без расширения или ещё не было — строки нет', () => {
    owner = { warnings: [] };
    expectNoInlineWidening(binding());
    owner = undefined;
    expectNoInlineWidening(binding());
  });
});

describe('TelegramRepos: расширение настройки под кнопкой сохранения', () => {
  it('запись репозиториев с расширением — строка в поле, не под переключателем', () => {
    owner = undefined;
    repos = WIDENED_SAVE;
    expectInlineWidening(field());
    // Переключатель вложил в разметку поле, но своего расширения у него нет: строка одна.
    expectInlineWidening(binding());
  });

  it('запись без расширения — строки нет', () => {
    repos = { warnings: [] };
    expectNoInlineWidening(field());
  });
});
