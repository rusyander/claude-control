/**
 * Слияние планов в харнессе доказательства (этап 18, WP13, флаг `--fusion`; ядро — WP9, P229).
 *
 * Здесь — чистые части: планировщик слияния для делегата, настройка `lead.fusion` (разбирается настоящей
 * схемой контрактов до записи) и блок `fusion` run.json по журналам задачи: планировщики, каждый
 * кандидат (кто, на каком маршруте, чем кончил), вердикт судьи из `fusion.judged` и пункты ✓/✗/○.
 * `verifyRun` (`delegation.mjs`) читает блок из готового run.json и ничего не пересчитывает.
 *
 * Планировщик — тот же CLI, что делегат, на `local:own`: слияние идёт на своей модели и не берёт чужих
 * входов (настоящий вход Codex/Gemini человека одноразовый дом стенда не использует). Без `--delegate`
 * своей модели в стенде нет — флаг отказывает по имени (`delegationRefusal` в `delegation.mjs`).
 *
 * Модуль без статических импортов TS (его грузят тесты дорог без strip-types): схема контрактов
 * приходит снаружи (`schema` = `fusionSchema`).
 */

/** Классы, на которых ядро пишет планы-кандидаты (`FUSION_CLASSES` ядра, A5). */
export const FUSION_CLASSES = Object.freeze(['L', 'XL']);
/** Маршрут планировщика: своя модель, как у делегата. */
const FUSION_ROUTE_ID = 'local:own';
/** Префикс шага кандидата: `plan-fusion-<k>` (`FUSION_DEF_PREFIX` ядра). */
const DEF_PREFIX = 'plan-fusion-';

/**
 * Планировщики по CLI делегата: один — этот CLI на своей модели. Модель названа шаблоном `model`:
 * без неё суд уровня берёт пол шага плана (модель Claude) и маршрут `local:own` её не знает —
 * сеанс кандидата отказан трижды (живой сухой прогон 12.12).
 */
export function fusionPlannersFor(adapter, model) {
  return [{ adapter, route: FUSION_ROUTE_ID, ...(model ? { model } : {}) }];
}

/**
 * Настройка слияния для `lead.defaults.fusion` дома ядра: включено, планировщики названы. Разбирается
 * настоящей схемой (`fusionSchema`) ДО записи: негодная настройка — исключение здесь, а не молчаливо
 * выключенное слияние в ядре (`z.strictObject` отказывает на чужом поле, `enabled` не пропадает).
 */
export function fusionSettingOf({ adapter, model, schema }) {
  if (!adapter) throw new Error('fusionSettingOf: не назван CLI планировщика');
  if (!schema?.safeParse) throw new Error('fusionSettingOf: нужна схема fusionSchema контрактов');
  const parsed = schema.safeParse({
    enabled: true,
    planners: fusionPlannersFor(adapter, model),
  });
  if (!parsed.success)
    throw new Error(
      `fusionSettingOf: настройка не прошла схему: ${JSON.stringify(parsed.error.issues)}`,
    );
  if (parsed.data.enabled !== true || parsed.data.planners.length === 0)
    throw new Error('fusionSettingOf: схема выключила слияние или потеряла планировщиков');
  return parsed.data;
}

/**
 * Предупреждения до прогона: класс задачи библиотеки не L/XL — ядро не напишет ни одного кандидата
 * (слот пропускается с причиной класса). Прогон идёт, но предупреждение — в run.json и на экране.
 */
export function fusionWarningsOf({ libraryClass }) {
  const out = [];
  if (!FUSION_CLASSES.includes(libraryClass))
    out.push(
      `класс задачи ${libraryClass ?? 'не назван'}: планы-кандидаты пишутся только для ${FUSION_CLASSES.join(', ')} — слоты будут пропущены, судить вердикт нечем`,
    );
  return out;
}

// ── журнал ───────────────────────────────────────────────────────────────────────────────────

const label = (slot) => `C${slot}`;
const routeKey = (adapter, route) => `${adapter ?? '?'}@${route ?? '?'}`;

/** Класс, названный последним решением `classify` журнала; `null` — не решён. */
function classOf(lines) {
  let cls = null;
  for (const l of lines)
    if (l?.kind === 'decision' && l.data?.class === 'classify' && l.data.output?.class)
      cls = l.data.output.class;
  return cls;
}

/** Слияние закреплено при создании задачи (`task.created.lead.fusion`). */
const pinnedIn = (lines) =>
  lines.some((l) => l?.kind === 'task.created' && l.data?.lead?.fusion === true);

/** Кандидат слота `slot`: последняя попытка шага `plan-fusion-<slot>` и её сеанс, заявление, исход. */
function candidateOf(lines, slot, planner, rootUnit) {
  const defId = `${DEF_PREFIX}${slot}`;
  let started = null;
  // Кандидат живёт в корневой единице (единица 0): попытки в других единицах — не кандидат (`strays`).
  lines.forEach((l, at) => {
    if (
      l?.kind === 'step.started' &&
      l.data.stepDefId === defId &&
      (rootUnit === null || l.data.unitId === rootUnit)
    )
      started = { data: l.data, at };
  });
  const base = {
    label: label(slot),
    slot,
    planner: planner ? routeKey(planner.adapter, planner.route ?? '') : null,
    stepId: started?.data.stepId ?? null,
    adapter: null,
    route: null,
    routes: [],
    model: null,
    outcome: started ? 'pending' : 'absent',
    reason: null,
    units: null,
  };
  if (!started) return base;
  const stepId = started.data.stepId;
  for (const l of lines) {
    if (l?.kind === 'session.started' && l.data.stepId === stepId) {
      // Сеансов у шага кандидата может быть несколько (повтор после отказа): в поля — последний, а
      // маршрут судится по каждому (`routes`, F-160).
      base.adapter = l.data.adapter ?? null;
      base.route = l.data.route?.id ?? null;
      base.model = l.data.modelServed ?? l.data.modelAsked ?? null;
      base.routes.push({ adapter: base.adapter, route: base.route });
    }
    if (l?.kind === 'step.claimed' && l.data.stepId === stepId)
      base.units = l.data.claim?.units?.length ?? 0;
    if (l?.kind === 'step.ended' && l.data.stepId === stepId) {
      base.outcome = l.data.outcome;
      base.reason = l.data.reason ?? null;
    }
  }
  return base;
}

/**
 * Попытки шагов-кандидатов вне корневой единицы, которые не были пропущены: кандидат пишет план задачи
 * (единица 0), а не плана куска — такая попытка есть лишний сеанс плана на каждый кусок.
 */
function strayAttemptsOf(lines, rootUnit) {
  if (rootUnit === null) return [];
  const ended = new Map();
  for (const l of lines) if (l?.kind === 'step.ended') ended.set(l.data.stepId, l.data.outcome);
  return lines
    .filter(
      (l) =>
        l?.kind === 'step.started' &&
        String(l.data.stepDefId).startsWith(DEF_PREFIX) &&
        l.data.unitId !== rootUnit &&
        ended.get(l.data.stepId) !== 'skipped',
    )
    .map((l) => ({
      stepDefId: l.data.stepDefId,
      unitId: l.data.unitId,
      outcome: ended.get(l.data.stepId) ?? 'pending',
    }));
}

/** Маршруты сеансов кандидата, что не совпали с маршрутом его планировщика (по каждому сеансу, F-160). */
const offRoutes = (c) => [
  ...new Set(
    c.routes
      .filter((s) => s.adapter && routeKey(s.adapter, s.route) !== c.planner)
      .map((s) => routeKey(s.adapter, s.route)),
  ),
];

/** Последняя строка `fusion.judged`, за которой легло заявление её шага (прочие — недействительны). */
export function judgedOf(lines) {
  let found = null;
  lines.forEach((l, at) => {
    if (l?.kind !== 'fusion.judged') return;
    const claimed = lines.some(
      (x, j) => j > at && x?.kind === 'step.claimed' && x.data.stepId === l.data.judgeStepId,
    );
    if (claimed) found = { data: l.data };
  });
  return found;
}

/**
 * Блок `fusion`: планировщики, кандидаты, вердикт судьи и пункты. `planners` — настройка, что ушла в дом
 * ядра; `libraryClass` — класс задачи библиотеки (предупреждение, не отказ). Класс, названный ядром
 * не L/XL, — пункты о кандидатах и судье «не измерено» (○) с названным классом: слияние не применимо
 * к задаче, а не сломано.
 */
export function fusionBlockOf(lines, { planners, libraryClass = null }) {
  const cls = classOf(lines);
  const pinned = pinnedIn(lines);
  const warnings = fusionWarningsOf({ libraryClass });
  // Класс ядро не назвало, а библиотека его знает как L/XL (F-90): кандидатов ждали, значит слияние
  // применимо — пункты о кандидатах и судье измеряются, и красный пункт называет сам пропуск класса.
  const classMissing = cls === null && pinned && FUSION_CLASSES.includes(libraryClass);
  const applicable = (cls !== null && FUSION_CLASSES.includes(cls)) || classMissing;
  if (cls !== null && !applicable && !warnings.some((w) => w.includes(`класс задачи ${cls}`)))
    warnings.push(
      `ядро назвало класс ${cls}: планы-кандидаты пишутся только для ${FUSION_CLASSES.join(', ')}`,
    );
  if (cls === null && pinned)
    warnings.push(
      'класс задачи ядро не назвало: слоты кандидатов пропускаются с причиной «класс не решён»',
    );
  const rootUnit = lines.find((l) => l?.kind === 'unit.created')?.data.unitId ?? null;
  const candidates = planners.map((p, i) => candidateOf(lines, i + 1, p, rootUnit));
  const strays = strayAttemptsOf(lines, rootUnit);
  const judged = judgedOf(lines);
  const proposed = candidates.filter((c) => c.outcome === 'done' && (c.units ?? 0) > 0);
  const judge = judged
    ? {
        judgeStepId: judged.data.judgeStepId,
        verdict: judged.data.verdict,
        picked: judged.data.picked,
        from: judged.data.from,
        reasons: judged.data.reasons,
        candidates: judged.data.candidates.map((c) => c.label),
        failed: judged.data.failed.map((f) => ({ label: f.label, reason: f.reason })),
      }
    : null;

  const rows = [];
  const row = (what, ok, detail = '', measured = true) =>
    rows.push({ what, ok: Boolean(ok), detail, ...(measured ? {} : { measured: false }) });
  const gate = applicable ? true : false;
  const notApplicable = `класс ${cls ?? 'не решён'}: кандидаты только для ${FUSION_CLASSES.join(', ')}`;

  row(
    'планировщики названы',
    planners.length > 0 && planners.every((p) => p.adapter),
    planners.map((p) => routeKey(p.adapter, p.route ?? '')).join(', ') ||
      'настройка без планировщиков',
  );
  row(
    'слияние закреплено при создании задачи',
    pinned,
    pinned ? `планировщиков в настройке: ${planners.length}` : 'в task.created нет lead.fusion',
  );
  if (classMissing)
    row(
      'ядро назвало класс задачи',
      false,
      `в журнале нет решения класса, а библиотека назвала ${libraryClass}: кандидатов нет по этой причине`,
    );
  // Шаг кандидата ядро начинает и тогда, когда слот пропущен (пропуск — исход шага): его нет только
  // там, где слияние не дошло до сценария.
  row(
    'слот на планировщика: шаг кандидата начат',
    candidates.every((c) => c.stepId),
    candidates
      .filter((c) => !c.stepId)
      .map((c) => `${c.label}: шага plan-fusion-${c.slot} нет`)
      .join('; ') || `слотов ${candidates.length}`,
  );
  row(
    'кандидаты только у корневой единицы (не на каждый кусок)',
    strays.length === 0,
    strays.length
      ? `${strays.length} лишних: ${strays
          .slice(0, 4)
          .map((s) => `${s.stepDefId}/${String(s.unitId).slice(-6)} ${s.outcome}`)
          .join('; ')}`
      : '',
    gate,
  );
  row(
    'кандидат идёт на своём маршруте (планировщик слота)',
    candidates.every((c) => offRoutes(c).length === 0),
    candidates
      .filter((c) => offRoutes(c).length > 0)
      .map((c) => `${c.label}: ждали ${c.planner}, шёл ${offRoutes(c).join(', ')}`)
      .join('; '),
    gate,
  );
  row(
    'хоть один кандидат сдал план',
    proposed.length > 0,
    `${gate ? '' : `${notApplicable}; `}${candidates
      .map(
        (c) =>
          `${c.label} ${c.outcome}${c.units ? ` (${c.units} кусков)` : ''}${c.outcome === 'failed' || c.outcome === 'skipped' ? `: ${String(c.reason).slice(0, 160)}` : ''}`,
      )
      .join('; ')}`,
    gate,
  );
  row(
    'судья вынес вердикт до заявления своего шага',
    // `judgedOf` берёт только вердикт, за которым легло заявление шага судьи: порядок уже в выборке (F-467).
    judged !== null,
    judge
      ? `${judge.verdict}${judge.picked ? ` ${judge.picked}` : ''}${judge.from.length ? ` из ${judge.from.join(', ')}` : ''}: ${judge.reasons.length} причин`
      : 'строки fusion.judged с заявлением шага нет',
    gate && proposed.length > 0,
  );
  if (judge) {
    const known = new Set(judge.candidates);
    const okVerdict =
      (judge.verdict === 'pick' && judge.picked !== null && known.has(judge.picked)) ||
      (judge.verdict === 'merge' &&
        judge.from.length > 0 &&
        judge.from.every((f) => known.has(f))) ||
      (judge.verdict === 'own' && judge.picked === null && judge.from.length === 0);
    row(
      'вердикт согласован с кандидатами',
      okVerdict,
      okVerdict
        ? ''
        : `${judge.verdict}: picked ${judge.picked}, from ${judge.from.join(',')}, кандидаты ${[...known].join(',')}`,
    );
    const seen = new Set(proposed.map((c) => c.label));
    row(
      'кандидаты вердикта совпадают с журналом',
      seen.size === known.size && [...seen].every((s) => known.has(s)),
      `в журнале ${[...seen].join(',') || '—'}, в вердикте ${[...known].join(',') || '—'}`,
    );
    // Судья — шаг плана на D, не сеанс кандидата: его сеанс идёт не на маршруте ни одного планировщика.
    // Сеансов у шага судьи может быть несколько (повтор после отказа): судится каждый, а не первый (F-468).
    const judgeSessions = lines.filter(
      (l) => l?.kind === 'session.started' && l.data.stepId === judge.judgeStepId,
    );
    const routeOf = (l) => routeKey(l.data.adapter, l.data.route?.id);
    const onPlanner = judgeSessions.some((l) =>
      planners.some((p) => routeKey(p.adapter, p.route ?? '') === routeOf(l)),
    );
    row(
      'судья — шаг плана на D, не на планировщике',
      judgeSessions.length > 0 && !onPlanner,
      judgeSessions.length
        ? [...new Set(judgeSessions.map(routeOf))].join(', ')
        : 'сеанса шага судьи нет',
    );
  }
  return {
    planners: planners.map((p, i) => ({ label: label(i + 1), ...p })),
    ...(libraryClass !== null ? { libraryClass } : {}),
    class: cls,
    pinned,
    warnings,
    candidates,
    strays,
    judge,
    rows,
    passed: rows.every((r) => r.ok || r.measured === false),
  };
}
