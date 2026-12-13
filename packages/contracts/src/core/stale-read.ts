/**
 * Чтение «последнее хорошее значение сразу, обновление позади» — для медленных внешних источников
 * (каталог моделей контура, `git fetch`, шлюзы платформ), общее у панели и ядра рядом с
 * `freshShared` (он держит свежесть ответа ОС, этот — быстроту ответа страницы).
 *
 * - значение моложе `freshMs` — отдаётся как есть, источник не трогается;
 * - старше — отдаётся то же значение СРАЗУ, а обновление идёт позади, одно на всех (single-flight);
 * - первого значения ещё нет — вопрос ждёт заполнения не дольше `timeoutMs`, затем `{pending:true}`;
 *   заполнение при этом не прерывается и ляжет в кэш к следующему вопросу;
 * - сбой обновления значение не стирает: оно отдаётся дальше с `staleSince` (когда оно прочитано) и
 *   `error`, повтор — не чаще, чем раз в `freshMs`; сбой самого первого заполнения достаётся
 *   вопросу исключением (значения нет — показывать нечего).
 *
 * Зачем: страницы панели ждали медленный контур или `git fetch` в самом запросе (2–13 с на ответ),
 * хотя прошлый ответ годился. Срок источника (таймаут запроса) задаёт сам читатель.
 */
export interface StaleReadOptions {
  /** Сколько значение считается свежим: моложе — источник не трогается. */
  freshMs: number;
  /** Сколько вопрос ждёт ПЕРВОЕ заполнение, прежде чем получить `{pending:true}`. */
  timeoutMs: number;
  /** Часы (мс); для тестов с поддельным временем. */
  now?: () => number;
}

/** Значение и его возраст; `staleSince` есть, только когда последнее обновление не удалось. */
export interface StaleValue<T> {
  pending?: false;
  value: T;
  /** Когда значение прочитано (мс, часы читателя). */
  at: number;
  /** То же `at`, если последнее обновление упало: «список от HH:MM, источник не ответил». */
  staleSince?: number;
  /** Причина последнего сбоя обновления (вместе со `staleSince`). */
  error?: string;
}

export type StaleRead<T> = StaleValue<T> | { pending: true };

export interface StaleReader<T> {
  (): Promise<StaleRead<T>>;
  /** Что лежит сейчас, без обращения к источнику и без запуска обновления. */
  peek(): StaleValue<T> | undefined;
  /** Забыть значение (источник сменился): следующий вопрос заполняет заново. */
  forget(): void;
}

// Пакет собирается без DOM и без типов Node (`lib: ES2023`): таймер берётся с `globalThis` под узким
// описанием ровно того, что здесь нужно (есть и у Node, и у браузера).
interface TimerHandle {
  unref?: () => void;
}
const timers = globalThis as unknown as {
  setTimeout: (fn: () => void, ms: number) => TimerHandle;
  clearTimeout: (handle: TimerHandle) => void;
};

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function staleRead<T>(loader: () => Promise<T>, options: StaleReadOptions): StaleReader<T> {
  const now = options.now ?? Date.now;
  let last: { value: T; at: number } | undefined;
  let failure: string | undefined;
  /** Когда закончилась последняя попытка (удачная или нет): от неё считается срок повтора. */
  let checkedAt: number | undefined;
  let inflight: Promise<void> | undefined;
  /** Когда начато идущее заполнение: от него считается срок ожидания первого значения. */
  let fillStartedAt: number | undefined;
  /** Номер поколения: заполнение, начатое до `forget()`, в кэш не ложится. */
  let generation = 0;

  const view = (): StaleValue<T> | undefined =>
    last
      ? {
          value: last.value,
          at: last.at,
          ...(failure !== undefined ? { staleSince: last.at, error: failure } : {}),
        }
      : undefined;

  const start = (): Promise<void> => {
    if (inflight) return inflight;
    const mine = generation;
    fillStartedAt = now();
    const run = (async () => {
      try {
        const value = await loader();
        if (mine !== generation) return;
        last = { value, at: now() };
        failure = undefined;
        checkedAt = last.at;
      } catch (error) {
        if (mine !== generation) return;
        failure = describeError(error);
        checkedAt = now();
        // Первое заполнение без значения: ошибка достаётся ждущему вопросу.
        if (!last) throw error;
      }
    })();
    inflight = run;
    // Идущее обновление снимается по завершении; после `forget()` оно уже чужое — не трогаем.
    const clear = () => {
      if (inflight === run) inflight = undefined;
    };
    // Фоновое обновление никто не ждёт: его отказ не должен стать необработанным.
    run.then(clear, clear);
    return run;
  };

  const read = async (): Promise<StaleRead<T>> => {
    if (last) {
      const due = checkedAt === undefined || now() - checkedAt >= options.freshMs;
      if (due && !inflight) void start();
      return view() as StaleValue<T>;
    }
    const fill = start();
    // Срок отсчитывается от начала заполнения, а не от вопроса: у читателя из нескольких чтений
    // подряд (модели, затем цена) страница ждёт один срок, не по сроку на каждое.
    const left = options.timeoutMs - (now() - (fillStartedAt ?? now()));
    if (left <= 0) return { pending: true };
    let timer: TimerHandle | undefined;
    const waited = new Promise<'late'>((resolve) => {
      timer = timers.setTimeout(() => resolve('late'), left);
      timer.unref?.();
    });
    try {
      const outcome = await Promise.race([fill.then(() => 'done' as const), waited]);
      if (outcome === 'late') return { pending: true };
    } finally {
      if (timer) timers.clearTimeout(timer);
    }
    return view() ?? { pending: true };
  };

  return Object.assign(read, {
    peek: () => view(),
    forget: () => {
      generation += 1;
      last = undefined;
      failure = undefined;
      checkedAt = undefined;
      inflight = undefined;
      fillStartedAt = undefined;
    },
  });
}
