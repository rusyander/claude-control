import { beforeAll, describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { EstimateReply } from '@agentdeck/contracts/core/estimate';
import { i18n } from '@shared/config/i18n';
import { EstimateFusion } from './EstimateFusion';

/**
 * Строка слияния планов на карточке оценки (этап 18, P229) настоящей разметкой: выключено — строки
 * нет; включено — планировщики, лишние сеансы с пределом минут, токены или «не оценены», локальные
 * без расхода окна и без истории — «цена неизвестна»; после плана — вердикт судьи с причинами.
 */

type FusionReply = NonNullable<NonNullable<EstimateReply['lead']>['fusion']>;

const QWEN = 'C1 qwen/local:own/qwen-coder';
const CODEX = 'C2 codex/cli-login:codex/*';

const reply = (more: Partial<FusionReply> = {}): FusionReply => ({
  enabled: true,
  planners: [QWEN, CODEX],
  slots: 2,
  classes: ['L', 'XL'],
  cost: { sessions: 2, tokens: null, unpriced: [CODEX], offline: [QWEN], minutesMax: 40 },
  ...more,
});

const html = (fusion: FusionReply) => renderToStaticMarkup(<EstimateFusion fusion={fusion} />);

describe('stage 18 P229 panel: the fusion estimate line', () => {
  beforeAll(async () => {
    await i18n.changeLanguage('ru');
  });

  it('off: no line', () => {
    expect(html(reply({ enabled: false }))).toBe('');
  });

  it('on: planners, sessions with the minute cap, offline and unpriced named, no history = not estimated', () => {
    const out = html(reply());
    expect(out).toContain('data-estimate-lead-fusion="2"');
    expect(out).toContain('Слияние планов');
    expect(out).toContain(`планировщики ${QWEN}, ${CODEX} — для задач классов L, XL`);
    expect(out).toContain('2 лишних сеанса плана, до 40 мин');
    expect(out).toContain('токены не оценены — истории нет');
    expect(out).toContain(`без расхода окна: ${QWEN}`);
    expect(out).toContain(`цена неизвестна: ${CODEX}`);
    expect(out).not.toContain('data-estimate-fusion-verdict');
  });

  it('F-101: the shape the core sends for a pinned task with no planner in the set (enabled false, pinned true) names «не будет»; off for the task stays silent', () => {
    const coreShape = reply({ enabled: false, pinned: true, planners: [], slots: 0, classes: [] });
    expect(html(coreShape)).toContain('data-estimate-lead-fusion="0"');
    expect(html(coreShape)).toContain('Ни один планировщик не отмечен');
    expect(html({ ...coreShape, pinned: false })).toBe('');
    // Ответ ядра старше поля `pinned`: по `enabled`, как раньше.
    const { pinned: _drop, ...older } = coreShape;
    expect(html(older)).toBe('');
  });

  it('F-109: no candidate in the task set (slots 0): one line «не будет», no empty list, no «≈ 0 токенов»', () => {
    const out = html(reply({ pinned: true, planners: [], slots: 0, classes: [] }));
    expect(out).toContain('Ни один планировщик не отмечен');
    expect(out).not.toContain('планировщики');
    expect(out).not.toContain('токенов');
    expect(out).not.toContain('лишних');
  });

  it('the class list takes the plural: one class «класса», several «классов»; English «class» / «classes»', async () => {
    expect(html(reply({ classes: ['XL'] }))).toContain('— для задач класса XL');
    expect(html(reply())).toContain('— для задач классов L, XL');
    await i18n.changeLanguage('en');
    try {
      expect(html(reply({ classes: ['XL'] }))).toContain('— for tasks of class XL');
      expect(html(reply())).toContain('— for tasks of classes L, XL');
    } finally {
      await i18n.changeLanguage('ru');
    }
  });

  it('priced by history: the token number; after the plan the verdict with its reasons', () => {
    const out = html(
      reply({
        cost: { sessions: 2, tokens: 12_000, unpriced: [], offline: [QWEN], minutesMax: 40 },
        verdict: {
          verdict: 'merge',
          picked: null,
          from: ['C1', 'C2'],
          reasons: ['order from C2', 'names from C1'],
        },
      }),
    );
    expect(out).toMatch(/≈ 12\s000 токенов по истории/);
    expect(out).not.toContain('цена неизвестна');
    expect(out).toContain('data-estimate-fusion-verdict="merge"');
    expect(out).toContain('Судья слил планы C1, C2 — order from C2; names from C1');
  });
});
