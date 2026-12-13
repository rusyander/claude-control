import { beforeAll, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ConfigView } from '@agentdeck/contracts/core/config';
import { i18n } from '@shared/config/i18n';

/**
 * Запись ведения, чей ответ ядра назвал расширение настройки (делегирование, класс, нижний класс
 * роли, слияние), показывает его строкой под кнопкой «Сохранить» карточки — раздел словами, детали
 * дословно от ядра. Сеть — граница: настройка и запись подменены; сама карточка и общая строка
 * `ConfigWarnings` настоящие.
 */
const VIEW: ConfigView = { doc: {}, digest: 'd'.repeat(64), drift: null, issues: [] };
type Saved = {
  warnings: readonly { section: string; detail: string }[];
} | null;
let saved: Saved = null;
let pending = false;
vi.mock('../../api/launchApi', () => ({
  useCoreConfig: () => ({ data: VIEW, isLoading: false, isError: false }),
}));
vi.mock('../../api/leadSettingsApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/leadSettingsApi')>()),
  useSaveLead: () => ({
    data: saved ?? undefined,
    isSuccess: saved !== null && !pending,
    isPending: pending,
    isError: false,
    mutate: vi.fn(),
  }),
}));

const { LeadSettingsCard } = await import('./LeadSettingsCard');

const render = (): string =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <LeadSettingsCard scope="" onScope={() => undefined} seen={[]} />
    </QueryClientProvider>,
  );

beforeAll(async () => {
  await i18n.changeLanguage('ru');
});

describe('LeadSettingsCard: расширение настройки под кнопкой сохранения', () => {
  it('ответ записи с расширениями — каждая строка под кнопкой, раздел словами', () => {
    pending = false;
    saved = {
      warnings: [
        { section: 'lead', detail: 'machine delegation class codex|corp|m unknown -> top' },
        { section: 'lead', detail: 'machine delegation implement off -> on' },
      ],
    };
    const html = render();
    expect(html.split('data-config-widened="lead"')).toHaveLength(3);
    expect(html).toContain('Запись расширила настройку (ведение задачи): machine delegation class');
    expect(html).toContain('machine delegation implement off -&gt; on');
    // Строка стоит после кнопки «Сохранить», а не до неё.
    expect(html.indexOf('data-config-widened')).toBeGreaterThan(html.indexOf('data-lead-save'));
  });

  it('запись без расширения, идущая запись или её отсутствие — строк нет', () => {
    saved = { warnings: [] };
    expect(render()).not.toContain('data-config-widened');
    saved = { warnings: [{ section: 'lead', detail: 'x' }] };
    pending = true;
    expect(render()).not.toContain('data-config-widened');
    pending = false;
    saved = null;
    expect(render()).not.toContain('data-config-widened');
  });
});
