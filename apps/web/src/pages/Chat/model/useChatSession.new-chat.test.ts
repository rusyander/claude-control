import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatSummary } from '@agentdeck/contracts';

// React не поднимается (окружение node): состояние и ссылки живут между «рендерами» по порядку
// вызова, эффект выполняется после «рендера», если сменились его зависимости, — как у
// смонтированного компонента. «Рендер» — повторный вызов хука.
let cells: unknown[] = [];
let at = 0;
let effects: Array<() => void> = [];
const changed = (i: number, deps: unknown[] | undefined): boolean => {
  const prev = cells[i] as unknown[] | undefined;
  cells[i] = deps;
  return !prev || !deps || deps.some((dep, k) => !Object.is(dep, prev[k]));
};
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useState: (initial: unknown) => {
    const i = at++;
    if (!(i in cells)) cells[i] = initial;
    const set = (next: unknown) => {
      cells[i] = typeof next === 'function' ? (next as (v: unknown) => unknown)(cells[i]) : next;
    };
    return [cells[i], set];
  },
  useRef: (initial: unknown) => {
    const i = at++;
    if (!(i in cells)) cells[i] = { current: initial };
    return cells[i];
  },
  useCallback: (fn: unknown) => {
    at++;
    return fn;
  },
  useEffect: (effect: () => void, deps?: unknown[]) => {
    if (changed(at++, deps)) effects.push(effect);
  },
  useSyncExternalStore: (_subscribe: unknown, get: () => unknown) => get(),
}));

// Роутер, адрес и соседние сущности — обвязка страницы; поведение сессии от них не зависит.
const writeUrl = vi.fn();
vi.mock('@tanstack/react-router', () => ({ useSearch: () => ({}) }));
vi.mock('@shared/hooks/use-entity-url', () => ({
  useEntityUrl: () => undefined,
  useEntityUrlWriter: () => writeUrl,
}));
const refresh = vi.fn();
vi.mock('@entities/Chat', () => ({ useRefreshChat: () => refresh }));
vi.mock('@entities/ProjectRunner', () => ({ useClearRunnerAutostart: () => vi.fn() }));
vi.mock('@entities/ProjectFile', () => ({ useForgetProjectCodeView: () => vi.fn() }));

const { useChatSession } = await import('./useChatSession');
const { workspace, getWorkspaceState } = await import('@shared/lib/workspace');
const { setRun } = await import('@shared/lib/agent-runs/setRun');
const { runs } = await import('@shared/lib/agent-runs/agent-runs.state.constants');

const useRender = (chats: ChatSummary[] | undefined) => {
  at = 0;
  effects = [];
  const session = useChatSession({ chats });
  for (const effect of effects) effect();
  return session;
};

const OLD = { id: 'chat-old', title: 'прежний', projectPath: '/p' } as unknown as ChatSummary;

/**
 * «Новый чат» без проекта (W3-17a: в `/chat`, а не на экран ядра): чистый лист в песочнице.
 * Вкладка, открытая по памяти до прихода списка, ждёт свой прежний разговор; человек нажал
 * «Новый чат» раньше, чем список доехал, — доехавший список не подменяет лист прежним разговором.
 */
describe('useChatSession — новый чат', () => {
  beforeEach(() => {
    cells = [];
    writeUrl.mockClear();
    vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ['Date'] });
    workspace.rememberView(getWorkspaceState().activeTabId, OLD.id);
  });
  afterEach(() => vi.useRealTimers());

  it('чистый лист: свой черновик, адрес без id, вкладка помнит черновик', () => {
    useRender(undefined);
    useRender(undefined).startNewChat();
    const session = useRender(undefined);

    expect(session.activeChat).toBeUndefined();
    expect(session.draftId).toBe('new-1800000000000');
    expect(session.pending).toEqual([]);
    expect(writeUrl).toHaveBeenLastCalledWith(undefined);
    expect(getWorkspaceState().views[getWorkspaceState().activeTabId]).toBe('new-1800000000000');
  });

  it('список доехал после нажатия — прежний разговор лист не подменяет', () => {
    // Список ещё грузится: вкладка открыла запомненный разговор черновиком и ждёт его в списке.
    useRender(undefined);
    const waiting = useRender(undefined);
    expect(waiting.draftId).toBe(OLD.id);
    waiting.startNewChat();

    const session = useRender([OLD]);

    expect(session.activeChat).toBeUndefined();
    expect(session.draftId).toBe('new-1800000000000');
    expect(writeUrl).not.toHaveBeenCalledWith(OLD.id);
  });
});

/**
 * core-chat-097: список разговоров нового чата пришёл уже во время второго хода (под нагрузкой
 * `/api/chats` отвечает секунды). Черновик ждал конца хода: весь ход лента жила без истории, ответы
 * прошлых ходов пропадали на границе хода, а F5 без `?id=` в адресе поднимал черновик заново.
 */
describe('useChatSession — новый чат продолжается, а список опоздал', () => {
  const SID = 'сессия-нового';
  const CHAT = { id: SID, title: 'новый', projectPath: '/p' } as unknown as ChatSummary;
  let draft = '';

  /** Черновик, первый ход кончился, второй идёт — список разговоров ещё не пришёл. */
  function useSecondTurnOfDraft(continuesSession: boolean): void {
    useRender(undefined);
    useRender(undefined).startNewChat();
    draft = useRender(undefined).draftId!;
    setRun(draft, { sessionId: SID, status: 'running', continuesSession });
  }

  beforeEach(() => {
    cells = [];
    writeUrl.mockClear();
    refresh.mockClear();
    vi.useFakeTimers({
      now: 1_800_000_000_000,
      toFake: ['Date', 'setTimeout', 'clearTimeout'],
    });
  });
  afterEach(() => {
    // Прогон живёт в общем хранилище модуля — следующему тесту он чужой.
    runs.delete(draft);
    vi.useRealTimers();
  });

  it('список пришёл посреди хода — черновик сразу становится разговором, пузыри на месте', () => {
    useSecondTurnOfDraft(true);
    useRender([OLD]).setPending([
      { id: 'p-1', role: 'user', blocks: [{ type: 'text', text: 'ход-2' }], timestamp: 'x' },
    ]);

    // Список пришёл: эффект этого «рендера» делает черновик разговором, следующий его видит.
    useRender([OLD, CHAT]);
    const promoted = useRender([OLD, CHAT]);

    expect(promoted.activeChat?.id).toBe(SID);
    expect(promoted.draftId).toBeUndefined();
    expect(writeUrl).toHaveBeenLastCalledWith(SID);
    expect(getWorkspaceState().views[getWorkspaceState().activeTabId]).toBe(SID);
    expect(promoted.pending.map((message) => message.id)).toEqual(['p-1']);
    // Идущий прогон по-прежнему находится — теперь по sessionId, а не по ключу черновика.
    expect(promoted.chatId).toBe(SID);
  });

  it('первый ход черновика всё так же ждёт своего конца', () => {
    useSecondTurnOfDraft(false);

    useRender([OLD, CHAT]);
    const session = useRender([OLD, CHAT]);

    expect(session.activeChat).toBeUndefined();
    expect(writeUrl).not.toHaveBeenCalledWith(SID);
  });

  it('список пришёл без разговора — перечитывается с паузами 1, 2, 4, 8 с, не больше четырёх раз', () => {
    useSecondTurnOfDraft(true);
    let session = useRender([OLD]);
    expect(refresh).not.toHaveBeenCalled();

    for (const [pause, calls] of [
      [999, 0],
      [1, 1],
      [1999, 1],
      [1, 2],
      [4000, 3],
      [8000, 4],
      [60_000, 4],
    ] as const) {
      vi.advanceTimersByTime(pause);
      // Перечитка вернула тот же список без разговора — «рендер» с ним же.
      session = useRender([OLD]);
      expect(refresh, `после паузы ${pause}`).toHaveBeenCalledTimes(calls);
    }
    expect(session.activeChat).toBeUndefined();
  });

  it('первый ход идёт, а список без разговора — не перечитывается: разговора честно ещё нет', () => {
    useSecondTurnOfDraft(false);
    useRender([OLD]);
    vi.advanceTimersByTime(20_000);
    useRender([OLD]);
    expect(refresh).not.toHaveBeenCalled();
  });

  // Ревью core-chat-097, находка 5: показанный из пульта законченный прогон (не черновик «Новый
  // чат»), чьего разговора в списке нет и не будет, не стоит ядру четырёх перечиток списка.
  it('показан чужой прогон без разговора в списке — список не перечитывается', () => {
    draft = 'run-shown';
    setRun(draft, { sessionId: 'скрытая', status: 'idle' });
    useRender([OLD]).viewRun({ id: draft });
    expect(useRender([OLD]).draftId).toBe(draft);
    for (let i = 0; i < 5; i += 1) {
      vi.advanceTimersByTime(8_000);
      // Каждая пауза — «рендер» с тем же списком без разговора прогона.
      expect(useRender([OLD]).activeChat).toBeUndefined();
    }
    expect(refresh).not.toHaveBeenCalled();
  });
});
