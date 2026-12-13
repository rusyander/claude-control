import { beforeAll, describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ConfigView } from '@agentdeck/contracts/core/config';
import type { EstimateReply } from '@agentdeck/contracts/core/estimate';
import type { DelegationPieceView } from '@agentdeck/contracts/core/task-view';
import { queryKeys } from '@shared/api/query-keys';
import { i18n } from '@shared/config/i18n';
import { EstimateLead } from './EstimateLead';

/**
 * Куски делегирования в оценке (этап 18, §5): вердикт суда по каждому куску, причины словами ядра,
 * ожидаемая экономия окна в токенах бюджета — «не оценена», когда числа нет, а не ноль.
 */

const VIEW: ConfigView = { doc: {}, digest: 'd'.repeat(64), drift: null, issues: [] };

const piece = (over: Partial<DelegationPieceView>): DelegationPieceView => ({
  unitId: '01900000-0000-7000-8000-000000000001',
  name: 'extract constants',
  stepId: null,
  verdict: 'delegate',
  difficulty: 'trivial',
  floor: 'light',
  reasons: ['task S, low risk'],
  route: 'local:own',
  returned: false,
  expectedSaving: 4200,
  ...over,
});

const lead = (
  delegation: NonNullable<NonNullable<EstimateReply['lead']>['delegation']>,
): NonNullable<EstimateReply['lead']> => ({
  profile: 'balanced',
  class: 'S',
  parallelism: 4,
  warnings: [],
  sessionWaitMs: null,
  delegation,
});

function render(l: NonNullable<EstimateReply['lead']>): string {
  const qc = new QueryClient();
  qc.setQueryData(queryKeys.core.config, VIEW);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <EstimateLead lead={l} repoKey={null} />
    </QueryClientProvider>,
  );
}

beforeAll(async () => {
  await i18n.changeLanguage('ru');
});

describe('estimate lead: delegation pieces (stage 18, §5)', () => {
  it('lists every piece with its verdict, route and reasons, and the total expected saving', () => {
    const html = render(
      lead({
        enabled: true,
        forcedOff: null,
        routes: ['local:own'],
        pieces: [
          piece({}),
          piece({
            unitId: '01900000-0000-7000-8000-000000000002',
            name: 'rework scheduler',
            verdict: 'keep',
            difficulty: 'hard',
            floor: 'strong',
            reasons: ['difficulty hard stays on the default provider'],
            route: null,
            expectedSaving: null,
          }),
        ],
        expectedSaving: 4200,
      }),
    );
    expect(html).toContain('data-delegation-piece="delegate"');
    expect(html).toContain('data-delegation-piece="keep"');
    expect(html).toContain('extract constants');
    // Именно строка куска «отдан → маршрут»: голое `local:own` есть и в строке «Делегирование» выше.
    expect(html).toContain('отдан → local:own');
    expect(html).toContain('task S, low risk');
    expect(html).toContain('difficulty hard stays on the default provider');
    // Куски: 1 отдан, 1 остаётся; итог — число с разделителем разрядов.
    expect(html).toContain('data-delegation-pieces="2"');
    expect(html).toMatch(/data-delegation-saving="4200"[^>]*>[^<]*4[\s\u00a0\u202f]?200/);
  });

  it('F-23: a delegated piece without a route is not «остаётся у провайдера по умолчанию»', () => {
    const html = render(
      lead({
        enabled: true,
        forcedOff: null,
        routes: ['local:own'],
        pieces: [piece({ route: null })],
        expectedSaving: 4200,
      }),
    );
    expect(html).toContain('data-delegation-piece="delegate"');
    expect(html).toContain('отдаётся делегату, маршрут выберет ядро');
    expect(html).not.toContain('остаётся у провайдера по умолчанию');
  });

  it('a piece without an estimate says «не оценена», not zero; no total number — the same', () => {
    const html = render(
      lead({
        enabled: true,
        forcedOff: null,
        routes: ['local:own'],
        pieces: [piece({ expectedSaving: null })],
        expectedSaving: null,
      }),
    );
    expect(html).toContain('data-delegation-saving="unknown"');
    expect(html).toContain('не оценена');
    expect(html).not.toContain('data-delegation-saving="0"');
  });

  it('a saving of zero is a number, not «не оценена»: the piece and the total show 0', () => {
    const html = render(
      lead({
        enabled: true,
        forcedOff: null,
        routes: ['local:own'],
        pieces: [piece({ expectedSaving: 0 })],
        expectedSaving: 0,
      }),
    );
    expect(html).toContain('экономия ≈ 0');
    expect(html).toContain('data-delegation-saving="0"');
    expect(html).not.toContain('не оценена');
  });

  it('before the plan there are no pieces: the screen says they come after the plan, with no invented numbers', () => {
    const html = render(lead({ enabled: true, forcedOff: null, routes: ['local:own'] }));
    expect(html).not.toContain('data-delegation-pieces');
    expect(html).toContain('data-delegation-after-plan');
    expect(html).toContain('после плана');
  });

  it('forced off or off: no pieces block at all', () => {
    expect(
      render(lead({ enabled: false, forcedOff: 'profile max-quality', routes: [] })),
    ).not.toContain('data-delegation-pieces');
    expect(render(lead({ enabled: false, forcedOff: null, routes: [] }))).not.toContain(
      'data-delegation-after-plan',
    );
  });

  it('speaks English with the same facts', async () => {
    await i18n.changeLanguage('en');
    try {
      const html = render(
        lead({
          enabled: true,
          forcedOff: null,
          routes: ['local:own'],
          pieces: [piece({})],
          expectedSaving: 4200,
        }),
      );
      expect(html).toContain('Expected window saving');
      expect(html).toContain('1 of 1 delegated');
      expect(html).toContain('delegated → local:own');
    } finally {
      await i18n.changeLanguage('ru');
    }
  });
});
