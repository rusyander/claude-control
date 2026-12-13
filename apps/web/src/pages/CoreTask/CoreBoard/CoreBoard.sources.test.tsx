import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from '@tanstack/react-router';
import type { BoardReply } from '@agentdeck/contracts/core/board';
import { CORE_BOARD_KEY } from '@entities/CoreTask';
import { i18n } from '@shared/config/i18n';
import { inbox25 } from '../model/__fixtures__/inboxCards';
import { CoreBoard } from './CoreBoard';

/**
 * Памятки фильтра «Входящих» держатся на ссылках входов: источников нет — доска должна отдавать
 * один и тот же пустой массив, а не новый `[]` на каждом рендере (иначе памятка пересчитывается
 * всякий раз). Хук фильтра подменён обёрткой, которая записывает, с чем его позвали.
 */

const seen = vi.hoisted(() => ({ sources: [] as unknown[] }));
vi.mock('./useInboxFilter', async (load) => {
  const actual = await load<typeof import('./useInboxFilter')>();
  return {
    ...actual,
    useInboxFilter: (...args: Parameters<typeof actual.useInboxFilter>) => {
      seen.sources.push(args[2]);
      return actual.useInboxFilter(...args);
    },
  };
});

const reply: BoardReply = {
  cards: inbox25(),
  entries: [],
  limits: {
    inWork: { used: 0, cap: 2 },
    perDay: { used: 0, cap: null },
    paused: false,
    stopOnQuestion: false,
    defaultStop: 'mr',
  },
};

async function renderOnce(): Promise<void> {
  const client = new QueryClient();
  client.setQueryData(CORE_BOARD_KEY, reply);
  const router = createRouter({
    routeTree: createRootRoute({ component: () => <CoreBoard search={{}} /> }),
    history: createMemoryHistory({ initialEntries: ['/core'] }),
  });
  await router.load();
  renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

describe('core board inbox sources', () => {
  it('no inbox sources configured: every render hands the filter the same empty array', async () => {
    await i18n.changeLanguage('ru');
    seen.sources.length = 0;
    await renderOnce();
    await renderOnce();
    expect(seen.sources.length).toBeGreaterThanOrEqual(2);
    expect(seen.sources[0]).toEqual([]);
    for (const s of seen.sources) expect(s).toBe(seen.sources[0]);
  });
});
