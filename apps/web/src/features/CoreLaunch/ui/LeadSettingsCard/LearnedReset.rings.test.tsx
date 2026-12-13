import { beforeAll, describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { LearnedRing, RoutesReply } from '@agentdeck/contracts/core/panel-api';
import { queryKeys } from '@shared/api/query-keys';
import { i18n } from '@shared/config/i18n';
import { LearnedReset } from './LearnedReset';

/**
 * «Выученное» по классам модели (этап 18, §5, P201): кольца первого прохода по (проект, роль, класс)
 * видны над формой сброса; кольцо другого проекта не показывается; нет проб — честно «пока нет».
 */

const ring = (over: Partial<LearnedRing>): LearnedRing => ({
  project: 'repo-a',
  role: 'mechanical',
  capability: 'light',
  samples: 14,
  passed: 13,
  rate: 13 / 14,
  arms: { ceiling: 4, lowered: 0, delegated: 10 },
  inferred: 0,
  ...over,
});

const REPLY: RoutesReply = {
  routes: [],
  rings: {
    window: 20,
    rings: [
      ring({}),
      ring({
        role: 'implement',
        capability: 'standard',
        samples: 10,
        passed: 5,
        rate: 0.5,
        inferred: 2,
      }),
      ring({ project: 'repo-b', capability: 'strong', samples: 3, passed: 3, rate: 1 }),
      // Кольцо без роли, но с пробами и нулевой долей: ядро создаёт кольцо только при пробе.
      ring({ role: null, capability: 'frontier', samples: 4, passed: 0, rate: 0 }),
    ],
  },
};

function render(project: string, reply: RoutesReply | null = REPLY): string {
  const qc = new QueryClient();
  if (reply) qc.setQueryData(queryKeys.core.routes, reply);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <LearnedReset project={project} />
    </QueryClientProvider>,
  );
}

beforeAll(async () => {
  await i18n.changeLanguage('ru');
});

describe('learned reset: rings by capability class (stage 18, §5)', () => {
  it('shows the rings of the chosen project with passes, arms and the inferred count', () => {
    const html = render('repo-a');
    // Три кольца repo-a: два с ролью и кольцо без роли (4 пробы, ни одной удачной); кольцо repo-b не считается.
    expect(html).toContain('data-learned-rings="3"');
    const mech = html.match(/data-learned-ring="mechanical:light"[\s\S]*?<\/li>/)?.[0] ?? '';
    expect(mech).toContain('13 из 14');
    expect(mech).toContain('93 %');
    expect(mech).toContain('делегат 10');
    expect(mech).not.toContain('выведен');
    const impl = html.match(/data-learned-ring="implement:standard"[\s\S]*?<\/li>/)?.[0] ?? '';
    expect(impl).toContain('5 из 10');
    expect(impl).toContain('50 %');
    expect(impl).toContain('класс выведен по таблице: 2');
    // Кольцо другого проекта в выборе проекта не участвует.
    expect(html).not.toContain('data-learned-ring="mechanical:strong"');
  });

  it('with no project chosen it shows every project’s rings, a ring with 0 of 4 shows zero, not a dash', () => {
    const html = render('');
    expect(html).toContain('data-learned-rings="4"');
    const empty = html.match(/data-learned-ring="-:frontier"[\s\S]*?<\/li>/)?.[0] ?? '';
    expect(empty).toContain('0 из 4');
    expect(empty).toContain('0 %');
    expect(empty).not.toContain('—');
    expect(empty).not.toContain('NaN');
  });

  it('F-380: a ring with no rate at all (the contract allows null) shows a dash, not «0 из 0» or NaN', () => {
    const noRate: RoutesReply = {
      routes: [],
      rings: {
        window: 20,
        rings: [ring({ role: 'review', capability: 'light', samples: 0, passed: 0, rate: null })],
      },
    };
    const html = render('repo-a', noRate);
    const cell = html.match(/data-learned-ring="review:light"[\s\S]*?<\/li>/)?.[0] ?? '';
    expect(cell).toContain('—');
    expect(cell).not.toContain('NaN');
    expect(cell).not.toContain('0 %');
  });

  it('no samples yet or no answer from the core: the screen says so and the reset form stays', () => {
    const none = render('repo-a', { routes: [], rings: { window: 20, rings: [] } });
    expect(none).toContain('data-learned-rings-empty');
    expect(none).toContain('data-learned-reset-submit');
    const unread = render('repo-a', null);
    expect(unread).not.toContain('data-learned-rings=');
    expect(unread).toContain('data-learned-reset-submit');
  });

  it('speaks English with the same facts', async () => {
    await i18n.changeLanguage('en');
    try {
      const html = render('repo-a');
      expect(html).toContain('13 of 14');
      expect(html).toContain('delegate 10');
    } finally {
      await i18n.changeLanguage('ru');
    }
  });
});
