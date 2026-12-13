/**
 * Парная ветвь эталона (этап 13, развилка F1 плана выбора моделей): задачи библиотеки, у которых
 * механический кусок понижается, идут ДВАЖДЫ — плечо по умолчанию (механика ступенью ниже) и плечо
 * «потолок» с правкой ведущего проекта `roles.mechanical = { tier: 'ceiling' }`. Пара — по
 * `libraryId`; плечо названо в каталоге прогона и в `run.json`.
 *
 * Правка — в проектный слой настройки ведущего (`lead.projects[<ключ репозитория>]`), а не в
 * умолчания машины: ядро прибивает профилем запуска задачи профиль ПРОЕКТА (`roleRowOf`,
 * routing-facts.ts), и строка роли из `lead.defaults` тогда не действует вовсе. Ключ репозитория
 * считают те же функции ядра, что и оценка (`workTreeOf` + `repoKeyOf`), а не копия.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

export const PAIR_VARIANT = 'mech-ceiling';
/** Задачи эталона с механическими кусками, которые понижаются (F1): только у них есть пара. */
export const PAIRED_TASKS = Object.freeze(['ts-l-01', 'ts-l-02', 'ts-m-01']);
/** Правка ведущего проекта плеча «потолок» — ровно то, что решил владелец. */
export const MECH_CEILING_PATCH = Object.freeze({
  roles: Object.freeze({ mechanical: Object.freeze({ tier: 'ceiling' }) }),
});

export const isPairedTask = (task) => PAIRED_TASKS.includes(task);

/** Плечо «потолок» к плечу по умолчанию: `baseline` → `baseline-mech-ceiling`. */
export function pairedArmOf(arm) {
  return `${arm}-${PAIR_VARIANT}`;
}

/** Наложение настройки ядра стенда: правка проекта под его ключом. */
export function leadProjectOverlay(repoKey, patch = MECH_CEILING_PATCH) {
  if (!repoKey) throw new Error('правке проекта нужен ключ репозитория');
  return { lead: { projects: { [repoKey]: structuredClone(patch) } } };
}

/**
 * Наложение настройки ядра прогона: плечо (`--config-overlay`), своя модель (P11) и, у плеча
 * «потолок», правка проекта — по порядку, слиянием `merge` (`mergeOverlay` стенда). Ничего — null.
 */
export function runOverlay({ armOverlay = null, localOverlay = null, ceiling, repoKey, merge }) {
  const parts = [armOverlay, localOverlay, ceiling ? leadProjectOverlay(repoKey) : null];
  return parts.filter(Boolean).reduce((acc, o) => merge(acc, o), null);
}

/**
 * Потолок ожидания задачи прогона в минутах, когда `--minutes` не назван. Сухой путь с заглушкой —
 * 15: шаг отвечает за секунды. Сухой путь входом CLI (`--dry-cli-route`) — 60: каждый шаг поднимает
 * настоящий CLI, а сухой план пары (`--dry-mech-plan`) даёт XL три дочерние задачи по 3–4 куска.
 * Сухая пара a2 на ts-l-01: плечо «потолок» шло 24 мин, хотя 4 куска из 12 встали рано; плечо по
 * умолчанию упёрлось в 25 мин, когда третий ребёнок ещё собирал свои куски. Настоящий путь — бюджет
 * задачи ×2, своей модели — ×3.
 */
export function runMinutesOf({ dry, dryCliRoute = false, local = false, budgetMinutes }) {
  if (dry) return dryCliRoute ? 60 : 15;
  return budgetMinutes * (local ? 3 : 2);
}

/** Пресет прогона по умолчанию — тот, на котором идёт эталон, если библиотека не назвала иной. */
export const DEFAULT_PRESET = 'lead';
/** Ожидание шага вмешательств по умолчанию (`--wait-minutes`), минут: сухой и настоящий путь. */
export const DEFAULT_WAIT_MINUTES = Object.freeze({ dry: 5, real: 20 });
export const waitMinutesOf = (opts) =>
  Number(opts['wait-minutes'] ?? (opts.dry ? DEFAULT_WAIT_MINUTES.dry : DEFAULT_WAIT_MINUTES.real));

/** Ключ репозитория — так, как его посчитает оценка ядра для этой папки. */
export async function coreRepoKey(repoDir, repo) {
  const core = (rel) => pathToFileURL(join(repo, 'apps/core/src', rel)).href;
  const { workTreeOf } = await import(core('platform/git/common-dir.ts'));
  const { repoKeyOf } = await import(core('conductor/estimate/estimate.ts'));
  const tree = await workTreeOf(repoDir);
  if (!('value' in tree))
    throw new Error(`${repoDir}: не рабочая копия git (${JSON.stringify(tree)})`);
  return repoKeyOf(tree.value.top, tree.value.common);
}

/** Плечо эталона (`baseline`, `baseline-r2`): у задач с парой оно идёт обоими плечами само. */
export const isBaselineArm = (arm) => /^baseline(?:-r\d+)?$/.test(arm);

/**
 * Какие прогоны идут на один вызов: плечо эталона задачи с парой — оба плеча подряд (`--pair auto`,
 * умолчание; `--pair on` — то же у любого плеча, `--pair off` — только первое, без суда пары),
 * `--mech-ceiling` — только второе, `--pair default` — только первое КАК плечо пары (так его
 * запускает `pairChildArgv`). Иначе — один прогон как был. Возвращает `[{ arm, ceiling, paired }]`
 * или `{ refused }`; `paired` — прогон судится как плечо пары (`pairPassed`).
 */
export function armsOf({ task, arm, mechCeiling = false, pair = 'auto', exclusive = false }) {
  const pairedTask = isPairedTask(task);
  if (mechCeiling) {
    if (!pairedTask)
      return { refused: `плечо «потолок» только у задач с парой (${PAIRED_TASKS.join(', ')})` };
    if (exclusive)
      return { refused: 'плечо «потолок» не идёт с --local-own / --intervene / --sabotage' };
    return [{ arm: pairedArmOf(arm), ceiling: true, paired: true }];
  }
  if (!['auto', 'on', 'off', 'default'].includes(pair))
    return { refused: `--pair ${pair}: нужно auto, on, off или default` };
  if (pair === 'default') {
    if (!pairedTask)
      return { refused: `плечо пары только у задач с парой (${PAIRED_TASKS.join(', ')})` };
    return [{ arm, ceiling: false, paired: true }];
  }
  const paired = pair === 'on' || (pair === 'auto' && isBaselineArm(arm));
  if (!paired || exclusive || !pairedTask) return [{ arm, ceiling: false, paired: false }];
  return [
    { arm, ceiling: false, paired: true },
    { arm: pairedArmOf(arm), ceiling: true, paired: true },
  ];
}

/** Строки суда `tier` механических кусков журнала: то, по чему пара судит своё плечо. */
export function mechanicalTierRows(lines) {
  const out = [];
  for (const l of lines) {
    if (l?.kind !== 'decision' || l.data?.class !== 'tier') continue;
    const o = l.data.output ?? {};
    if (o.role !== 'mechanical') continue;
    out.push({
      unitId: l.unitId ?? null,
      stepId: l.stepId ?? null,
      asked: o.asked ?? null,
      applied: o.applied ?? null,
      roleSource: o.roleSource ?? null,
      model: o.model ?? null,
      refused: o.refused === true,
    });
  }
  return out;
}

/** Ключ репозитория, под которым задача журнала завела свои куски (`task.created`). */
export function journalRepoKeys(lines) {
  const keys = new Set();
  for (const l of lines)
    if (l?.kind === 'task.created')
      for (const r of l.data?.repos ?? []) if (r?.repoKey) keys.add(r.repoKey);
  return [...keys];
}

/**
 * Дошла ли правка до суда маршрута. Плечо «потолок»: ключ правки — ключ задачи, у каждой строки
 * механики — строка проекта `ceiling` и ни одного понижения. Плечо по умолчанию: строк проекта нет и
 * КАЖДАЯ строка механики понижена (`applied: 'lowered'`) — иначе пара сравнивала бы потолок с
 * потолком и ничего не доказывала про F1 (модель прибита человеком, кусок остался на потолке).
 * Без механических строк — не дошла (судить нечего).
 */
export function pairEvidence({ lines, ceiling, repoKey = null }) {
  const rows = mechanicalTierRows(lines);
  const keys = journalRepoKeys(lines);
  const problems = [];
  if (rows.length === 0) problems.push('в журнале нет ни одной строки tier механического куска');
  if (ceiling) {
    if (!keys.includes(repoKey))
      problems.push(`ключ правки ${repoKey} не ключ задачи (${keys.join(', ') || 'нет'})`);
    for (const r of rows) {
      if (r.roleSource !== 'project' || r.asked !== 'ceiling')
        problems.push(
          `${r.unitId}: строка ${r.roleSource ?? '?'}/${r.asked ?? '?'}, а не project/ceiling`,
        );
      if (r.applied === 'lowered') problems.push(`${r.unitId}: понижен под правкой «потолок»`);
    }
  } else {
    for (const r of rows) {
      if (r.roleSource === 'project')
        problems.push(`${r.unitId}: строка проекта в плече по умолчанию`);
      if (r.applied !== 'lowered')
        problems.push(
          `${r.unitId}: ${r.asked ?? '?'}→${r.applied ?? '?'} (${r.roleSource ?? '?'}), а не понижен`,
        );
    }
  }
  return { reached: problems.length === 0, rows, repoKeys: keys, problems };
}

/** Запись пары без механики в настоящем плане: сравнивать плечи нечем, пара не судится. */
export const PAIR_NOT_APPLICABLE = 'not applicable: no mechanical pieces in the real plan';

/**
 * Применима ли пара к плечу: в настоящем прогоне без строк механики (план не дал механических
 * кусков) пары нет — ни красного, ни зелёного. В сухом пустой план механики — дефект сухой модели
 * пары, и он красный.
 */
export const pairApplicable = ({ pair, real }) => !(real && pair?.rows?.length === 0);

/**
 * Прошло ли плечо пары: у задачи с парой блок `pair` есть и правка/понижение дошли (`reached`) —
 * у ОБОИХ плеч; у задачи без пары судить нечего. Настоящий прогон без механики — не судится
 * (`pairApplicable`); механика есть, но не понижена — красный.
 */
export function pairPassed({ paired, pair, real = false }) {
  return !paired || pair?.reached === true || !pairApplicable({ pair, real });
}

/** Строки журналов прогона для пары: задача и её дети (`children/<id>/journal.jsonl`), по порядку. */
export function pairJournalLines(runDir) {
  const journals = [join(runDir, 'task', 'journal.jsonl')];
  const kids = join(runDir, 'children');
  if (existsSync(kids))
    for (const id of readdirSync(kids).sort()) journals.push(join(kids, id, 'journal.jsonl'));
  return journals
    .filter((f) => existsSync(f))
    .flatMap((f) =>
      readFileSync(f, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l)),
    );
}

/**
 * Аргументы двух прогонов-детей пары: свои аргументы без `--pair`/`--arm` (с их значениями), затем
 * плечо и `--pair default` (плечо по умолчанию, судится как плечо пары) или `--mech-ceiling`.
 */
export function pairChildArgv(argv, base) {
  const own = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--pair' || argv[i] === '--arm') i += 1;
    else own.push(argv[i]);
  }
  return [
    { arm: base, argv: [...own, '--arm', base, '--pair', 'default'] },
    { arm: pairedArmOf(base), argv: [...own, '--arm', base, '--mech-ceiling'] },
  ];
}

/** Код выхода пары: 1 — хоть одно плечо красное (или упало без кода), 2 — хоть одно не проверено. */
export function pairExitCode(codes) {
  if (codes.some((c) => c !== 0 && c !== 2)) return 1;
  return codes.includes(2) ? 2 : 0;
}

/** Флаги `proof-run.mjs`: без значения и со значением. Прочие — отказ, а не тихий пропуск. */
const BOOL_FLAGS = Object.freeze({
  '--dry': ['dry', true],
  '--real': ['dry', false],
  '--keep': ['keep', true],
  '--local-own': ['localOwn', true],
  '--mech-ceiling': ['mechCeiling', true],
  '--dry-cli-route': ['dryCliRoute', true],
  '--dry-mech-plan': ['dryMechPlan', true],
  '--dry-dir-plan': ['dryDirPlan', true],
});
const VALUE_FLAGS = Object.freeze([
  'task',
  'repo-task',
  'road',
  'preset',
  'arm',
  'minutes',
  'sabotage',
  'model',
  'quant',
  'intervene',
  'pair',
  'config-overlay',
  'pace-ms',
  'wait-minutes',
]);

/**
 * Разбор аргументов прогона: `{ opts }` или `{ refused }`. Отказ — неизвестный флаг, лишнее слово,
 * флаг без значения, повтор, `--dry` вместе с `--real`, сухие флаги (`--dry-cli-route`,
 * `--dry-mech-plan`) при `--real`, `--pair` при `--local-own` / `--intervene` / `--sabotage` (эти
 * плечи идут одним прогоном). Раньше всё это молча пропускалось.
 */
export function parseRunFlags(argv) {
  const opts = { dry: true, preset: DEFAULT_PRESET, keep: false };
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (seen.has(a)) return { refused: `${a} назван дважды` };
    seen.add(a);
    if (a in BOOL_FLAGS) {
      const [key, value] = BOOL_FLAGS[a];
      opts[key] = value;
    } else if (a.startsWith('--') && VALUE_FLAGS.includes(a.slice(2))) {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) return { refused: `${a}: нет значения` };
      opts[a.slice(2)] = v;
      i += 1;
    } else return { refused: `неизвестный аргумент ${a}` };
  }
  if (seen.has('--dry') && seen.has('--real')) return { refused: '--dry и --real вместе не идут' };
  if (!opts.dry)
    for (const f of ['--dry-cli-route', '--dry-mech-plan'])
      if (seen.has(f)) return { refused: `${f} — только у сухого прогона, не с --real` };
  if (opts.pair !== undefined && (opts.localOwn || opts.intervene || opts.sabotage))
    return { refused: '--pair не идёт с --local-own / --intervene / --sabotage: это плечо одно' };
  if (seen.has('--dry-dir-plan')) {
    if (opts['repo-task'] === undefined)
      return {
        refused:
          '--dry-dir-plan — только у --repo-task: план по каталогам нужен задаче настоящего репозитория',
      };
    if (!opts.dry) return { refused: '--dry-dir-plan — только у сухого прогона, не с --real' };
  }
  if (opts['repo-task'] !== undefined) {
    if (opts.task !== undefined)
      return {
        refused: '--repo-task и --task вместе не идут: задача либо из библиотеки, либо из каталога',
      };
    // Задача настоящего репозитория идёт одним прогоном дорогой launch: пара, плечо своей модели,
    // вмешательства, порча эталона и сухие планы библиотеки к ней не относятся (эталона нет).
    for (const f of [
      '--pair',
      '--local-own',
      '--intervene',
      '--sabotage',
      '--mech-ceiling',
      '--dry-mech-plan',
      '--dry-cli-route',
      '--preset',
    ])
      if (seen.has(f))
        return {
          refused: `--repo-task не идёт с ${f}: у задачи настоящего репозитория нет такого плеча`,
        };
  }
  return { opts };
}

/**
 * Флаги прогона, от которых зависит, годится ли он в эталон, — блок `flags` в run.json: заморозка
 * читает его (`baselineProblems` в manifest.mjs), а не угадывает по имени плеча. Раньше порча
 * (`--sabotage`) в run.json не попадала вовсе, и прогон `--sabotage drop-ref --arm baseline` был
 * неотличим от эталонного. Наложение — только имя файла: путь локальный. Пресет, дорога и время
 * (`minutes` — сколько прогон ждёт задачу, `waitMinutes` — шаг вмешательств) — ДЕЙСТВУЮЩИЕ значения
 * прогона (`run`: что вышло после умолчаний), а не только названные флагом: прогон `--preset solo`,
 * `--road queue` или урезанный `--minutes 5` меряет не то, что эталон, и раньше это не было видно.
 */
export function runFlagsOf(opts, { road, minutes, waitMinutes } = {}) {
  const overlay = opts['config-overlay'];
  const explicitMinutes = opts.minutes === undefined ? null : Number(opts.minutes);
  return {
    dry: opts.dry === true,
    dryCliRoute: opts.dryCliRoute === true,
    dryMechPlan: opts.dryMechPlan === true,
    localOwn: opts.localOwn === true,
    sabotage: opts.sabotage ?? null,
    intervene: opts.intervene ?? null,
    configOverlay: overlay ? overlay.split(/[\\/]/).at(-1) : null,
    preset: opts.preset ?? null,
    road: road ?? opts.road ?? null,
    minutes: minutes ?? explicitMinutes,
    waitMinutes: waitMinutes ?? waitMinutesOf(opts),
  };
}

/**
 * Шапка run.json прогона (`meta` сбора): плечо, режим, дорога, время, происхождение и флаги
 * (`runFlagsOf`) — по ним заморозка решает, годится ли прогон в эталон, а не по имени плеча.
 * Вмешательства и своя модель — своими блоками, только когда были.
 * `suspendedMs` — сон машины за прогон (`machineSleepMs`, run-evidence.mjs): `wallMs` его включает,
 * `awakeMs` = `wallMs` − сон. Не измерен (null) — обоих полей нет, как у прогонов до записи сна.
 */
export function runMetaOf({
  arm,
  opts,
  road,
  minutes = null,
  started,
  now = Date.now(),
  provenance,
  interventions = null,
  local = null,
  suspendedMs = null,
}) {
  const wallMs = now - started;
  return {
    arm,
    mode: opts.dry ? 'dry' : 'real',
    road,
    preset: opts.preset,
    startedAt: started,
    wallMs,
    ...(typeof suspendedMs === 'number'
      ? { suspendedMs, awakeMs: Math.max(0, wallMs - suspendedMs) }
      : {}),
    provenance,
    flags: runFlagsOf(opts, { road, minutes, waitMinutes: waitMinutesOf(opts) }),
    ...(interventions ? { interventions } : {}),
    ...(local ? { local: { mode: local.mode, model: local.modelId } } : {}),
  };
}
