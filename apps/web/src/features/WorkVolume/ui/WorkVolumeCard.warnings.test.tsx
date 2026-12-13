import { beforeAll, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ConfigView } from '@agentdeck/contracts/core/config';
import { workVolumeStatusOf } from '@agentdeck/contracts/work-volume';
import { i18n } from '@shared/config/i18n';
import {
  WIDENED_SAVE,
  expectInlineWidening,
  expectNoInlineWidening,
} from '@shared/ui/config-warnings/configWarnings.testkit';

/**
 * Запись тома, чей ответ ядра назвал расширение настройки, показывает его строкой под
 * переключателем карточки. Сеть — граница: сводка, настройка и запись подменены; сама карточка и
 * общая строка `ConfigWarnings` настоящие.
 */
const CONFIG: ConfigView = { doc: { v: 1 }, digest: 'd', drift: null, issues: [] };
const status = workVolumeStatusOf({
  applicable: true,
  setting: { state: 'on', root: 'V:\\wt', copies: true, temp: true },
  volume: { fs: 'ReFS', label: 'dev', freeBytes: 2 ** 30, sizeBytes: 2 ** 31, health: 'Healthy' },
  floorBytes: null,
  verdict: null,
});
let saved: { warnings?: readonly { section: string; detail: string }[] } | undefined;
vi.mock('../api/workVolumeApi', () => ({
  useWorkVolumeStatus: () => ({ data: status, isError: false }),
  useCoreConfigView: () => ({ data: CONFIG }),
  useSaveWorkVolume: () => ({ data: saved, isPending: false, mutate: vi.fn() }),
}));

const { WorkVolumeCard } = await import('./WorkVolumeCard');

beforeAll(async () => {
  await i18n.changeLanguage('ru');
});

describe('WorkVolumeCard: расширение настройки под переключателем', () => {
  it('ответ записи с расширением — строка с разделом и словами ядра, один раз', () => {
    saved = WIDENED_SAVE;
    expectInlineWidening(renderToStaticMarkup(<WorkVolumeCard />));
  });

  it('запись без расширения или ещё не было — строки нет', () => {
    saved = { warnings: [] };
    expectNoInlineWidening(renderToStaticMarkup(<WorkVolumeCard />));
    saved = undefined;
    expect(renderToStaticMarkup(<WorkVolumeCard />)).not.toContain('data-config-widened');
  });
});
