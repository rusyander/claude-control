import { beforeAll, describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { TaskView } from '@agentdeck/contracts/core/task-view';
import { i18n } from '@shared/config/i18n';
import { BudgetsPanel } from './BudgetsPanel';

/**
 * Строка экономии в ленте (этап 18, §5, P204): итог со знаком и строка на кусок из ЧИСЕЛ вида
 * (маршрут, экономия, возврат), а не из английской `line` ядра; возвращённый кусок виден минусом,
 * куски без оценки верха посчитаны отдельно; нет делегирования — блока нет.
 */

const zero = { input: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 0, turns: 0 };
const U1 = '01900000-0000-7000-8000-000000000001';
const U2 = '01900000-0000-7000-8000-000000000002';

const base = {
  taskId: '01900000-0000-7000-8000-0000000000aa',
  checks: [],
  steps: [],
  sessions: [],
  budgets: [],
  windows: [],
  spend: {
    tokens: zero,
    cost: { usd: 0, windowUnits: 0, unpricedTokens: 0, versions: {}, turns: 0 },
    bySession: {},
    byStep: {},
  },
};

const withSaving = (total: number, unpriced: number): TaskView =>
  ({
    ...base,
    delegation: {
      pieces: [],
      saving: {
        total,
        unpriced,
        pieces: [
          {
            unitId: U1,
            route: 'qwen:own:m1',
            saving: 4200,
            returned: false,
            line: 'english line A',
          },
          {
            unitId: U2,
            route: 'qwen:own:m1',
            saving: -900,
            returned: true,
            line: 'english line B',
          },
        ],
        lines: ['english line A', 'english line B', 'english total'],
      },
    },
  }) as unknown as TaskView;

beforeAll(async () => {
  await i18n.changeLanguage('ru');
});

describe('экономия делегирования в ленте (этап 18, §5)', () => {
  it('итог со знаком, по куску маршрут и число, возврат виден минусом, без английской line', () => {
    const html = renderToStaticMarkup(<BudgetsPanel view={withSaving(3300, 0)} />);
    expect(html).toContain('data-core-saving="3300"');
    const total = html.match(/data-core-saving="3300"[\s\S]*?<\/p>/)?.[0] ?? '';
    expect(total).toContain('+');
    const a =
      html.match(
        /data-core-saving-piece="01900000-0000-7000-8000-000000000001"[\s\S]*?<\/p>/,
      )?.[0] ?? '';
    expect(a).toContain('qwen:own:m1: +4');
    expect(a).toContain('4\u00a0200');
    expect(a).not.toContain('возвращён');
    const b =
      html.match(
        /data-core-saving-piece="01900000-0000-7000-8000-000000000002"[\s\S]*?<\/p>/,
      )?.[0] ?? '';
    expect(b).toContain('−');
    expect(b).toContain('−900');
    expect(b).toContain('возвращён');
    expect(html).not.toContain('english line');
  });

  it('a negative total stays negative, unpriced pieces are counted apart', () => {
    const html = renderToStaticMarkup(<BudgetsPanel view={withSaving(-700, 2)} />);
    const total = html.match(/data-core-saving="-700"[\s\S]*?<\/p>/)?.[0] ?? '';
    expect(total).toContain('−');
    expect(total).not.toContain('+');
    expect(html).toContain('data-core-saving-unpriced="2"');
  });

  it('без делегирования в виде — блока нет', () => {
    const html = renderToStaticMarkup(<BudgetsPanel view={base as unknown as TaskView} />);
    expect(html).not.toContain('data-core-saving');
  });

  it('speaks English with the same numbers', async () => {
    await i18n.changeLanguage('en');
    try {
      const html = renderToStaticMarkup(<BudgetsPanel view={withSaving(3300, 0)} />);
      expect(html).toContain('returned');
      expect(html).toContain('data-core-saving="3300"');
    } finally {
      await i18n.changeLanguage('ru');
    }
  });

  it('a piece with a name shows it beside the route, so two pieces on one route differ', () => {
    const view = withSaving(3300, 0);
    const named = {
      ...view,
      delegation: {
        ...view.delegation!,
        pieces: [
          {
            unitId: U1,
            name: 'parse',
            stepId: null,
            verdict: 'delegate',
            difficulty: 'routine',
            floor: 'light',
            reasons: [],
            route: 'qwen:own:m1',
            returned: false,
            expectedSaving: 4200,
          },
          {
            unitId: U2,
            name: 'render',
            stepId: null,
            verdict: 'delegate',
            difficulty: 'routine',
            floor: 'light',
            reasons: [],
            route: 'qwen:own:m1',
            returned: true,
            expectedSaving: 900,
          },
        ],
      },
    } as unknown as TaskView;
    const html = renderToStaticMarkup(<BudgetsPanel view={named} />);
    expect(html).toContain('parse · qwen:own:m1: +');
    expect(html).toContain('render · qwen:own:m1: −');
  });

  it('a zero total is shown as 0 without a sign, and no pieces means no piece lines', () => {
    const view = withSaving(0, 0);
    const empty = {
      ...view,
      delegation: {
        ...view.delegation!,
        saving: { ...view.delegation!.saving, pieces: [], lines: [] },
      },
    } as unknown as TaskView;
    const html = renderToStaticMarkup(<BudgetsPanel view={empty} />);
    const total = html.match(/data-core-saving="0"[\s\S]*?<\/p>/)?.[0] ?? '';
    expect(total).not.toContain('+');
    expect(total).not.toContain('−');
    expect(html).not.toContain('data-core-saving-piece');
  });
});
