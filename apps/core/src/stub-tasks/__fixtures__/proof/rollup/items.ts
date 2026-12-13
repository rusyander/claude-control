import type { LegFacts } from './legs.ts';
import { scrub } from './load.ts';
import { metric, median, MIN_N, notChecked, share } from './metric.ts';
import type { Item, Legs, Metric, RunFacts, Table } from './rollup.types.ts';

/**
 * Список s11 №1-11 (план P14) над фактами прогонов базового плеча и необязательными ногами.
 * Пункт, чьих данных нет в прогонах, — «не проверено — нет прогона <нога>», не ноль.
 */

const CLASS_ORDER = ['S', 'M', 'L', 'XL'];
const rank = (c: string) => CLASS_ORDER.indexOf(c);
const item = (
  id: number,
  title: string,
  metrics: Metric[],
  tables: Table[] = [],
  notes: string[] = [],
): Item => ({
  id,
  title,
  metrics,
  tables,
  notes,
});
const sorted = <T>(rec: Record<string, T>): [string, T][] =>
  Object.entries(rec).sort(([a], [b]) => a.localeCompare(b));

function classes(runs: readonly RunFacts[]): Item {
  const pairs = runs.filter((r) => r.authorClass && r.classifierClass);
  const same = pairs.filter((r) => r.authorClass === r.classifierClass).length;
  const lower = pairs.filter((r) => rank(r.classifierClass!) < rank(r.authorClass!)).length;
  const matrix: Record<string, number> = {};
  for (const r of pairs)
    matrix[`${r.authorClass}→${r.classifierClass}`] =
      (matrix[`${r.authorClass}→${r.classifierClass}`] ?? 0) + 1;
  return item(
    1,
    'Класс ядра против метки автора',
    [
      metric('совпадение класса', 'share', pairs.length, share(same, pairs.length)),
      metric('класс ядра ниже метки', 'share', pairs.length, share(lower, pairs.length)),
    ],
    pairs.length >= 20
      ? [{ title: 'метка → класс ядра', head: ['пара', 'задач'], rows: sorted(matrix) }]
      : [],
    ['метка автора библиотеки по рубрике, не владельца (план §5 O3)'],
  );
}

const minutesOf = (ms: number | null): number | null =>
  ms === null ? null : Math.round(ms / 60_000);

/** Пары с базой по задаче библиотеки: одна нога против базового прогона той же задачи. */
function pairsWith(runs: readonly RunFacts[], leg: readonly RunFacts[]) {
  const base = new Map(runs.map((r) => [r.libraryId, r]));
  return leg.flatMap((o) => {
    const b = base.get(o.libraryId);
    return b ? [{ b, o }] : [];
  });
}

function pairItem(
  id: number,
  title: string,
  leg: RunFacts[] | undefined,
  runs: readonly RunFacts[],
  what: string,
): Item {
  if (!leg) return item(id, title, [notChecked('пары с базой', 'count', `нет прогона ${what}`)]);
  const pairs = pairsWith(runs, leg);
  const ratio = (f: (r: RunFacts) => number | null) =>
    median(
      pairs.flatMap(({ b, o }) => {
        const x = f(b);
        const y = f(o);
        return x !== null && y !== null && y > 0 ? [x / y] : [];
      }),
    );
  const both = pairs.filter(({ b, o }) => b.passed !== null && o.passed !== null);
  return item(
    id,
    title,
    [
      metric(
        'доля пар, где база не хуже по итогу',
        'share',
        both.length,
        share(both.filter(({ b, o }) => Number(b.passed) >= Number(o.passed)).length, both.length),
      ),
      metric(
        'медиана токенов бюджета база / нога',
        'ratio',
        pairs.length,
        ratio((r) => r.spentTokens),
      ),
      metric(
        'медиана времени база / нога',
        'ratio',
        pairs.length,
        ratio((r) => r.wallMs),
      ),
      // Цена с весом модели — ею меряется сравнение рук (`relCostW`): токены Opus и Sonnet не равны.
      metric(
        'медиана взвешенной цены база / нога',
        'ratio',
        pairs.length,
        ratio((r) => r.relCostW),
      ),
    ],
    [
      {
        title: 'пары',
        head: [
          'задача',
          'итог базы',
          'итог ноги',
          'токены базы',
          'токены ноги',
          'единицы базы',
          'единицы ноги',
          'параллель ноги',
          'мин базы',
          'мин ноги',
        ],
        rows: pairs.map(({ b, o }) => [
          b.libraryId,
          String(b.passed),
          String(o.passed),
          b.spentTokens,
          o.spentTokens,
          b.units,
          o.units,
          o.maxParallel,
          minutesOf(b.wallMs),
          minutesOf(o.wallMs),
        ]),
      },
    ],
  );
}

function firstPass(runs: readonly RunFacts[]): Item {
  // Пропущенный шаг — не попытка (тот же счёт, что у `numbersOf`); эскалация и подъём бывают
  // только у шага модели.
  const steps = runs.flatMap((r) =>
    r.steps.filter((s) => s.outcome !== 'skipped').map((s) => ({ ...s, task: r.libraryId })),
  );
  const modelSteps = steps.filter((s) => s.sessions > 0);
  const tasksOf = (xs: readonly { task: string }[]) => new Set(xs.map((s) => s.task)).size;
  const cells = new Map<string, { total: number; done: number; tasks: Set<string> }>();
  const roles = new Map<string, { total: number; done: number; tasks: Set<string> }>();
  for (const s of steps) {
    if (s.round !== 0) continue;
    const rung =
      s.sessions === 0
        ? 'шаг ядра, без модели'
        : `${s.model ?? 'модель CLI по умолчанию'} / ${s.effort ?? 'усилие CLI'}`;
    for (const [map, key] of [
      [cells, `${s.role}|${s.cls ?? '?'}|${rung}`],
      [roles, s.role],
    ] as const) {
      const c = map.get(key) ?? { total: 0, done: 0, tasks: new Set<string>() };
      c.total += 1;
      c.tasks.add(s.task);
      if (s.outcome === 'done') c.done += 1;
      map.set(key, c);
    }
  }
  const esc = modelSteps.filter((s) => s.escalation).length;
  const promo = modelSteps.filter((s) => s.promotion > 0).length;
  const byStep = (name: string, c: { total: number; done: number; tasks: Set<string> }) =>
    metric(name, 'share', c.total, share(c.done, c.total), MIN_N, c.tasks.size);
  const cellMetrics = [...cells.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, c]) => byStep(`первый круг ${key.replaceAll('|', ' × ')}`, c));
  return item(
    3,
    'Первый круг по роли × классу × ступени, эскалации, подъёмы',
    [
      ...[...roles.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([role, c]) => byStep(`первый круг, роль ${role}`, c)),
      ...cellMetrics,
      metric(
        'доля шагов модели с эскалацией',
        'share',
        modelSteps.length,
        share(esc, modelSteps.length),
        MIN_N,
        tasksOf(modelSteps),
      ),
      metric(
        'доля шагов модели с подъёмом по обучению',
        'share',
        modelSteps.length,
        share(promo, modelSteps.length),
        MIN_N,
        tasksOf(modelSteps),
      ),
    ],
    [],
    [
      'первый круг — шаг круга 0, закончившийся `done` (тот же счёт, что у чисел прогона)',
      'роль — роль суда ступени; у шага без суда (шаги ядра: проверка, публикация) — вид шага',
      'ступень — модель и усилие первого сеанса шага, как их просили',
      `доля по шагам доказана, только когда и шагов, и задач ≥ ${MIN_N}: шаги одной задачи не независимы`,
    ],
  );
}

function rework(runs: readonly RunFacts[]): Item {
  const steps = runs.reduce((s, r) => s + r.steps.filter((x) => x.outcome !== 'skipped').length, 0);
  const re = runs.reduce((s, r) => s + r.rework, 0);
  return item(4, 'Переделки', [
    metric('доля шагов-переделок (круг > 0)', 'share', steps, share(re, steps), MIN_N, runs.length),
    metric(
      'доля задач с переделкой',
      'share',
      runs.length,
      share(runs.filter((r) => r.rework > 0).length, runs.length),
    ),
  ]);
}

function allocator(runs: readonly RunFacts[], legs: Legs): Item {
  const multi = runs.filter((r) => r.units >= 2);
  const p4a = legs.p4a;
  return item(
    5,
    'Распределитель мест',
    [
      metric(
        'ожиданий места на задачу',
        'mean',
        runs.length,
        share(
          runs.reduce((s, r) => s + r.scheduleWaits, 0),
          runs.length,
        ),
      ),
      metric(
        'медиана шагов одновременно (задачи с ≥ 2 единицами)',
        'count',
        multi.length,
        median(multi.map((r) => r.maxParallel)),
      ),
      p4a
        ? metric(
            'кейсы P4a зелёные',
            'share',
            p4a.cases.length,
            share(p4a.cases.filter((c) => c.status === 'passed').length, p4a.cases.length),
            1,
          )
        : notChecked('кейсы P4a', 'share', 'нет прогона P4a'),
    ],
    [],
    [
      'ожидание места — строка распределителя без места; строка с местом после неё закрывает то же ожидание',
      'шаги одновременно — шаги модели (сеанс CLI берёт место), шаг без конца не в счёте',
      'кейсы P4a — проверки распределителя, порог 1 кейс: проходит или нет, разброса модели в них нет',
    ],
  );
}

function spend(runs: readonly RunFacts[]): Item {
  const priced = runs.filter((r) => r.estimateTokens);
  const answers: Record<string, number> = {};
  let asked = 0;
  let answered = 0;
  for (const r of runs) {
    asked += r.budgetAsks.asked;
    for (const [k, v] of Object.entries(r.budgetAsks.answers)) {
      answers[k] = (answers[k] ?? 0) + v;
      answered += v;
    }
  }
  return item(
    6,
    'Расход против оценки и действие человека',
    [
      metric(
        'медиана расход / оценка',
        'ratio',
        priced.length,
        median(priced.map((r) => r.spentTokens / r.estimateTokens!)),
      ),
      metric(
        'доля задач сверх бюджета',
        'share',
        priced.length,
        share(priced.filter((r) => r.spentTokens > r.budgetTokens!).length, priced.length),
      ),
      metric('вопросов бюджета на задачу', 'mean', runs.length, share(asked, runs.length)),
      metric('доля вопросов бюджета с ответом', 'share', asked, share(answered, asked)),
    ],
    asked >= 20
      ? [{ title: 'ответы на вопрос бюджета', head: ['ответ', 'раз'], rows: sorted(answers) }]
      : [],
    [
      'оценка = бюджет библиотеки / 2 (library README §Budget); токены бюджета G10; ответы даёт политика харнесса',
    ],
  );
}

function asks(runs: readonly RunFacts[]): Item {
  const bySource: Record<string, number> = {};
  for (const r of runs)
    for (const [k, v] of Object.entries(r.asks)) bySource[k] = (bySource[k] ?? 0) + v;
  const confirm = runs.flatMap((r) => (r.launchToConfirmMs === null ? [] : [r.launchToConfirmMs]));
  const toAsk = runs.flatMap((r) => (r.launchToAskMs === null ? [] : [r.launchToAskMs]));
  return item(
    7,
    'Вопросы постановки по источникам, запуск → подтверждение',
    [
      ...sorted(bySource).map(([src, v]) =>
        metric(`вопросов «${src}» на задачу`, 'mean', runs.length, v / runs.length),
      ),
      metric('медиана запуск → первый вопрос', 'ms', toAsk.length, median(toAsk)),
      metric('медиана запуск → подтверждение', 'ms', confirm.length, median(confirm)),
    ],
    [],
    [
      'подтверждение — ответ на вопрос запуска, без него — первый ответ; отвечает политика харнесса',
    ],
  );
}

function agents(runs: readonly RunFacts[], legs: Legs): Item {
  const spent = runs.reduce((s, r) => s + r.spentTokens, 0);
  const unknown = runs.reduce((s, r) => s + r.unknownTokens, 0);
  return item(8, 'Узлы агентов, неизвестный расход, задержка SSE', [
    metric(
      'узлов агентов на задачу',
      'mean',
      runs.length,
      share(
        runs.reduce((s, r) => s + r.agents.spawned, 0),
        runs.length,
      ),
    ),
    metric(
      'доля задач с узлом агента',
      'share',
      runs.length,
      share(runs.filter((r) => r.agents.spawned > 0).length, runs.length),
    ),
    metric(
      'доля неизвестного расхода (по токенам бюджета)',
      'share',
      runs.length,
      share(unknown, spent),
    ),
    legs.sse
      ? metric('медиана задержки SSE', 'ms', legs.sse.lagMs.length, median(legs.sse.lagMs))
      : notChecked('задержка SSE', 'ms', 'нужен замер панели'),
  ]);
}

function observer(runs: readonly RunFacts[], legs: Legs): Item {
  const fired: Record<string, number> = {};
  for (const r of runs)
    for (const [k, v] of Object.entries(r.signals)) fired[k] = (fired[k] ?? 0) + v;
  const table: Table = {
    title: 'сигналы наблюдателя в прогонах базы (без суда о ложности)',
    head: ['сигнал', 'раз'],
    rows: sorted(fired),
  };
  if (!legs.observer)
    return item(
      9,
      'Ложные срабатывания наблюдателя',
      [notChecked('доля ложных', 'share', 'нет прогона наблюдателя')],
      [table],
    );
  return item(
    9,
    'Ложные срабатывания наблюдателя',
    [...legs.observer.rows]
      .sort((a, b) => a.signal.localeCompare(b.signal))
      .map((row) =>
        metric(
          `доля ложных ${row.signal} (порог ${row.fpThreshold})`,
          'share',
          row.runs,
          row.fpRate,
        ),
      ),
    [table],
  );
}

const LOCAL_TITLE = 'Местная модель: свежесть ленты этапа, опросы в простое';
const LAG = 'медиана свежести ленты этапа (запрос в полёте)';
/** Число на прогон, не сумма: n — прогоны, значение — худший из них (любой лишний опрос — дефект). */
const POLLS = 'лишних опросов /slots в простое (наибольшее за прогон)';

/**
 * №11 из блока `run.local` прогонов P11. Прогон подставного раннера (`mode: fake`, плечо
 * `local-dry`) замером не считается: раннер отвечает мгновенно. Порог — один прогон своей
 * модели: это замер системы, а не поведение модели, разброс которого держит порог 20 (R3).
 */
function local(legs: Legs): Item {
  const l = legs.local;
  const notes = [
    'свежесть ленты — от последнего движения ленты этапа до её чтения, пока запрос модели в полёте; до экрана P11 не снимает',
    'порог — 1 прогон своей модели (замер системы, не разброс модели); подставной раннер не в счёте',
  ];
  if (!l)
    return item(11, LOCAL_TITLE, [
      notChecked(LAG, 'ms', 'нет прогона P11'),
      notChecked(POLLS, 'count', 'нет прогона P11'),
    ]);
  const real = l.runs.filter((r) => r.mode === 'real');
  if (real.length === 0) {
    const why = l.runs.length ? 'только подставная модель (local-dry)' : 'нет прогона P11';
    return item(
      11,
      LOCAL_TITLE,
      [notChecked(LAG, 'ms', why), notChecked(POLLS, 'count', why)],
      [],
      notes,
    );
  }
  const fed = real.flatMap((r) =>
    r.feed?.measured === true && typeof r.feed.medianMs === 'number' ? [r.feed.medianMs] : [],
  );
  const polled = real.flatMap((r) =>
    r.slots && r.slots.measured !== false && typeof r.slots.idle === 'number' ? [r.slots.idle] : [],
  );
  // Причина приходит из run.json ноги — путь машины в ней не должен дойти до сводки.
  const firstWhy = (pick: (r: (typeof real)[number]) => string | undefined, dflt: string) =>
    scrub(real.map(pick).find(Boolean) ?? dflt);
  return item(
    11,
    LOCAL_TITLE,
    [
      fed.length
        ? metric(LAG, 'ms', fed.length, median(fed), 1)
        : notChecked(
            LAG,
            'ms',
            firstWhy((r) => r.feed?.detail, 'лента не замерена'),
          ),
      polled.length
        ? metric(POLLS, 'count', polled.length, Math.max(...polled), 1)
        : notChecked(
            POLLS,
            'count',
            firstWhy((r) => r.slots?.reason, 'опросы не замерены'),
          ),
    ],
    [],
    notes,
  );
}

export function itemsOf(runs: readonly RunFacts[], legs: Legs, legFacts: LegFacts): Item[] {
  return [
    classes(runs),
    pairItem(2, 'Против одиночных пар (один Opus, без ведущего)', legFacts.solo, runs, 'P7 solo'),
    firstPass(runs),
    rework(runs),
    allocator(runs, legs),
    spend(runs),
    asks(runs),
    agents(runs, legs),
    observer(runs, legs),
    pairItem(
      10,
      'Запасной путь одним агентом против параллели',
      legFacts.fallback,
      runs,
      'P7 fallback',
    ),
    local(legs),
  ];
}
