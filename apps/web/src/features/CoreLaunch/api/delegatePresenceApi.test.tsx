import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ConfigView } from '@agentdeck/contracts/core/config';
import { i18n } from '@shared/config/i18n';
import { delegationWith, withDelegation } from '../model/leadSettings';
import { DelegationGrants } from '../ui/LeadSettingsCard/DelegationGrants';

/**
 * Наличие для строк делегирования берёт вид маршрута из реестра ядра (`routeKinds`), а не из начала
 * id: у маршрута реестра `corp-line` (вид `api-key`) начала-вида нет, и платный маршрут без этого
 * считался бы живым. Хук настоящий; подменены сетевые запросы (маршруты ядра, детект CLI).
 */

vi.mock('@entities/Provider', () => ({
  useProviderDetect: () => ({ data: { detected: true }, isError: false }),
  installedProviders: () => [{ id: 'claude' }, { id: 'qwen' }],
}));
vi.mock('@tanstack/react-query', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-query')>()),
  useQuery: () => ({
    data: {
      routes: [
        { id: 'corp-line', kind: 'api-key' },
        { id: 'local:own', kind: 'local' },
      ],
      defaultAdapter: 'claude',
    },
    isError: false,
  }),
}));

const { useDelegatePresence } = await import('./delegatePresenceApi');

const VIEW: ConfigView = { doc: {}, digest: 'd'.repeat(64), drift: null, issues: [] };
const ON = withDelegation({}, delegationWith(VIEW, '', {}).delegation, true);

function Card({ route }: { route: string }) {
  const presence = useDelegatePresence();
  const patch = {
    ...ON,
    delegation: {
      ...ON.delegation!,
      allow: [{ adapter: 'claude', route, roles: ['mechanical' as const] }],
    },
  };
  return (
    <DelegationGrants
      delegation={delegationWith(VIEW, '', patch).delegation}
      patch={patch}
      disabled={false}
      presence={presence}
      t={i18n.t}
      onPatch={() => {}}
    />
  );
}

describe('delegation presence: the kind of a registry route', () => {
  it('a registry route `corp-line` of kind api-key is named a paid route on the card', async () => {
    await i18n.changeLanguage('ru');
    const out = renderToStaticMarkup(<Card route="corp-line" />);
    expect(out).toContain('data-lead-grant-dropped');
    expect(out).toContain('платный маршрут');
  });

  it('a registry route of kind local is not named paid', async () => {
    await i18n.changeLanguage('ru');
    expect(renderToStaticMarkup(<Card route="local:own" />)).not.toContain('платный маршрут');
  });
});
