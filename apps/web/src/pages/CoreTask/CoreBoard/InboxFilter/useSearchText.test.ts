import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// React не поднимается (окружение node): состояние, ссылки и эффекты живут между «рендерами» по
// порядку вызова, эффект с новыми зависимостями сперва снимает прежний (cleanup) — как у
// смонтированного компонента. Смена состояния помечает «рендер» нужным, `settle` гоняет их до тишины.
let cells: unknown[] = [];
let cleanups: Array<(() => void) | undefined> = [];
let at = 0;
let effects: Array<{ i: number; run: () => void | (() => void) }> = [];
let dirty = false;
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useState: (initial: unknown) => {
    const i = at++;
    if (!(i in cells)) cells[i] = initial;
    const set = (next: unknown) => {
      const value = typeof next === 'function' ? (next as (v: unknown) => unknown)(cells[i]) : next;
      if (!Object.is(value, cells[i])) dirty = true;
      cells[i] = value;
    };
    return [cells[i], set];
  },
  useRef: (initial: unknown) => {
    const i = at++;
    if (!(i in cells)) cells[i] = { current: initial };
    return cells[i];
  },
  useEffect: (run: () => void | (() => void), deps?: unknown[]) => {
    const i = at++;
    const prev = cells[i] as unknown[] | undefined;
    cells[i] = deps;
    if (!prev || !deps || deps.some((dep, k) => !Object.is(dep, prev[k]))) effects.push({ i, run });
  },
}));

// Хук зовётся из «рендера» харнеса, а не из компонента: имя без `use` — правило хуков тут не про то.
const { useSearchText: searchText } = await import('./useSearchText');
const { coreBoardSearch, inboxFilterOf, inboxSearchOf } = await import('../../model/boardSearch');

/**
 * Страница вокруг поля: адрес — ключи доски, `apply` пишет в него то же, что пишет доска
 * (`inboxSearchOf` → разбор адреса `coreBoardSearch`), поле получает `filter.q` из адреса.
 */
function page(initial: Record<string, unknown> = {}) {
  let url = coreBoardSearch(initial);
  let field = '';
  let type: (value: string) => void = () => {};
  const apply = (q: string) => {
    url = coreBoardSearch({ ...url, ...inboxSearchOf({ ...inboxFilterOf(url), q }) });
    dirty = true;
  };
  const render = () => {
    at = 0;
    effects = [];
    dirty = false;
    [field, type] = searchText(inboxFilterOf(url).q, apply);
    for (const { i, run } of effects) {
      cleanups[i]?.();
      cleanups[i] = run() ?? undefined;
    }
  };
  const settle = () => {
    render();
    for (let n = 0; dirty && n < 20; n++) render();
  };
  settle();
  return {
    typed(value: string) {
      type(value);
      settle();
    },
    pause(ms: number) {
      vi.advanceTimersByTime(ms);
      settle();
    },
    reset() {
      url = coreBoardSearch({});
      settle();
    },
    get field() {
      return field;
    },
    get inq() {
      return url.inq;
    },
  };
}

/**
 * Текст поиска «Входящих» уходит в адрес после паузы, адрес хранит его без краевых пробелов.
 * Пауза после пробела не должна съедать этот пробел: иначе «Кнопка », пауза, «сохранения» дают
 * «Кнопкасохранения» и пустую колонку.
 */
describe('inbox search text', () => {
  beforeEach(() => {
    cells = [];
    cleanups = [];
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it('keeps the space typed before a pause', () => {
    const p = page();
    p.typed('Кнопка ');
    p.pause(800);
    expect(p.inq).toBe('Кнопка');
    expect(p.field).toBe('Кнопка ');

    p.typed('Кнопка сохранения');
    p.pause(800);
    expect(p.field).toBe('Кнопка сохранения');
    expect(p.inq).toBe('Кнопка сохранения');
  });

  it('keeps a leading space typed before a pause', () => {
    const p = page();
    p.typed(' ');
    p.pause(800);
    expect(p.field).toBe(' ');
    p.typed(' кнопка');
    p.pause(800);
    expect(p.field).toBe(' кнопка');
    expect(p.inq).toBe('кнопка');
  });

  it('follows the address when it changes from outside', () => {
    const p = page({ inq: 'Кнопка' });
    expect(p.field).toBe('Кнопка');
    p.typed('Кнопка ');
    p.pause(800);
    p.reset();
    expect(p.field).toBe('');
  });
});
