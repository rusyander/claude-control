/**
 * Заморозка эталона доказательства (этап 13, план §6) и его сверка. Эталон — каталоги прогонов одного
 * плеча, по одному на задачу библиотеки, все на ОДНОМ коде (`provenance.treeSha`; у добавочного
 * плеча P7 деревья могут различаться только обвязкой `tools/qa/` — `treeProblems`), плюс
 * `MANIFEST.json` с sha256 каждого файла, библиотеки и генератора репозиториев. Этап 18 первым делом
 * зовёт сверку: любое расхождение — эталон испорчен или библиотека сдвинулась, сравнивать нельзя.
 *
 * `tier-inputs.scrubbed.jsonl` — входы суда `tier` всех прогонов одной лентой (у строки — `libraryId`,
 * абсолютные пути заменены на `<abs>/<имя>`): золотой вход P198 этапа 18. Строки плеча «потолок»
 * пары — там же, с `arm` и `variant: 'mech-ceiling'`; строки без `variant` — плечо эталона.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, relative } from 'node:path';
import {
  DEFAULT_PRESET,
  DEFAULT_WAIT_MINUTES,
  isBaselineArm,
  isPairedTask,
  MECH_CEILING_PATCH,
  mechanicalTierRows,
  PAIR_NOT_APPLICABLE,
  PAIR_VARIANT,
  PAIRED_TASKS,
  pairedArmOf,
  pairJournalLines,
  runFlagsOf,
  runMinutesOf,
} from './pair.mjs';
import { CORE_LOG_FILE, sleepProblem } from './run-evidence.mjs';

export const MANIFEST_VERSION = 1;
export const MANIFEST_FILE = 'MANIFEST.json';
export const SCRUBBED_FILE = 'tier-inputs.scrubbed.jsonl';
/** Плечо живых вмешательств (`proof-run --intervene`): его прогоны в эталон не идут никогда. */
export const INTERVENTIONS_ARM = 'interventions';

export function hashFile(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** Все файлы под каталогом — относительные пути с `/`, по порядку. */
export function filesUnder(dir) {
  const out = [];
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(relative(dir, p).replace(/\\/g, '/'));
    }
  };
  walk(dir);
  return out;
}

/** Отпечаток каталога: пути и содержимое, порядок не зависит от ОС. */
export function hashTree(dir) {
  const h = createHash('sha256');
  for (const rel of filesUnder(dir)) {
    h.update(rel);
    h.update('\0');
    h.update(hashFile(join(dir, rel)));
    h.update('\0');
  }
  return h.digest('hex');
}

const ABS = /(?:[A-Za-z]:[\\/]|\/(?:home|tmp|Users|var|private)\/)[^"\s]*/g;

/**
 * Строка входа суда без абсолютных путей: `<abs>/<последнее имя>`. `extra` — метки строки
 * (у плеча «потолок» пары — `arm` и `variant`, чтобы лента не смешала его входы с эталонными).
 */
export function scrubLine(line, libraryId, extra = {}) {
  const scrubbed = line.replace(
    ABS,
    (m) => `<abs>/${basename(m.replace(/\\\\/g, '/').replace(/\\/g, '/'))}`,
  );
  const obj = JSON.parse(scrubbed);
  return JSON.stringify({ libraryId, ...extra, ...obj });
}

function readRun(runDir) {
  const file = join(runDir, 'run.json');
  if (!existsSync(file)) throw new Error(`${runDir}: нет run.json`);
  return JSON.parse(readFileSync(file, 'utf8'));
}

/** Задачи библиотеки — имена её каталогов, по порядку: набор, который эталон обязан покрыть. */
export function libraryTasks(libraryDir) {
  return readdirSync(libraryDir)
    .filter((name) => statSync(join(libraryDir, name)).isDirectory())
    .sort();
}

/**
 * Имя плеча без регистра: каталог плеча на Windows и macOS не различает `Baseline` и `baseline`,
 * и раньше `--arm Baseline` с сухим прогоном морозился мимо резерва имён эталона в тот же каталог.
 * Все сверки имён плеча (резерв, «потолок», вмешательства, каталог против плеча) идут по ключу.
 */
const armKey = (arm) => String(arm ?? '').toLowerCase();
const sameArm = (a, b) => armKey(a) === armKey(b);
const isCeilingArm = (arm) => armKey(arm).endsWith(`-${PAIR_VARIANT}`);

/** Прогон плеча «потолок»: по блоку пары или по имени плеча. */
const isCeilingRun = (run) => run.pair?.variant === PAIR_VARIANT || isCeilingArm(run.arm);

const FLAG_KEYS = Object.keys(runFlagsOf({}));
/** Параметры прогона, которые сверяются с библиотекой: без значения — как без блока `flags`. */
const PARAM_KEYS = Object.freeze(['preset', 'road', 'minutes', 'waitMinutes']);

/**
 * Умолчания настоящего прогона задачи по её записи в библиотеке (`<libraryDir>/<id>/task.json`):
 * пресет (запись не называет — `DEFAULT_PRESET`), дорога (`entry`), время прогона (бюджет ×2,
 * `runMinutesOf`) и ожидание шага вмешательств. `null` — записи нет.
 */
export function libraryDefaultsOf(libraryDir, id) {
  const file = libraryDir && id ? join(libraryDir, id, 'task.json') : null;
  if (!file || !existsSync(file)) return null;
  const task = JSON.parse(readFileSync(file, 'utf8'));
  const budget = task.budget?.minutes;
  return {
    preset: task.preset ?? DEFAULT_PRESET,
    road: task.entry ?? null,
    minutes: Number.isFinite(budget) ? runMinutesOf({ dry: false, budgetMinutes: budget }) : null,
    waitMinutes: DEFAULT_WAIT_MINUTES.real,
  };
}

/** Пресет, дорога и время прогона против умолчаний задачи в библиотеке (`libraryDefaultsOf`). */
function paramProblems(run, flags, lib) {
  const why = [];
  if (!lib) {
    why.push(
      `нет записи задачи ${run.libraryTask ?? '?'} в библиотеке — пресет, дорогу и время не сверить`,
    );
    return why;
  }
  if (flags.preset != null && flags.preset !== lib.preset)
    why.push(`пресет ${flags.preset}, а у задачи в библиотеке ${lib.preset} — меряет не то`);
  if (flags.road != null) {
    if (lib.road === null) why.push('у задачи в библиотеке нет entry — дорогу не сверить');
    else if (flags.road !== lib.road)
      why.push(`дорога ${flags.road}, а у задачи в библиотеке ${lib.road} — меряет не то`);
  }
  for (const [key, flag] of [
    ['minutes', '--minutes'],
    ['waitMinutes', '--wait-minutes'],
  ]) {
    if (flags[key] == null) continue;
    if (lib[key] === null)
      why.push(`у задачи в библиотеке нет budget.minutes — ${flag} не сверить`);
    else if (!(Number(flags[key]) >= lib[key]))
      why.push(
        `${flag} ${flags[key]} меньше умолчания задачи ${lib[key]} — урезанный прогон, не эталон`,
      );
  }
  // Шапка run.json и блок flags пишутся из одного прогона: расхождение — правка руками.
  for (const key of ['preset', 'road'])
    if (run[key] !== undefined && flags[key] != null && run[key] !== flags[key])
      why.push(`run.${key} ${run[key]} и flags.${key} ${flags[key]} расходятся`);
  return why;
}

/**
 * Почему прогон не эталон (плечо `baseline`, `baseline-rN`): эталон — только настоящий прогон CLI
 * на настройке по умолчанию, на чистом дереве. Раньше заморозка читала одно имя плеча, и сухой
 * прогон, прогон своей модели или порча с `--arm baseline` ложились в эталон; пресет, дорога и
 * время прогона не сверялись вовсе. Чего нет в run.json, того не допускаем: прогон без блока
 * `flags` или без пресета, дороги и времени в нём отказан с причиной. `lib` — умолчания задачи
 * (`libraryDefaultsOf`); без них прогон не сверить — тоже отказ.
 */
export function baselineProblems(run, lib) {
  const why = [];
  if (run.mode !== 'real')
    why.push(
      run.mode === undefined
        ? 'в run.json нет mode — настоящий ли прогон, не видно'
        : `режим ${run.mode}, а эталон — только настоящий прогон (--real)`,
    );
  if (run.local)
    why.push(`прогон своей модели (local-own, ${run.local.mode ?? '?'}) — не эталон CLI`);
  const flags = run.flags;
  if (!flags || typeof flags !== 'object')
    why.push(
      'в run.json нет flags — прогон до записи флагов: порча (--sabotage) и прочие флаги не видны',
    );
  else {
    const absent = FLAG_KEYS.filter(
      (k) => !(k in flags) || (PARAM_KEYS.includes(k) && flags[k] == null),
    );
    if (absent.length) why.push(`в flags нет ${absent.join(', ')}`);
    why.push(...paramProblems(run, flags, lib));
    if (flags.sabotage)
      why.push(`порча --sabotage ${flags.sabotage} — проверка проверки, не эталон`);
    if (flags.localOwn && !run.local) why.push('флаг --local-own — не эталон CLI');
    const dryFlags = ['dry', 'dryCliRoute', 'dryMechPlan'].filter((k) => flags[k]);
    if (dryFlags.length) why.push(`сухие флаги ${dryFlags.join(', ')}`);
    // Флаги этапа 18 пишет сборщик (`delegationFlagsOf`), а не `runFlagsOf`, и ключей может не быть у
    // прогонов до этапа — отсутствие не отказ; названный делегат или принудительная передача — отказ.
    if (flags.delegate != null)
      why.push(`делегат --delegate ${flags.delegate} — прогон плеча делегата, не эталон CLI`);
    if (flags.forceHandoff === true)
      why.push('принудительная передача --force-handoff — прогон плеча передачи, не эталон CLI');
    if (flags.fusion === true)
      why.push('слияние планов --fusion — прогон плеча слияния, не эталон CLI');
    if (flags.intervene) why.push(`вмешательства --intervene ${flags.intervene} (P9)`);
    if (flags.configOverlay)
      why.push(
        `наложение настройки --config-overlay ${flags.configOverlay} — эталон идёт на настройке по умолчанию`,
      );
  }
  if (!run.provenance?.claudeVersion)
    why.push('нет provenance.claudeVersion — настоящий прогон пишет версию CLI');
  if (!run.provenance?.userLayer)
    why.push('нет provenance.userLayer — настоящий прогон пишет отпечаток слоя человека');
  if (run.provenance?.dirty)
    why.push('прогон на грязном дереве — эталон только на коммите (--allow-dirty не у эталона)');
  return why;
}

/**
 * Имя плеча из семьи эталона (`baseline…` в любом регистре, кроме «потолка»): такие имена
 * зарезервированы. Плечом эталона годится только `baseline` / `baseline-rN` строчными
 * (`isBaselineArm`); `baseline-final` или `Baseline` с сухим прогоном раньше морозились и сверялись
 * как обычное плечо, мимо проверок эталона.
 */
const isBaselineNamed = (arm) => /^baseline/i.test(String(arm ?? '')) && !isCeilingArm(arm);
export const reservedArmProblem = (arm) =>
  isBaselineNamed(arm) && !isBaselineArm(arm)
    ? `плечо ${arm}: имена baseline… зарезервированы за эталоном — плечо эталона только baseline или baseline-rN`
    : null;

/** Плечи добавочных прогонов P7: повтор (шум), один агент, последовательный запасной ход. */
export const EXTRAS_ARMS = Object.freeze(['extras-solo', 'extras-fallback', 'extras-noise']);

/**
 * Почему прогон не годится в добавочное плечо P7 (пустой список — годится; плечо вне `EXTRAS_ARMS` — не
 * судится). Сухой, грязный, порченый или со сторонней настройкой прогон не меряет ничего, поэтому
 * каждое плечо — это `baselineProblems` (настоящий CLI, чистое дерево, пресет и дорога задачи) с ровно
 * одним законным отличием, которое плечо и меряет:
 * `extras-noise` — без отличий (повтор эталона на той же настройке); `extras-fallback` — обязательное
 * наложение настройки (`--config-overlay`); `extras-solo` — пресет `solo` и пройденные пункты `solo:`.
 */
export function extrasProblems(run, arm, lib) {
  const key = armKey(arm);
  if (!EXTRAS_ARMS.includes(key)) return [];
  if (key === 'extras-noise') return baselineProblems(run, lib);
  const flags = run.flags && typeof run.flags === 'object' ? { ...run.flags } : run.flags;
  if (key === 'extras-fallback') {
    const why = [];
    if (!flags?.configOverlay)
      why.push('у плеча extras-fallback нет --config-overlay — запасной ход без наложения очереди');
    if (flags && typeof flags === 'object') flags.configOverlay = null;
    return [...why, ...baselineProblems({ ...run, flags }, lib)];
  }
  const why = [];
  if (run.preset !== 'solo')
    why.push(`пресет ${run.preset ?? '?'}, а плечо extras-solo — только прогон --preset solo`);
  const checks = run.solo?.checks;
  if (!run.solo) why.push('в run.json нет блока solo — прогон не судился пунктами одного агента');
  else if (!Array.isArray(checks) || checks.length === 0)
    why.push('в блоке solo нет пунктов проверки');
  else
    for (const c of checks)
      if (c.ok === false)
        why.push(`пункт solo ${c.what} красный${c.detail ? ` — ${c.detail}` : ''}`);
  // Пресет solo — законное отличие плеча: сверка с умолчанием задачи идёт по пресету библиотеки.
  if (flags && typeof flags === 'object' && flags.preset === 'solo' && lib)
    flags.preset = lib.preset;
  const judged = { ...run, ...(run.preset === 'solo' && lib ? { preset: lib.preset } : {}), flags };
  return [...why, ...baselineProblems(judged, lib)];
}

/**
 * Почему прогон не годится в заморозку плеча `arm` (пустой список — годится). Основной прогон:
 * не «потолок» (блок пары или имя `…-mech-ceiling`), своего плеча (а не сухой, a2-* или другой
 * повтор). Прогон пары (`paired`): плеча `<arm>-mech-ceiling`. Оба: без вмешательств (P9), с
 * происхождением и деревом кода (`treeSha` — без него сверка «один код» слепа), не оборванные сном
 * машины (срок прогона истёк во сне — `sleepProblem`; прогон без `suspendedMs` судится как раньше),
 * у плеча эталона — `baselineProblems` против умолчаний задачи в библиотеке `libraryDir`.
 */
export function admissionProblems(run, { arm, paired = false, libraryDir = null }) {
  const why = [];
  if (paired) {
    if (!sameArm(run.arm, pairedArmOf(arm)))
      why.push(`плечо ${run.arm ?? '?'}, а пара плеча ${arm} — ${pairedArmOf(arm)}`);
  } else if (isCeilingRun(run))
    why.push(
      `прогон плеча «потолок» (${run.arm ?? '?'}) — не основной прогон: он идёт парой (--paired-from)`,
    );
  else if (!sameArm(run.arm, arm))
    why.push(`прогон плеча ${run.arm ?? '?'}, а морозится плечо ${arm}`);
  if (sameArm(run.arm, INTERVENTIONS_ARM) || run.interventions)
    why.push('прогон с вмешательствами (P9) — не эталон');
  if (!run.provenance) why.push('в run.json нет provenance (прогон до этапа §6)');
  else if (!run.provenance.treeSha)
    why.push('нет provenance.treeSha — без дерева кода сверка «один код» не работает');
  const slept = sleepProblem(run);
  if (slept) why.push(slept);
  const reserved = reservedArmProblem(arm);
  if (reserved) why.push(reserved);
  if (isBaselineNamed(arm))
    why.push(...baselineProblems(run, libraryDefaultsOf(libraryDir, run.libraryTask)));
  else why.push(...extrasProblems(run, arm, libraryDefaultsOf(libraryDir, run.libraryTask)));
  return why;
}

/**
 * Выбор прогонов каталога плеча: на задачу — ПОСЛЕДНИЙ ГОДНЫЙ (`admissionProblems`) по времени
 * начала `run.startedAt`; имя каталога — только при равном времени. Раньше порядок решало имя
 * `<task>-<stamp>`, и переименованная копия старого прогона, встав в конец, вытесняла новый. Если
 * у кандидата задачи времени начала нет, порядок у этой задачи — по имени каталога, и запись
 * выбора называет это (`orderedBy: 'name'`, `noStartedAt`). Раньше брался просто последний, и
 * новый сухой прогон молча вытеснял старый настоящий. `selection` — задачи, где выбирать было из
 * чего или не из чего: выбранный, прочие годные (их тоже можно было взять — неоднозначность
 * названа) и отвергнутые с причинами.
 */
export function pickRunDirs(armDir, { arm, paired = false, libraryDir = null }) {
  const byTask = new Map();
  for (const name of readdirSync(armDir).sort()) {
    const dir = join(armDir, name);
    if (!statSync(dir).isDirectory() || !existsSync(join(dir, 'run.json'))) continue;
    const run = readRun(dir);
    const list = byTask.get(run.libraryTask) ?? [];
    // proof-run пишет startedAt числом (Date.now(), runMetaOf); иное — как нет времени начала.
    const at = typeof run.startedAt === 'number' ? run.startedAt : NaN;
    list.push({
      dir,
      at: Number.isFinite(at) ? at : null,
      why: admissionProblems(run, { arm, paired, libraryDir }),
    });
    byTask.set(run.libraryTask, list);
  }
  const dirs = [];
  const selection = [];
  for (const [libraryId, list] of byTask) {
    const noStartedAt = list.filter((c) => c.at === null).map((c) => basename(c.dir));
    // Имена уже по порядку (sort выше): сортировка устойчива, при равном времени решает имя.
    if (!noStartedAt.length) list.sort((a, b) => a.at - b.at);
    const fit = list.filter((c) => c.why.length === 0);
    const chosen = fit.at(-1) ?? null;
    if (chosen) dirs.push(chosen.dir);
    if (list.length > 1 || !chosen)
      selection.push({
        libraryId,
        ...(paired ? { variant: PAIR_VARIANT } : {}),
        chosen: chosen ? basename(chosen.dir) : null,
        ...(noStartedAt.length && list.length > 1 ? { orderedBy: 'name', noStartedAt } : {}),
        alsoAdmissible: fit.slice(0, -1).map((c) => basename(c.dir)),
        refused: list
          .filter((c) => c.why.length)
          .map((c) => ({ source: basename(c.dir), reasons: c.why })),
      });
  }
  return { dirs, selection };
}

/**
 * План механики прогона задачи с парой — по ДВУМ записям: `run.pair.rows` (план, записанный
 * proof-run) и строки суда `tier` роли `mechanical` в журналах прогона. `mechanical` — механика есть
 * хоть в одной; `notApplicable` — настоящий прогон, где обе записи есть и обе пусты; иначе
 * `unknown` — почему «не применима» не решить (нет `run.pair.rows`, нет `task/journal.jsonl`).
 * Раньше решали одни журналы: прогон, чей `run.pair` называл непониженную механику, без журналов
 * в каталоге морозился как «не применима».
 */
export function pairPlanOf(dir, run) {
  const recorded = Array.isArray(run.pair?.rows) ? run.pair.rows.length : null;
  const journal = existsSync(join(dir, 'task', 'journal.jsonl'))
    ? mechanicalTierRows(pairJournalLines(dir)).length
    : null;
  if (recorded > 0 || journal > 0) return { mechanical: true, unknown: [] };
  const unknown = [];
  if (recorded === null) unknown.push('в run.json нет pair.rows — записанного плана механики нет');
  if (journal === null) unknown.push('нет task/journal.jsonl — журналы плана не сверить');
  return {
    mechanical: false,
    notApplicable: run.mode === 'real' && unknown.length === 0,
    unknown,
  };
}

/**
 * Отказы пары (F1): прогон плеча «потолок» — только задачи с парой, своего плеча
 * (`<arm>-mech-ceiling`), с доказательством, что правка дошла до суда маршрута (`run.pair.reached`),
 * один на задачу и при прогоне плеча эталона той же задачи. Задача, которая идёт парой (есть
 * «потолок» или `requirePairs`), — прогон плеча по умолчанию с блоком пары `default`, у которого
 * понижение показано (`reached`): иначе пара сравнивает потолок с потолком. `requirePairs` — у
 * каждой задачи с парой в эталоне есть второе плечо. У плеча эталона механика, которая есть, но не
 * понижена, красная и без «потолка» (`--allow-unpaired` снимает только второе плечо).
 * `notApplicable` — задачи, у настоящего прогона которых механики нет вовсе: пара к ним не
 * применима (`PAIR_NOT_APPLICABLE`), не судится и второго плеча не требует.
 */
export function pairProblems({
  runs,
  paired,
  arm,
  requirePairs = false,
  notApplicable = new Set(),
  mechanical = new Set(),
  selection = [],
}) {
  const problems = [];
  const base = new Set(runs.map(({ run }) => run.libraryTask));
  const ceilingOf = new Set(paired.map(({ run }) => run.libraryTask));
  for (const { dir, run } of runs) {
    const id = run.libraryTask;
    if (!isPairedTask(id) || notApplicable.has(id)) continue;
    const judged = requirePairs || ceilingOf.has(id) || (isBaselineArm(arm) && mechanical.has(id));
    if (!judged) continue;
    if (run.pair?.variant !== 'default' || run.pair?.reached !== true)
      problems.push(
        `${dir}: плечо по умолчанию задачи ${id} не показало понижения механики (${(run.pair?.problems ?? ['нет блока pair']).join('; ')})`,
      );
  }
  const seen = new Set();
  for (const { dir, run } of paired) {
    const id = run.libraryTask;
    if (!isPairedTask(id))
      problems.push(`${dir}: у задачи ${id} нет пары (${PAIRED_TASKS.join(', ')})`);
    if (run.pair?.variant !== PAIR_VARIANT || run.pair?.reached !== true)
      problems.push(
        `${dir}: правка «потолок» не дошла до суда маршрута (${(run.pair?.problems ?? ['нет блока pair']).join('; ')})`,
      );
    if (!base.has(id)) problems.push(`${id}: плечо «потолок» без прогона плеча ${arm}`);
    if (seen.has(id)) problems.push(`${id}: два прогона плеча «потолок»`);
    seen.add(id);
  }
  if (requirePairs)
    for (const id of base)
      if (isPairedTask(id) && !seen.has(id) && !notApplicable.has(id)) {
        const refused = selection.find((s) => s.libraryId === id && s.variant)?.refused ?? [];
        const why = refused.map((r) => `${r.source}: ${r.reasons.join('; ')}`).join(' | ');
        problems.push(
          `${id}: нет второго плеча пары (${pairedArmOf(arm)})${why ? ` — отвергнуты: ${why}` : ''}`,
        );
      }
  return problems;
}

/**
 * Набор задач эталона против библиотеки. У плеча эталона — каждая задача библиотеки, кроме
 * названных `allowMissing` (`--allow-missing`, имена ложатся в манифест); раньше эталон из 2 задач
 * из 22 морозился и сверялся молча. Названная пропущенной, но с прогоном, или не задача библиотеки
 * — отказ: запись должна быть правдой. У любого плеча прогон задачи не из библиотеки — отказ.
 * `selection` (`pickRunDirs`) дописывает к пропущенной задаче, чем отвергнуты её прогоны.
 */
export function taskSetProblems({ runs, arm, libraryDir, allowMissing = [], selection = [] }) {
  const expected = libraryTasks(libraryDir);
  const known = new Set(expected);
  const have = new Set(runs.map(({ run }) => run.libraryTask));
  const named = new Set(allowMissing);
  const problems = [];
  for (const id of have) if (!known.has(id)) problems.push(`${id}: задачи нет в библиотеке`);
  if (!isBaselineArm(arm)) {
    if (named.size) problems.push(`--allow-missing только у плеча эталона, а плечо ${arm}`);
    return problems;
  }
  for (const id of named) {
    if (!known.has(id)) problems.push(`--allow-missing ${id}: нет такой задачи в библиотеке`);
    else if (have.has(id)) problems.push(`--allow-missing ${id}: прогон задачи есть — не пропуск`);
  }
  const absent = expected.filter((id) => !have.has(id) && !named.has(id));
  for (const id of absent) {
    const refused = selection.find((s) => s.libraryId === id && !s.variant)?.refused ?? [];
    const why = refused.map((r) => `${r.source}: ${r.reasons.join('; ')}`).join(' | ');
    problems.push(`${id}: нет годного прогона${why ? ` (отвергнуты — ${why})` : ''}`);
  }
  if (absent.length)
    problems.push(
      `эталон без ${absent.length} из ${expected.length} задач библиотеки — неполный эталон только с --allow-missing ${absent.join(',')}`,
    );
  return problems;
}

/** Строки-записи манифеста для человека: пропущенные задачи, выбор прогонов, пары «не применима». */
export function manifestNotes(manifest) {
  const notes = [];
  if (manifest.dirty)
    notes.push(
      `заморожено на грязном дереве (dirty, --allow-dirty): treeSha ${manifest.treeSha ?? '?'} — не коммит`,
    );
  if (manifest.missing?.length)
    notes.push(`неполный эталон: без ${manifest.missing.join(', ')} (названо при заморозке)`);
  for (const s of manifest.selection ?? []) {
    const what = s.variant ? `${s.libraryId} (${s.variant})` : s.libraryId;
    if (s.orderedBy === 'name')
      notes.push(
        `${what}: у ${s.noStartedAt.join(', ')} нет run.startedAt числом — «последний» выбран по имени каталога, не по времени начала`,
      );
    if (s.alsoAdmissible.length)
      notes.push(
        `${what}: годных прогонов несколько — взят последний ${s.chosen}, не взяты ${s.alsoAdmissible.join(', ')}`,
      );
    for (const r of s.refused)
      notes.push(`${what}: отвергнут ${r.source} — ${r.reasons.join('; ')}`);
  }
  for (const p of manifest.pairsNotApplicable ?? [])
    notes.push(
      `пара ${p.libraryId}: ${p.reason}${p.ceilingSource ? ` (прогон «потолок» ${p.ceilingSource} не заморожен)` : ''}`,
    );
  return notes;
}

/** Обвязка харнесса: её правка между прогонами добавочного плеча не меняет измеряемый код. */
export const HARNESS_DIR = 'tools/qa/';

/**
 * Сверка «один код» плеча. Эталон — строго одно дерево. Добавочное плечо P7 (solo/fallback/noise)
 * может идти на нескольких деревьях, если они различаются только обвязкой `tools/qa/`: правку суда
 * или сбора посреди очереди (29.11 — суд модели solo, гонка копии) иначе пришлось бы оплачивать
 * повтором уже измеренных настоящих прогонов. Пути различия ложатся в манифест (`harnessDiff`), а
 * сводка печатает каждое дерево ноги. Деревья не сверить (нет объектов) — отказ, не допуск.
 */
export function treeProblems({ trees, arm, diffTrees }) {
  if (trees.length <= 1) return { problems: [], harnessDiff: null };
  const refused = { problems: [`прогоны на разном коде: ${trees.join(', ')}`], harnessDiff: null };
  if (isBaselineArm(arm)) return refused;
  const paths = new Set();
  for (const tree of trees.slice(1)) {
    let changed;
    try {
      changed = diffTrees(trees[0], tree);
    } catch (error) {
      return {
        problems: [`${refused.problems[0]} — деревья не сверить: ${error.message.split('\n')[0]}`],
        harnessDiff: null,
      };
    }
    for (const path of changed) paths.add(path);
  }
  const outside = [...paths].filter((path) => !path.startsWith(HARNESS_DIR));
  if (outside.length)
    return {
      problems: [`${refused.problems[0]} — различие вне ${HARNESS_DIR}: ${outside.join(', ')}`],
      harnessDiff: null,
    };
  return { problems: [], harnessDiff: [...paths].sort() };
}

/** Пути, которыми различаются два дерева, — из базы объектов репозитория, где лежит каталог. */
export function gitTreeDiff(dir) {
  return (a, b) =>
    execFileSync('git', ['-C', dir, 'diff-tree', '-r', '--name-only', '--no-renames', a, b], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
      .split('\n')
      .filter(Boolean);
}

/**
 * Заморозка: копии прогонов в `outDir/<libraryId>/`, лента входов суда и манифест. Отказ (исключение
 * со списком) — негодный прогон (`admissionProblems`: у плеча эталона только настоящий, без порчи
 * и сухих флагов), прогоны на разном коде или в разных режимах, грязное дерево без `allowDirty`,
 * две записи одной задачи, неполный набор задач без `allowMissing` (`taskSetProblems`), отказы пары
 * (`pairProblems`). Плечо «потолок» — в `outDir/mech-ceiling/<libraryId>/`. В манифест ложатся
 * `missing`, `selection` (`pickRunDirs`) и `pairsNotApplicable`.
 */
export function freeze({
  runDirs,
  pairedRunDirs = [],
  requirePairs = false,
  outDir,
  arm,
  libraryDir,
  generatorDir,
  allowDirty = false,
  allowMissing = [],
  selection = [],
  now = Date.now(),
  diffTrees = null,
}) {
  if (existsSync(join(outDir, MANIFEST_FILE)))
    throw new Error(
      `${outDir}: эталон уже заморожен — повтор пишет новый каталог (baseline-r2), не поверх`,
    );
  // Плечо вмешательств (P9): человек менял ход задачи посреди шага — её числа не эталон.
  if (sameArm(arm, INTERVENTIONS_ARM)) throw new Error(`плечо ${arm} в эталон не замораживается`);
  // Плечо «потолок» морозится только парой при своём плече эталона, а не основным.
  if (isCeilingArm(arm))
    throw new Error(
      `плечо ${arm} — плечо «потолок»: оно морозится парой (--paired-from) при плече ${arm.slice(0, -PAIR_VARIANT.length - 1)}`,
    );
  const reserved = reservedArmProblem(arm);
  if (reserved) throw new Error(reserved);
  const outName = basename(String(outDir).replace(/[\\/]+$/, ''));
  if (!sameArm(outName, arm))
    throw new Error(
      `${outDir}: каталог ${outName}, а плечо ${arm} — каталог заморозки называется по плечу (сверка читает плечо по нему)`,
    );
  const runs = runDirs.map((dir) => ({ dir, run: readRun(dir) }));
  const problems = [];
  // Эталон — один коммит, чистая копия: грязное дерево ему не разрешается и флагом.
  if (allowDirty && isBaselineArm(arm))
    problems.push(
      `--allow-dirty не у плеча эталона (${arm}): эталон — только на коммите, флаг — для сухих/проверочных плеч`,
    );
  const seen = new Set();
  for (const { dir, run } of runs) {
    for (const why of admissionProblems(run, { arm, libraryDir })) problems.push(`${dir}: ${why}`);
    if (seen.has(run.libraryTask)) problems.push(`${run.libraryTask}: два прогона в одном эталоне`);
    seen.add(run.libraryTask);
  }
  const allPaired = pairedRunDirs.map((dir) => ({ dir, run: readRun(dir) }));
  for (const { dir, run } of allPaired)
    for (const why of admissionProblems(run, { arm, paired: true, libraryDir }))
      problems.push(`${dir}: ${why}`);
  problems.push(...taskSetProblems({ runs, arm, libraryDir, allowMissing, selection }));
  // Пара к задаче применима, только если в её настоящем прогоне есть механика (F1): без неё
  // сравнивать плечи нечем — запись «не применима», эталон задачи морозится.
  // Решают план в run.json и журналы вместе: без одной из записей «не применима» не ставится.
  const mechanical = new Set();
  const notApplicable = new Set();
  for (const { dir, run } of runs) {
    if (!isPairedTask(run.libraryTask)) continue;
    const plan = pairPlanOf(dir, run);
    if (plan.mechanical) mechanical.add(run.libraryTask);
    else if (plan.notApplicable) notApplicable.add(run.libraryTask);
    else if (run.mode === 'real' && isBaselineArm(arm))
      problems.push(
        `${dir}: пара задачи ${run.libraryTask} не решена — «не применима» только по плану и журналам вместе (${plan.unknown.join('; ')})`,
      );
  }
  const paired = allPaired.filter(({ run }) => !notApplicable.has(run.libraryTask));
  problems.push(
    ...pairProblems({ runs, paired, arm, requirePairs, notApplicable, mechanical, selection }),
  );
  const all = [...runs, ...allPaired];
  const modes = new Set(all.map(({ run }) => run.mode ?? '?'));
  if (modes.size > 1) problems.push(`прогоны разных режимов: ${[...modes].join(', ')}`);
  const trees = [...new Set(all.map(({ run }) => run.provenance?.treeSha).filter(Boolean))];
  const treeCheck = treeProblems({ trees, arm, diffTrees: diffTrees ?? gitTreeDiff(runDirs[0]) });
  problems.push(...treeCheck.problems);
  const dirty = all.some(({ run }) => run.provenance?.dirty);
  if (dirty && !allowDirty)
    problems.push(
      'прогон на грязном дереве: эталон — только на коммите (или --allow-dirty для сухих)',
    );
  if (problems.length) throw new Error(problems.join('\n'));

  mkdirSync(outDir, { recursive: true });
  const scrubbed = [];
  const entryOf = (dir, run, runDir, entryArm) => {
    const target = join(outDir, runDir);
    // Журнал ядра стенда (`core.jsonl`) — улика прогона: в нём локальные абсолютные пути и тексты
    // заметок. В замороженную базу он не идёт: она растёт и выносит их вместе с эталоном.
    cpSync(dir, target, {
      recursive: true,
      filter: (src) => relative(dir, src) !== CORE_LOG_FILE,
    });
    const files = {};
    for (const rel of filesUnder(target)) files[rel] = hashFile(join(target, rel));
    return {
      libraryId: run.libraryTask,
      arm: entryArm,
      runDir,
      source: basename(dir),
      outcome: run.verdict?.passed === true ? 'passed' : 'failed',
      baseSha: run.baseSha,
      claudeVersion: run.provenance.claudeVersion,
      userLayer: run.provenance.userLayer,
      coreConfigSha: run.coreConfigSha ?? null,
      files,
    };
  };
  const entries = [];
  const tape = (runDir, libraryId, extra) => {
    const tier = join(outDir, runDir, 'tier-inputs.jsonl');
    if (existsSync(tier))
      for (const line of readFileSync(tier, 'utf8').split('\n').filter(Boolean))
        scrubbed.push(scrubLine(line, libraryId, extra));
  };
  for (const { dir, run } of runs) {
    entries.push(entryOf(dir, run, run.libraryTask, run.arm));
    tape(run.libraryTask, run.libraryTask);
  }
  // Плечо «потолок» пары (F1) — своим подкаталогом и своим списком: `runs` остаётся плечом эталона
  // (сводка чисел ядра читает только его), пара — `pairs` с обоими плечами на задачу. Его входы суда
  // — в той же ленте, с метками `arm` и `variant`.
  const pairedEntries = paired.map(({ dir, run }) => {
    const runDir = `${PAIR_VARIANT}/${run.libraryTask}`;
    const entry = entryOf(dir, run, runDir, run.arm);
    tape(runDir, run.libraryTask, { arm: run.arm, variant: PAIR_VARIANT });
    return entry;
  });
  const pairsNotApplicable = runs
    .filter(({ run }) => notApplicable.has(run.libraryTask))
    .map(({ run }) => ({
      libraryId: run.libraryTask,
      runDir: run.libraryTask,
      reason: PAIR_NOT_APPLICABLE,
      ceilingSource:
        basename(allPaired.find((p) => p.run.libraryTask === run.libraryTask)?.dir ?? '') || null,
    }));
  const pairs = pairedEntries.map((p) => ({
    libraryId: p.libraryId,
    patch: MECH_CEILING_PATCH,
    arms: [
      { arm, variant: 'default', runDir: p.libraryId },
      { arm: p.arm, variant: PAIR_VARIANT, runDir: p.runDir },
    ],
  }));
  writeFileSync(join(outDir, SCRUBBED_FILE), scrubbed.length ? `${scrubbed.join('\n')}\n` : '');
  const first = runs[0]?.run.provenance ?? {};
  const manifest = {
    version: MANIFEST_VERSION,
    arm,
    frozenAt: now,
    coreSha: first.coreSha ?? null,
    treeSha: first.treeSha ?? null,
    ...(treeCheck.harnessDiff ? { treeShas: trees, harnessDiff: treeCheck.harnessDiff } : {}),
    dirty,
    librarySha: hashTree(libraryDir),
    generatorSha: hashTree(generatorDir),
    extras: { [SCRUBBED_FILE]: hashFile(join(outDir, SCRUBBED_FILE)) },
    runs: entries,
    ...(isBaselineArm(arm) ? { missing: [...new Set(allowMissing)].sort() } : {}),
    ...(selection.length ? { selection } : {}),
    ...(pairedEntries.length ? { paired: pairedEntries, pairs } : {}),
    ...(pairsNotApplicable.length ? { pairsNotApplicable } : {}),
  };
  writeFileSync(join(outDir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

const FREEZE_VALUE_FLAGS = Object.freeze({
  '--arm': 'arm',
  '--from': 'from',
  '--out': 'out',
  '--paired-from': 'pairedFrom',
  '--allow-missing': 'allowMissing',
});
const FREEZE_BOOL_FLAGS = Object.freeze({
  '--allow-unpaired': 'allowUnpaired',
  '--allow-dirty': 'allowDirty',
});

/**
 * Разбор аргументов `proof-freeze.mjs`: `{ opts }` или `{ refused }`. Неизвестный флаг, лишнее
 * слово, флаг без значения, повтор — отказ: раньше опечатка `--paired-form` молча откатывалась к
 * каталогу «потолка» главного дерева. `--allow-missing` — задачи через запятую.
 */
export function parseFreezeFlags(argv) {
  const opts = { allowUnpaired: false, allowDirty: false, allowMissing: [] };
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (seen.has(a)) return { refused: `${a} назван дважды` };
    seen.add(a);
    if (a in FREEZE_BOOL_FLAGS) opts[FREEZE_BOOL_FLAGS[a]] = true;
    else if (a in FREEZE_VALUE_FLAGS) {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) return { refused: `${a}: нет значения` };
      opts[FREEZE_VALUE_FLAGS[a]] =
        a === '--allow-missing'
          ? v
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : v;
      i += 1;
    } else return { refused: `неизвестный аргумент ${a}` };
  }
  if (!opts.arm) return { refused: 'нужен --arm <плечо> (baseline, extras-solo, …)' };
  // Каталог эталона называется по плечу: сухое плечо в `…/s13/baseline` раньше сверялось как цел.
  if (opts.out !== undefined && !sameArm(basename(opts.out.replace(/[\\/]+$/, '')), opts.arm))
    return {
      refused: `--out ${opts.out}: каталог ${basename(opts.out.replace(/[\\/]+$/, ''))}, а --arm ${opts.arm} — каталог заморозки называется по плечу (…/${opts.arm})`,
    };
  return { opts };
}

/**
 * Лента входов суда против замороженных копий: она обязана быть ровно тем, что заморозка собрала бы
 * из `tier-inputs.jsonl` прогонов манифеста (`runs`, затем `paired` с метками плеча и варианта).
 * Раньше её сверял только sha из того же манифеста: задача, вынутая из `runs` вместе с каталогом,
 * оставляла в ленте свои строки, и сверка шла как цел. Расхождение названо по задаче: строки чужой
 * задачи, недостача или лишек строк своей, иначе — строки не те.
 */
function tapeProblems(outDir, manifest) {
  const file = join(outDir, SCRUBBED_FILE);
  // Заморозка пишет ленту и её sha всегда: лента, удалённая вместе с ключом extras, раньше
  // сверялась как цел. Нет ключа — названо; нет файла при ключе — назовёт сверка extras.
  const recorded = Object.hasOwn(manifest.extras ?? {}, SCRUBBED_FILE);
  const head = recorded
    ? []
    : [`в манифесте нет extras ${SCRUBBED_FILE} — заморозка записывает sha ленты всегда`];
  if (!existsSync(file))
    return recorded
      ? head
      : [...head, `${SCRUBBED_FILE}: нет файла — заморозка пишет ленту всегда`];
  const keyOf = (o) => (o.variant ? `${o.libraryId} (${o.variant})` : String(o.libraryId));
  const derived = [];
  const problems = [];
  const entries = [
    ...(manifest.runs ?? []).map((e) => [e, {}]),
    ...(manifest.paired ?? []).map((e) => [e, { arm: e.arm, variant: PAIR_VARIANT }]),
  ];
  for (const [entry, extra] of entries) {
    const tier = join(outDir, entry.runDir, 'tier-inputs.jsonl');
    if (!existsSync(tier)) continue;
    for (const line of readFileSync(tier, 'utf8').split('\n').filter(Boolean)) {
      try {
        derived.push(scrubLine(line, entry.libraryId, extra));
      } catch {
        problems.push(`${entry.runDir}/tier-inputs.jsonl: строка не JSON — ленту не собрать`);
      }
    }
  }
  const actual = readFileSync(file, 'utf8').split('\n').filter(Boolean);
  if (problems.length) return [...head, ...problems];
  if (actual.length === derived.length && actual.every((l, i) => l === derived[i])) return head;
  const count = (lines) => {
    const m = new Map();
    for (const l of lines) {
      let k = '?';
      try {
        k = keyOf(JSON.parse(l));
      } catch {
        /* битая строка ленты — ключ «?» */
      }
      m.set(k, (m.get(k) ?? 0) + 1);
    }
    return m;
  };
  const got = count(actual);
  const want = count(derived);
  const frozen = new Set(entries.map(([e, x]) => keyOf({ libraryId: e.libraryId, ...x })));
  for (const k of new Set([...got.keys(), ...want.keys()])) {
    const [g, w] = [got.get(k) ?? 0, want.get(k) ?? 0];
    if (g === w) continue;
    problems.push(
      frozen.has(k)
        ? `${SCRUBBED_FILE}: ${k} — в ленте строк ${g}, а в tier-inputs.jsonl замороженной копии ${w}`
        : `${SCRUBBED_FILE}: задачи ${k} нет среди прогонов манифеста (runs, paired), а в ленте её строк ${g}`,
    );
  }
  if (!problems.length)
    problems.push(`${SCRUBBED_FILE}: строки не совпадают с tier-inputs.jsonl замороженных копий`);
  return [...head, ...problems];
}

/**
 * Сверка замороженного эталона: пустой список — цел. Лишний файл тоже расхождение. Плечу манифеста
 * не верит: ожидаемое плечо — `arm` (по умолчанию имя каталога), манифест другого плеча — отказ;
 * если плечо из семьи эталона хоть по каталогу, хоть по манифесту — набор задач и годность
 * замороженных прогонов судятся правилами эталона по их run.json (режим, флаги, дерево), и пары
 * «не применима» решаются заново по плану и журналам копий. Имена плеч сличаются без регистра.
 * Якоря снаружи манифеста: неполный эталон цел только при `allowMissing` (имена задач) ровно как
 * его `missing`; лента входов суда — ровно сборка из копий прогонов (`tapeProblems`).
 */
export function verify({ outDir, libraryDir, generatorDir, arm = null, allowMissing = null }) {
  const file = join(outDir, MANIFEST_FILE);
  if (!existsSync(file)) return [`${outDir}: нет ${MANIFEST_FILE}`];
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  const problems = [];
  // Плечо называют три записи: каталог, `arm` сверки и манифест — все три обязаны совпасть (без
  // регистра: каталог `…/BASELINE` на Windows и есть `…/baseline`).
  const dirArm = basename(outDir.replace(/[\\/]+$/, ''));
  const named = [dirArm, ...(arm === null ? [] : [arm])];
  for (const a of named)
    if (!sameArm(manifest.arm, a))
      problems.push(
        `манифест плеча ${manifest.arm ?? '?'}, а ${a === dirArm ? 'каталог' : 'сверяется плечо'} ${a} — каталог заморозки называется по плечу`,
      );
  // Резерв имён судит записанные плечи (манифест, `arm` сверки); имя каталога — только сличается
  // с ними, путь к той же папке в другом регистре не порча.
  for (const a of new Set([manifest.arm, ...(arm === null ? [] : [arm])])) {
    const reserved = reservedArmProblem(a);
    if (reserved) problems.push(reserved);
  }
  // Плечо, по которому судятся прогоны: эталонное из названных, если оно есть (ключом без регистра).
  const arms = [manifest.arm, ...named];
  const judgeArm = armKey(arms.find(isBaselineNamed) ?? manifest.arm);
  const baselineRules = isBaselineNamed(judgeArm);
  if (manifest.version !== MANIFEST_VERSION)
    problems.push(`версия манифеста ${manifest.version}, ожидалась ${MANIFEST_VERSION}`);
  if (hashTree(libraryDir) !== manifest.librarySha)
    problems.push('библиотека задач сдвинулась (librarySha)');
  if (hashTree(generatorDir) !== manifest.generatorSha)
    problems.push('генератор репозиториев сдвинулся (generatorSha)');
  for (const [rel, sha] of Object.entries(manifest.extras ?? {})) {
    const p = join(outDir, rel);
    if (!existsSync(p)) problems.push(`${rel}: нет файла`);
    else if (hashFile(p) !== sha) problems.push(`${rel}: sha256 не сходится`);
  }
  // Набор задач эталона против библиотеки: пропуск — только названный при заморозке (`missing`).
  if (baselineRules) {
    const expected = libraryTasks(libraryDir);
    const have = new Set((manifest.runs ?? []).map((r) => r.libraryId));
    const named = new Set(manifest.missing ?? []);
    for (const id of expected)
      if (!have.has(id) && !named.has(id))
        problems.push(`${id}: задачи нет в эталоне, и пропуск не записан (missing)`);
    for (const id of named)
      if (have.has(id))
        problems.push(`missing: ${id} записан пропущенным, а прогон в эталоне есть`);
    for (const id of new Set([...have, ...named]))
      if (!expected.includes(id)) problems.push(`${id}: задачи нет в библиотеке`);
    // Якорь снаружи манифеста: пропуск принимает тот, кто сверяет, — тем же `allowMissing`, что при
    // заморозке. Иначе правка манифеста (задача из runs в missing, её каталог удалён) сверялась
    // как цел: манифест сам себя описывает.
    const given = new Set(allowMissing ?? []);
    const recorded = [...named].sort();
    const same = given.size === named.size && recorded.every((id) => given.has(id));
    if (!same)
      problems.push(
        recorded.length
          ? `эталон записан неполным (без ${recorded.join(', ')}), а сверке ${given.size ? `дано --allow-missing ${[...given].sort().join(',')}` : 'пропуски не названы'} — неполный эталон принимается только с тем же --allow-missing ${recorded.join(',')}`
          : `эталон записан полным, а сверке дано --allow-missing ${[...given].sort().join(',')}`,
      );
    // Годность замороженных прогонов — заново, по их run.json: эталон, замороженный до проверки
    // режима (сухой, своя модель, порча), не проходит сверку молча.
    const recheck = [
      ...(manifest.runs ?? []).map((e) => [e, false]),
      ...(manifest.paired ?? []).map((e) => [e, true]),
    ];
    for (const [entry, paired] of recheck) {
      const file = join(outDir, entry.runDir, 'run.json');
      if (!existsSync(file)) continue;
      const run = JSON.parse(readFileSync(file, 'utf8'));
      const why = new Set(admissionProblems(run, { arm: judgeArm, paired, libraryDir }));
      if (!sameArm(judgeArm, manifest.arm))
        for (const w of admissionProblems(run, { arm: manifest.arm, paired, libraryDir }))
          why.add(w);
      for (const w of why) problems.push(`${entry.runDir}: ${w}`);
    }
    if (manifest.dirty)
      problems.push('эталон заморожен на грязном дереве (dirty) — эталон только на коммите');
    // «Не применима» — заново по копии: план run.json и журналы, обе записи пусты.
    for (const p of manifest.pairsNotApplicable ?? []) {
      const dir = join(outDir, p.runDir);
      const run = existsSync(join(dir, 'run.json'))
        ? JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'))
        : {};
      const plan = pairPlanOf(dir, run);
      if (!plan.notApplicable)
        problems.push(
          `пара ${p.libraryId}: записана «не применима», а ${plan.mechanical ? 'механика в плане или журналах есть' : plan.unknown.join('; ') || 'прогон не настоящий'}`,
        );
    }
  } else if (allowMissing?.length)
    problems.push(`--allow-missing только у плеча эталона, а плечо ${manifest.arm ?? '?'}`);
  problems.push(...tapeProblems(outDir, manifest));
  const known = new Set([MANIFEST_FILE, ...Object.keys(manifest.extras ?? {})]);
  for (const entry of [...(manifest.runs ?? []), ...(manifest.paired ?? [])]) {
    const dir = join(outDir, entry.runDir);
    for (const [rel, sha] of Object.entries(entry.files)) {
      const p = join(dir, rel);
      known.add(`${entry.runDir}/${rel}`);
      if (!existsSync(p)) problems.push(`${entry.runDir}/${rel}: нет файла`);
      else if (hashFile(p) !== sha) problems.push(`${entry.runDir}/${rel}: sha256 не сходится`);
    }
  }
  for (const rel of filesUnder(outDir)) if (!known.has(rel)) problems.push(`${rel}: лишний файл`);
  return problems;
}
