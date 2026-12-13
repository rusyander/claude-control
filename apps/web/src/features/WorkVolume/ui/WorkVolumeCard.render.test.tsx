import { beforeAll, describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ConfigView } from '@agentdeck/contracts/core/config';
import { workVolumeStatusOf, type CoreWorkVolumeReply } from '@agentdeck/contracts/work-volume';
import { i18n } from '@shared/config/i18n';
import { queryKeys } from '@shared/api/query-keys';
import { WorkVolumeCard } from './WorkVolumeCard';

/**
 * Карточка «Рабочий том»: сводка сервера и настройка ядра лежат в кеше под теми ключами, которыми их
 * спрашивают настоящие хуки; сама карточка не подменяется.
 */

const GiB = 2 ** 30;
const CONFIG: ConfigView = { doc: { v: 1 }, digest: 'd', drift: null, issues: [] };

type Applicable = Extract<CoreWorkVolumeReply, { applicable: true }>;

function reply(over: Partial<Applicable>): Applicable {
  return {
    applicable: true,
    setting: { state: 'off' },
    volume: null,
    floorBytes: null,
    verdict: null,
    ...over,
  };
}

const ON = { state: 'on' as const, root: 'V:\\wt', copies: true, temp: true };
const FACTS = {
  fs: 'ReFS',
  label: 'agentdeck-dev',
  freeBytes: 60 * GiB,
  sizeBytes: 85 * GiB,
  health: 'Healthy',
};

function render(
  status: ReturnType<typeof workVolumeStatusOf>,
  config: ConfigView | null = CONFIG,
): string {
  const client = new QueryClient();
  client.setQueryData(queryKeys.workVolume, status);
  if (config) client.setQueryData(queryKeys.core.config, config);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <WorkVolumeCard />
    </QueryClientProvider>,
  );
}

beforeAll(async () => {
  await i18n.changeLanguage('ru');
});

describe('WorkVolumeCard', () => {
  it('off: «Выключен», toggle off and enabled, the why-text open with Defender and the measurements, setup offered', () => {
    const html = render(workVolumeStatusOf(reply({})));
    expect(html).toContain('data-work-volume="off"');
    expect(html).toContain('Выключен');
    expect(html).toMatch(/role="switch"[^>]*aria-checked="false"/);
    expect(html).not.toMatch(/role="switch"[^>]*disabled/);
    expect(html).toMatch(/<details[^>]*open=""[^>]*data-work-volume-why/);
    expect(html).toContain('режиме производительности');
    expect(html).toContain('19,1 → 10,8 с');
    expect(html).toContain('всех десяти CLI');
    expect(html).toContain('data-work-volume-setup');
    expect(html).toContain('Format-Volume');
    expect(html).not.toContain('data-work-volume-facts');
  });

  it('ready: «Работает», toggle on, facts row with ФС, метка, свободно and the unverified trust, no setup', () => {
    const html = render(
      workVolumeStatusOf(
        reply({ setting: ON, volume: FACTS, floorBytes: 4.25 * GiB, verdict: { ok: true } }),
      ),
    );
    expect(html).toContain('Работает');
    expect(html).toMatch(/role="switch"[^>]*aria-checked="true"/);
    expect(html).toContain('ReFS');
    expect(html).toContain('agentdeck-dev');
    expect(html).toContain('60 ГБ из 85 ГБ');
    expect(html).toContain('4,3 ГБ');
    expect(html).toContain('не проверено без прав администратора');
    expect(html).not.toContain('data-work-volume-setup');
    expect(html).not.toMatch(/<details[^>]*open=""[^>]*data-work-volume-why/);
  });

  it('fallback: the banner names the core reason and the setup opens', () => {
    const html = render(
      workVolumeStatusOf(
        reply({ setting: ON, verdict: { ok: false, reason: 'root does not exist' } }),
      ),
    );
    expect(html).toContain('Включён, но не используется');
    expect(html).toContain('Том не используется — всё идёт на прежние места');
    expect(html).toContain('Причина: root does not exist');
    expect(html).toMatch(/<details[^>]*open=""[^>]*data-work-volume-setup/);
  });

  it('core down: the toggle is disabled and the card says why', () => {
    const html = render(workVolumeStatusOf({ down: 'core is not running' }), null);
    expect(html).toContain('Ядро задач не отвечает');
    expect(html).toContain('Причина: core is not running');
    expect(html).toMatch(/role="switch"[^>]*disabled/);
  });

  it('not needed (not Windows): one line why, no toggle, no setup, no why-block', () => {
    const html = render(workVolumeStatusOf({ applicable: false }), null);
    expect(html).toContain('data-work-volume="not-needed"');
    expect(html).toContain('На этой системе настройка не нужна');
    expect(html).toContain('не проверяет каждый открытый файл');
    expect(html).not.toContain('role="switch"');
    expect(html).not.toContain('data-work-volume-setup');
    expect(html).not.toContain('data-work-volume-why');
  });
});
