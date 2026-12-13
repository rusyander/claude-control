import { beforeAll, describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ConfigWidening } from '@agentdeck/contracts/core/config';
import { i18n } from '@shared/config/i18n';
import { clearToasts, getToasts } from '@shared/lib/toast';
import { ConfigWarnings } from './ConfigWarnings';
import { announceWidening } from './announceWidening';
import { CONFIG_SECTION_IDS } from './sectionLabel';

/**
 * Строки расширения называет само ядро (`bootstrap/core-config/widen.ts`); панель ничего в них не
 * сопоставляет и не отбрасывает по виду — каждая видна дословно под своим разделом. Закреплены виды
 * записи ведущего: делегирование по классам, `implement`, нижний класс роли, область `project:machine`.
 */
beforeAll(async () => {
  await i18n.changeLanguage('ru');
});

const escaped = (text: string): string => text.replace(/&/g, '&amp;').replace(/>/g, '&gt;');

const LEAD_KINDS: ConfigWidening[] = [
  { section: 'lead', detail: 'machine delegation off -> on' },
  { section: 'lead', detail: 'machine delegation allow codex|corp-line|gpt-5 work' },
  { section: 'lead', detail: 'machine delegation class codex|corp-line|gpt-5 unknown -> top' },
  { section: 'lead', detail: 'C:/work/app delegation implement off -> on' },
  { section: 'lead', detail: 'machine delegation floor plan top -> none' },
  { section: 'lead', detail: 'project:machine delegation off -> on' },
  { section: 'lead', detail: 'machine fusion off -> on' },
];

describe('ConfigWarnings: виды предупреждений записи ведущего', () => {
  it.each(LEAD_KINDS)('$detail — видна дословно под разделом lead', (warning) => {
    const html = renderToStaticMarkup(<ConfigWarnings warnings={[warning]} />);
    expect(html).toContain('data-config-widened="lead"');
    expect(html).toContain(
      escaped(`Запись расширила настройку (ведение задачи): ${warning.detail}`),
    );
  });

  it('все виды в одном ответе — каждая строка отдельно, ни одна не потеряна', () => {
    const html = renderToStaticMarkup(<ConfigWarnings warnings={LEAD_KINDS} />);
    expect(html.split('data-config-widened="lead"')).toHaveLength(LEAD_KINDS.length + 1);
    for (const { detail } of LEAD_KINDS) expect(html).toContain(escaped(detail));
  });

  it('нет предупреждений — ничего не рисуется', () => {
    expect(renderToStaticMarkup(<ConfigWarnings warnings={[]} />)).toBe('');
    expect(renderToStaticMarkup(<ConfigWarnings warnings={undefined} />)).toBe('');
  });
});

describe('ConfigWarnings: раздел назван словами, не id', () => {
  it.each(['ru', 'en'])(
    '%s: каждый известный раздел — своя подпись, id в скобках нет',
    async (lng) => {
      await i18n.changeLanguage(lng);
      const labels = new Set<string>();
      for (const id of CONFIG_SECTION_IDS) {
        const html = renderToStaticMarkup(
          <ConfigWarnings warnings={[{ section: id, detail: 'd' }]} />,
        );
        const label = /\(([^)]*)\):/.exec(html)?.[1];
        expect(label, id).toBeTruthy();
        // Подпись — слова, а не ключ i18n; по-русски — и не сам id (английское слово бывает равно id).
        expect(label, id).not.toContain('coreLaunch.');
        if (lng === 'ru') expect(label, id).not.toBe(id);
        labels.add(label!);
      }
      expect(labels.size).toBe(CONFIG_SECTION_IDS.length);
      await i18n.changeLanguage('ru');
    },
  );

  it('раздел, которого нет в списке, показан своим id', () => {
    const html = renderToStaticMarkup(
      <ConfigWarnings warnings={[{ section: 'futureSection', detail: 'd' }]} />,
    );
    expect(html).toContain('(futureSection): d');
  });

  it('тост расширения называет раздел словами и держит детали дословно', () => {
    clearToasts();
    announceWidening({ warnings: [{ section: 'economy', detail: 'окно поднято' }] });
    expect(getToasts().map((item) => item.message)).toEqual([
      'Запись расширила настройку (экономия): окно поднято',
    ]);
    clearToasts();
    announceWidening({ warnings: [{ section: 'nope', detail: 'x' }] });
    expect(getToasts().map((item) => item.message)).toEqual([
      'Запись расширила настройку (nope): x',
    ]);
    clearToasts();
    announceWidening({ warnings: [] });
    announceWidening(undefined);
    expect(getToasts()).toEqual([]);
  });
});
