import { beforeAll, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ConfigView } from '@agentdeck/contracts/core/config';
import type { McpOffersReply } from '@agentdeck/contracts/core/panel-api';
import { i18n } from '@shared/config/i18n';
import {
  WIDENED_SAVE,
  expectInlineWidening,
  expectNoInlineWidening,
} from '@shared/ui/config-warnings/configWarnings.testkit';

/**
 * Запись выбора MCP, чей ответ ядра назвал расширение настройки, показывает его строкой под
 * кнопкой «Сохранить выбор». Сеть — граница: предложения, настройка и запись подменены; сама
 * карточка и общая строка `ConfigWarnings` настоящие.
 */
const OFFERS: McpOffersReply = {
  kinds: [{ kind: 'work', takesHuman: true, allByDefault: false }],
  clis: [
    {
      cli: 'claude',
      servers: [{ id: 'probe', scope: 'user', file: 'a', transport: 'stdio' }],
      unread: [],
    },
  ],
  noReader: [],
};
const CONFIG = {
  doc: { cliPaths: {}, mcpPicks: { work: [] } },
  digest: 'd'.repeat(64),
  drift: null,
  issues: [],
} as unknown as ConfigView;
let saved: { warnings?: readonly { section: string; detail: string }[] } | undefined;
vi.mock('../../api/mcpPicksApi', () => ({
  useMcpOffers: () => ({ data: OFFERS, isLoading: false, isError: false }),
  useSavePicks: () => ({
    data: saved,
    isSuccess: saved !== undefined,
    isPending: false,
    isError: false,
    reset: vi.fn(),
    mutate: vi.fn(),
  }),
}));
vi.mock('../../api/launchApi', () => ({
  useCoreConfig: () => ({ data: CONFIG, isLoading: false, isError: false }),
}));

const { McpPicksCard } = await import('./McpPicksCard');

beforeAll(async () => {
  await i18n.changeLanguage('ru');
});

describe('McpPicksCard: расширение настройки под кнопкой', () => {
  it('ответ записи с расширением — строка с разделом и словами ядра, один раз', () => {
    saved = WIDENED_SAVE;
    expectInlineWidening(renderToStaticMarkup(<McpPicksCard />));
  });

  it('запись без расширения или ещё не было — строки нет', () => {
    saved = { warnings: [] };
    const html = renderToStaticMarkup(<McpPicksCard />);
    expectNoInlineWidening(html);
    expect(html).toContain('data-mcp-picks-saved');
    saved = undefined;
    expectNoInlineWidening(renderToStaticMarkup(<McpPicksCard />));
  });
});
