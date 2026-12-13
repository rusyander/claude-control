import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ChatMessage, ChatSummary } from '@agentdeck/contracts';
import type { AgentRun } from '@shared/lib/agent-runs';
import type { StreamState } from '@shared/lib/chat-stream';
import { useChatFeed, type ChatFeedInput } from './useChatFeed';

/**
 * Лента `ChatPage`, вынесенная в хук: проверяется, что каждый хук сущностей
 * получает то же, что получал на странице (окно, id прогресса, флаг автообновления),
 * и что текущий ход прячется из истории только при показанном потоке.
 * Хуки сущностей подменены — они ходят в сеть; сам хук и `withoutLiveTurn` настоящие.
 */

const calls = vi.hoisted(() => ({
  messages: [] as unknown[][],
  refresh: [] as unknown[][],
  progress: [] as unknown[][],
  pane: [] as unknown[][],
  hint: [] as unknown[][],
  history: [] as ChatMessage[],
  /** Выполнять эффекты хука прямо в рендере: при рендере в строку React их не зовёт. */
  runEffects: false,
}));

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useEffect: (effect: () => void) => {
    if (calls.runEffects) effect();
  },
}));

vi.mock('@entities/Chat', () => ({
  CHAT_PAGE_SIZE: 400,
  useChatMessages: (...args: unknown[]) => {
    calls.messages.push(args);
    return { data: { messages: calls.history, hasMore: false } };
  },
  useChatAutoRefresh: (...args: unknown[]) => {
    calls.refresh.push(args);
  },
  useChatProgress: (...args: unknown[]) => {
    calls.progress.push(args);
    return { data: undefined };
  },
}));
vi.mock('@entities/AgentTree', () => ({
  useAgentPane: (...args: unknown[]) => {
    calls.pane.push(args);
    return undefined;
  },
}));
vi.mock('@entities/Platform', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@entities/Platform')>()),
  useTurnToolHint: (...args: unknown[]) => {
    calls.hint.push(args);
    return undefined;
  },
}));
vi.mock('@features/ChatMessages', () => ({
  // Отлистанное окно помнится по id разговора — у `chat-1` оно шире страницы.
  recallFeedLimit: (id: string | undefined) => (id === 'chat-1' ? 800 : undefined),
  rememberFeedLimit: () => {},
}));

const message = (role: 'user' | 'assistant', timestamp: string): ChatMessage =>
  ({ id: `${role}-${timestamp}`, role, timestamp, blocks: [] }) as unknown as ChatMessage;

const stream = (over: Partial<StreamState> = {}): StreamState => ({
  text: '',
  thinking: '',
  tools: [],
  isRunning: false,
  ...over,
});

const NO_PENDING: ChatMessage[] = [];

type FeedArgs = Partial<Omit<ChatFeedInput, 'run' | 'session'>> & {
  run?: Partial<AgentRun>;
  /** Id открытого разговора; `undefined` — черновик. */
  activeChatId?: string | undefined;
  pending?: ChatMessage[];
  /** Куда эффект чистки кладёт пузыри (`setPending`). */
  onPending?: (next: ChatMessage[]) => void;
};

function run({ pending = NO_PENDING, onPending, ...args }: FeedArgs) {
  // `activeChatId: undefined` — черновик, его нельзя путать с «не задан».
  const { activeChatId, ...input } =
    'activeChatId' in args ? args : { ...args, activeChatId: 'chat-1' };
  let result: ReturnType<typeof useChatFeed> | undefined;
  const session = {
    activeChat: activeChatId === undefined ? undefined : ({ id: activeChatId } as ChatSummary),
    pending,
    setPending: (next: ChatMessage[] | ((current: ChatMessage[]) => ChatMessage[])) =>
      onPending?.(typeof next === 'function' ? next(pending) : next),
  };
  function Probe() {
    result = useChatFeed({
      session,
      consumer: 'chat',
      stream: stream(),
      isRunning: false,
      ...input,
      run: { startedAt: undefined, ...input.run } as AgentRun,
    });
    return null;
  }
  renderToStaticMarkup(<Probe />);
  if (!result) throw new Error('hook did not run');
  return result;
}

beforeEach(() => {
  for (const list of [calls.messages, calls.refresh, calls.progress, calls.pane, calls.hint]) {
    list.length = 0;
  }
  calls.history = [];
  calls.runEffects = false;
});

describe('useChatFeed', () => {
  it('читает историю окном разговора и отдаёт её целиком, пока потока нет', () => {
    calls.history = [
      message('user', '2026-10-26T10:00:00Z'),
      message('assistant', '2026-10-26T10:00:05Z'),
    ];
    const feed = run({ run: { startedAt: Date.parse('2026-10-26T10:00:01Z') } });
    expect(calls.messages[0]).toEqual(['chat-1', 800]);
    expect(feed.shownHistory).toBe(feed.messageList);
    expect(feed.shownHistory).toHaveLength(2);
  });

  it('при показанном потоке прячет ответы модели после старта прогона', () => {
    calls.history = [
      message('user', '2026-10-26T10:00:00Z'),
      message('assistant', '2026-10-26T10:00:05Z'),
    ];
    const feed = run({
      stream: stream({ isRunning: true }),
      isRunning: true,
      run: { startedAt: Date.parse('2026-10-26T10:00:01Z') },
    });
    expect(feed.shownHistory.map((item) => item.role)).toEqual(['user']);
  });

  it('ход слова «на ходу» (turnAt): ответ прошлого хода того же прогона — из истории, не прячется', () => {
    calls.history = [
      message('user', '2026-10-26T10:00:00Z'),
      message('assistant', '2026-10-26T10:00:05Z'),
      message('user', '2026-10-26T10:00:09Z'),
      message('assistant', '2026-10-26T10:00:12Z'),
    ];
    const feed = run({
      stream: stream({ isRunning: true }),
      isRunning: true,
      run: {
        startedAt: Date.parse('2026-10-26T10:00:01Z'),
        turnAt: Date.parse('2026-10-26T10:00:08Z'),
      },
    });
    expect(feed.shownHistory.map((item) => item.id)).toEqual([
      'user-2026-10-26T10:00:00Z',
      'assistant-2026-10-26T10:00:05Z',
      'user-2026-10-26T10:00:09Z',
    ]);
  });

  it('прогресс и ход субагента — по id разговора, у черновика — по сессии прогона', () => {
    run({ activeChatId: undefined, run: { sessionId: 'session-9' } });
    expect(calls.progress[0]).toEqual(['session-9', false]);
    expect(calls.pane[0]).toEqual(['session-9']);
    run({ isRunning: true });
    expect(calls.progress[1]).toEqual(['chat-1', true]);
  });

  it('автообновление ведёт оборванный или припаркованный прогон', () => {
    run({ run: { stalled: true } });
    run({ run: { parked: true } });
    run({});
    expect(calls.refresh.map((args) => args[2])).toEqual([true, true, false]);
  });

  // F-02: граница хода слова «на ходу» доходит до автообновления — оно перечитывает переписку.
  it('автообновлению отдана граница текущего хода прогона (turnAt)', () => {
    run({ isRunning: true, run: { turnAt: 5_000 } });
    run({ isRunning: true });
    expect(calls.refresh.map((args) => args[3])).toEqual([5_000, undefined]);
  });

  // core-chat-097 (H2): граница хода — поток рисует новый ход, перечитка истории ещё в пути.
  it('лента: история, пузыри и ответ хода, закрытого границей, пока история его не принесла', () => {
    calls.history = [
      message('user', '2026-10-26T10:00:00Z'),
      message('assistant', '2026-10-26T10:00:00Z'),
    ];
    const from = Date.parse('2026-10-26T10:00:05Z');
    const at = Date.parse('2026-10-26T10:00:09Z');
    const word: ChatMessage = {
      ...message('user', '2026-10-26T10:00:09Z'),
      id: `pending-queue-turn-${at}`,
      blocks: [{ type: 'text', text: 'ход-3' }],
    };
    const feed = run({
      stream: stream({ isRunning: true }),
      isRunning: true,
      pending: [word],
      run: { startedAt: from, turnAt: at, carried: { text: 'готов', from, at } },
    });
    expect(feed.feedMessages.map((item) => item.id)).toEqual([
      'user-2026-10-26T10:00:00Z',
      'assistant-2026-10-26T10:00:00Z',
      `carried-${at}`,
      `pending-queue-turn-${at}`,
    ]);
    // Без переноса и пузырей лента — сама история, тем же массивом.
    const plain = run({});
    expect(plain.feedMessages).toBe(plain.shownHistory);
  });

  // Ревью core-chat-097, повторная проверка (N1): пузырь прошлого прогона — по метке отправки
  // прогона (`sentAt`, часы окна) — снимается, как только история несёт его реплику.
  it('пузырь прошлого прогона уходит из ленты идущего прогона, когда история его принесла', () => {
    const said = (id: string, role: 'user' | 'assistant', text: string, timestamp: string) =>
      ({ id, role, timestamp, blocks: [{ type: 'text', text }] }) as ChatMessage;
    calls.history = [
      said('u-1', 'user', 'ход-1', '2026-10-26T10:00:00Z'),
      said('a-1', 'assistant', 'готов', '2026-10-26T10:00:01Z'),
    ];
    const previous = said('pending-1', 'user', 'ход-1', '2026-10-26T09:59:00Z');
    const current = said('pending-2', 'user', 'ход-2', '2026-10-26T09:59:30Z');
    // И состояние: эффект чистки снимает его тем же правилом, пока прогон идёт.
    calls.runEffects = true;
    let cleaned: ChatMessage[] | undefined;
    const feed = run({
      stream: stream({ isRunning: true }),
      isRunning: true,
      pending: [previous, current],
      run: { startedAt: Date.parse('2026-10-26T10:00:05Z'), sentAt: Date.parse(current.timestamp) },
      onPending: (next) => {
        cleaned = next;
      },
    });
    expect(feed.feedMessages.map((item) => item.id)).toEqual(['u-1', 'a-1', 'pending-2']);
    expect(cleaned?.map((item) => item.id)).toEqual(['pending-2']);
  });

  it('подсказка контура спрашивает маршрут тем же потребителем', () => {
    run({ consumer: 'groups', isRunning: true });
    expect(calls.hint[0]?.[0]).toBe('groups');
    expect(calls.hint[0]?.[2]).toBe(true);
  });
});
