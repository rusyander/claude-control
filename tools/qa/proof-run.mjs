/**
 * Прогон доказательства этапа 13 (P3): одна задача библиотеки через ядро одноразового стенда —
 * подготовка репозитория, дорога входа, политика ответов, сбор, оценка скрытыми тестами и числа.
 *
 *   node tools/qa/proof-run.mjs --task ts-s-01 [--dry | --real] [--road launch] [--preset lead]
 *                               [--arm <name>] [--minutes N] [--keep] [--sabotage drop-ref]
 *                               [--local-own [--model <тег>] [--quant <квант>]]
 *
 * Пара эталона (F1, `proof/pair.mjs`): задача с механическими кусками, которые понижаются
 * (ts-l-01, ts-l-02, ts-m-01), на плече эталона (`--arm baseline`, `baseline-rN`) идёт двумя прогонами
 * подряд — плечо по умолчанию и плечо `<arm>-mech-ceiling` с правкой ведущего проекта
 * `roles.mechanical = { tier: 'ceiling' }`. `--pair off` — только первое, без суда пары, `--pair on` —
 * пара у любого плеча, `--mech-ceiling` — только второе, `--pair default` — только первое как плечо
 * пары. У задачи с парой run.json несёт блок `pair` (строки суда `tier` механики); плечо пары, не
 * показавшее своего, — код 1: у «потолка» правка не дошла до маршрута, у плеча по умолчанию механики
 * нет или хоть одна строка не понижена.
 * `--dry-cli-route` — сухой прогон без маршрута-заглушки и без `set-model stub-model`: задача идёт
 * входом самого CLI, как настоящая, а CLI стенда говорит с заглушкой модели (правка модели задачей —
 * выбор человека, при нём понижения нет; маршруту-заглушке нужна модель в адресе).
 * `--dry-mech-plan` — сухая модель пары (`proof/pair-dry-script.mjs`): шаг плана сдаёт
 * самосогласованные куски `mechanical` среза `dryCut` (иначе сухой план — один кусок `implement`);
 * задача, которую срез не делит, — код 2 до стенда. Вместе с `--dry-cli-route` сухая пара показывает
 * `lowered` / `ceiling` у механики до настоящего эталона. Неизвестный или конфликтующий флаг — код 2.
 *
 * `--repo-task <каталог>` (P8) — задача на настоящем репозитории вместо задачи библиотеки: в каталоге
 * `task.json` (id `rr-<s|m|l>-NN`, запрос, класс, `repo.{source,baseRef,baseSha}`) и, по желанию,
 * `reference.patch` (эталон для сухого прогона). Клон базы по `--local`, голова обязана быть `baseSha`;
 * скрытых тестов и оценки на базе нет — вердикт по исходу задачи, MR и числам журнала (и числу единиц,
 * если ждали ≥ 2). Плечо по умолчанию `real-repo` / `real-repo-dry`. С `--task`, `--pair`, `--local-own`,
 * `--intervene`, `--sabotage`, `--mech-ceiling`, `--dry-mech-plan`, `--dry-cli-route`, `--preset` — код 2.
 * `--dry-dir-plan` (только с `--repo-task` и `--dry`) — сухая модель `proof/repo-dry-script.mjs`: план
 * сдаёт по единице на каталог эталона, чтобы заглушка прошла путь с несколькими единицами.
 *
 * `--preset solo` (P7) — задача идёт сценарием `solo@1` одного агента (`proof/solo.mjs`): один шаг
 * `work` с просьбой в `knowledge.text`, модель `opus` на `high` (выбор человека на задаче, когда
 * маршрут не подменён). Только дорога launch, без `--pair` / `--local-own` / `--intervene`; пункты
 * `solo:` (просьба дошла, одна единица, шаги сценария, модель) — в run.json `solo` и в коде выхода.
 * `--sabotage solo-no-text` — порча сценария без текста знаний (только `--dry --preset solo`);
 * прогон обязан покраснеть на пункте `solo: prompt`, в половину харнесса ядра она не идёт.
 *
 * `--sabotage drop-ref` — порча для проверки самой проверки: эталон теряет один файл, и прогон
 * обязан покраснеть на пункте скрытых тестов (каталог `dry-sabotage`).
 * `--dry` (по умолчанию) — модель-заглушка `proofDryScript` сдаёт эталон: проверяется сам харнесс и
 * дорога ядра до MR, а не модель. `--real` — настоящий вход CLI. Итог — каталог
 * `.agent/proof-runs/<arm>/<task>-<stamp>/` и код выхода: 0 — все пункты вердикта сошлись, 1 —
 * нет, 2 — не проверено (названо почему).
 *
 * `--intervene chain-a|chain-b` (P9) — живые вмешательства человека посреди шага рядом с политикой
 * (`proof/interventions.mjs`); плечо по умолчанию `interventions`, в эталон оно не идёт (`freeze`
 * отказывает). Пункты ходов — блок `interventions` в run.json и строки ✓/✗; код выхода — по ним и
 * концу задачи. В сухом шаг держится темпом заглушки, чтобы у него была середина. Цепочка B
 * поднимает и фронт панели: ход `diff-notes` (заметки к правкам в чате перехвата, строки «заметки: …»)
 * ведёт свой headless-браузер. Рядом идёт замер задержки SSE панели — `sse-lag.json` в каталоге
 * прогона и строка «SSE: …» (вход `--sse` P14, слияние — `proof/sse-lag.mjs merge`).
 *
 * `--local-own [--model <тег каталога>] [--quant <квант>]` (P11) — вся задача на `local:own`:
 * Claude Code → маршрутизатор llama-server ядра (`proof/local-own.mjs`). `--real` — настоящая
 * сборка и модель панели, только с `ALLOW_LOCAL_MODEL=1` (иначе код 2 «Не проверено»); `--dry` —
 * подставной маршрутизатор ядра, раннер сдаёт задачу сценарием сухого прогона. Стенд всегда со
 * своим домом CLI. Только задача S дорогой launch / backend-launch (иначе код 2). Плечо по умолчанию
 * `local` (`local-dry` у подставного, с `--sabotage` — `…-sabotage`). Блок `local` в run.json и
 * строки ✓/✗ протокола карты; код выхода — по ним и вердикту. После прогона снимается только
 * дерево своих серверов модели (личность из журнала); чужой llama-server не трогается.
 *
 * Этап 18 (WP13, `proof/delegation.mjs`):
 * `--delegate claude-local|qwen-local` — делегирование механики другому CLI на своей модели: в ОДНОРАЗОВЫЙ
 * дом ядра ложатся `lead.defaults.delegation` (включено, одно разрешение — CLI делегата на `local:own`,
 * роль механика) и `routes.localOwn` с классом способности модели (`light`); настоящая настройка человека
 * и дом работающего ядра не трогаются. Сборка своей модели та же, что у `--local-own` (`--real` — только с
 * `ALLOW_LOCAL_MODEL=1`; `--dry` — подставной маршрутизатор), ведущий остаётся на D. Идёт с `--intervene`;
 * не идёт с `--local-own` / `--pair` / `--mech-ceiling` / `--preset solo` / `--repo-task` / `--sabotage`.
 * Сухой делегат — только с `--dry-mech-plan` (план из одного куска `implement` ничего не отдаёт) и идёт
 * входом самого CLI, как `--dry-cli-route`. Плечо по умолчанию `delegate` (`delegate-dry`).
 * `--force-handoff` — деление, где подпись и вызывающие вместе, правится командой `edit-split`: вызывающие
 * уходят в часть после подписи (часть B обязана получить правку части A). Только задача с кодом и стоп `mr`.
 * Блоки run.json: `delegation` (строки суда, ступень возврата, счёт экономии), `handoff`, `parts` (CLI по
 * частям); код выхода 1, если красен пункт любого. Суд готового run.json — `proof/delegation.mjs verify`.
 * `--fusion` (слияние планов, P229) — только с `--delegate` (иначе код 2 с названием причины): в тот же дом ядра
 * ложится `lead.defaults.fusion` (включено, один планировщик — CLI делегата на `local:own`; настройка разбирается
 * `fusionSchema` контрактов до записи), задача класса L/XL получает кандидата плана на своей модели, а судья —
 * шаг плана на D. Класс задачи библиотеки не L/XL — предупреждение (экран и `fusion.warnings`), кандидатов не
 * будет. Блок `fusion` run.json: планировщики, каждый кандидат (кто, маршрут, исход), вердикт судьи из
 * `fusion.judged`; без флага блока нет. Плечо — `delegate-fusion` (`delegate-fusion-dry`).
 */
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Харнесс грузит модули ядра на TS (заглушка модели, хранилище ключей) — нужен strip-types.
if (!process.execArgv.includes('--experimental-strip-types')) {
  const self = fileURLToPath(import.meta.url);
  const r = spawnSync(
    process.execPath,
    ['--experimental-strip-types', '--no-warnings', self, ...process.argv.slice(2)],
    { stdio: 'inherit' },
  );
  process.exit(r.status ?? 1);
}

const { findCli } = await import('./foreign-cli.mjs');
const { startStand } = await import('./throwaway-stand.mjs');
const { harness, REPO } = await import('./proof/harness.mjs');
const { makeOrigin, proofStand } = await import('./proof/stand.mjs');
const { coreClient, enter, INBOX_LABEL, ROADS, TRACKER_ROADS } = await import('./proof/roads.mjs');
const { drive } = await import('./proof/policy.mjs');
const { collect } = await import('./proof/collect.mjs');
// Уборка не меняет код выхода: занятый рабочий каталог (EBUSY) и сбой шага уходят строкой (s18 FP-4).
const { dropRunDir, settle } = await import('./proof/run-teardown.mjs');
const { provenance } = await import('./proof/provenance.mjs');
const { DRY_SCRIPT_DIR_PLAN, DRY_SCRIPT_MECH_PLAN, DRY_SCRIPT_NOTES, mergeOverlay } =
  await import('./proof/stand.mjs');
const { wait } = await import('./throwaway-stand.mjs');
const {
  armsOf,
  coreRepoKey,
  isPairedTask,
  MECH_CEILING_PATCH,
  pairChildArgv,
  pairEvidence,
  pairExitCode,
  pairApplicable,
  pairJournalLines,
  pairPassed,
  PAIR_NOT_APPLICABLE,
  PAIR_VARIANT,
  parseRunFlags,
  runMinutesOf,
  runMetaOf,
  waitMinutesOf,
  runOverlay,
} = await import('./proof/pair.mjs');
const { recordSolo, SOLO_NO_TEXT, SOLO_PIN, soloChecks, soloOk, soloRefusal, soloScenario } =
  await import('./proof/solo.mjs');
const { proofStandOptions, sleepLine, sleepOfTree } = await import('./proof/run-evidence.mjs');
const { keepAwakeLine, startKeepAwake } = await import('./proof/keep-awake.mjs');

/** Оба плеча пары — детьми, по очереди (стенд у каждого свой); код — `pairExitCode`. */
function runPair(argv, base) {
  const codes = [];
  for (const child of pairChildArgv(argv, base)) {
    console.log(`\n── плечо ${child.arm} ──`);
    const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...child.argv], {
      stdio: 'inherit',
    });
    codes.push(r.status ?? 1);
  }
  return pairExitCode(codes);
}

const {
  DELEGATE_CHOICES,
  delegateArmOf,
  delegatedPiecesOf,
  delegationOverlay,
  delegationRefusal,
  extractDelegationFlags,
  rowLine,
} = await import('./proof/delegation.mjs');
const { fusionSettingOf, fusionWarningsOf } = await import('./proof/fusion.mjs');
const { runDirNameOf } = await import('./proof/run-dir.mjs');
// Флаги этапа 18 — до общего разбора: `parseRunFlags` их не знает и назвал бы неизвестными.
const s18Parsed = extractDelegationFlags(process.argv.slice(2));
if ('refused' in s18Parsed) {
  console.error(`Не проверено: ${s18Parsed.refused}`);
  process.exit(2);
}
const s18 = s18Parsed.flags;
const parsed = parseRunFlags(s18Parsed.argv);
if ('refused' in parsed) {
  console.error(`Не проверено: ${parsed.refused}`);
  process.exit(2);
}
const { opts } = parsed;
// Задача настоящего репозитория (`--repo-task <каталог>`): её описание — `<каталог>/task.json`; id из него
// становится `opts.task`, и каталог прогона, подписи и `isPairedTask` (нет) работают как у задачи библиотеки.
const repoTaskDir = opts['repo-task'] ? resolve(opts['repo-task']) : null;
if (repoTaskDir) {
  try {
    opts.task = JSON.parse(readFileSync(join(repoTaskDir, 'task.json'), 'utf8')).id;
  } catch (error) {
    console.error(
      `Не проверено: --repo-task ${repoTaskDir}: task.json не прочитан (${error.message})`,
    );
    process.exit(2);
  }
}
if (!opts.task) {
  console.error(
    repoTaskDir ? 'Не проверено: в task.json нет id' : 'нужен --task <id задачи библиотеки>',
  );
  process.exit(2);
}
const plainArm = opts.dry ? 'dry' : 'real';
const CHAINS = new Set(['chain-a', 'chain-b']);
if (opts.intervene !== undefined && !CHAINS.has(opts.intervene)) {
  console.error(`--intervene: ${opts.intervene} — нужно chain-a или chain-b`);
  process.exit(2);
}
if (opts.localOwn && opts.intervene) {
  console.error('--local-own и --intervene вместе не идут');
  process.exit(2);
}
// Замок до всякой подготовки: настоящая модель без слова владельца не грузится вовсе (и у делегата).
if ((opts.localOwn || s18.delegate) && !opts.dry && process.env.ALLOW_LOCAL_MODEL !== '1') {
  console.log('Не проверено: настоящая модель грузится в видеопамять — нужен ALLOW_LOCAL_MODEL=1');
  process.exit(2);
}
// Делегату нужна своя модель, как плечу P11 (одна сборка, одни уборка и протокол карты).
const localLeg = opts.localOwn || s18.delegate ? await import('./proof/local-own.mjs') : null;
const delegateArm = delegateArmOf({
  dry: opts.dry,
  delegate: s18.delegate,
  forceHandoff: s18.forceHandoff,
  fusion: s18.fusion,
});
// Плечо своей модели — свой каталог, порча тоже своя: прогоны local не смешиваются с прочими.
function defaultArm() {
  if (delegateArm) return delegateArm;
  if (localLeg) return localLeg.localArmOf({ dry: opts.dry, sabotage: opts.sabotage });
  if (repoTaskDir) return opts.dry ? 'real-repo-dry' : 'real-repo';
  if (opts.sabotage) return 'dry-sabotage';
  return opts.intervene ? 'interventions' : plainArm;
}
const baseArm = opts.arm ?? defaultArm();
// Парная ветвь эталона (F1): задача с парой на плече эталона идёт двумя прогонами-детьми подряд —
// плечо по умолчанию, затем «потолок»; каждый ребёнок — тот же харнесс с одним плечом.
const arms = armsOf({
  task: opts.task,
  arm: baseArm,
  mechCeiling: opts.mechCeiling === true,
  pair: opts.pair ?? 'auto',
  exclusive: Boolean(
    opts.localOwn || opts.intervene || opts.sabotage || s18.delegate || s18.forceHandoff,
  ),
});
if ('refused' in arms) {
  console.log(`Не проверено: ${arms.refused}`);
  process.exit(2);
}
// Настоящий прогон идёт часами: машина не засыпает по простою, пока он жив (Windows, скрытый
// держатель; пара плеч — один держатель у родителя). Ручной сон он не держит — его видно в run.json.
if (!opts.dry) {
  const held = startKeepAwake();
  // Строка о защите — по подтверждению держателя, а не по тому, что у процесса есть pid: упавший
  // `Add-Type` или `exit 3` иначе оставляли ложную строку при незащищённом многочасовом прогоне.
  if (held.ready) {
    console.log(keepAwakeLine(held.pid, await held.ready));
  }
}
if (arms.length > 1) process.exit(runPair(process.argv.slice(2), baseArm));
const ceilingArm = arms[0].ceiling;
const arm = arms[0].arm;
const runDir = join(REPO, '.agent', 'proof-runs', arm, runDirNameOf(opts.task));
const claudeDir = findCli('claude');
if (!claudeDir) {
  console.log('Не проверено: claude не найден в PATH — сессиям задач нужен CLI');
  process.exit(2);
}
// Стенд вырезает из PATH каталоги с `claude`; рядом с ним часто лежат pnpm и go (npm global на
// Windows) — без них проверки задачи не стартуют («pnpm not found» → нет вердикта окружения).
const toolDirs = [claudeDir, ...['pnpm', 'go', 'python', 'git'].map((t) => findCli(t))].filter(
  (d, i, all) => d && all.indexOf(d) === i,
);

// Настоящий путь, не короткое имя 8.3: ядро сравнивает пути копий с путём репозитория.
const workDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'proof-')));
// Порча `solo-no-text` — только сценария одного агента: в половину харнесса в ядре она не идёт
// (правка `apps` сдвинула бы тождество кода эталона); прочие порчи идут как шли — неизвестную
// харнесс по-прежнему называет отказом.
// Задача настоящего репозитория: клон базы и пустой эталон (`prepare-repo`); сбой подготовки — код 2
// «не проверено», а не красный прогон: стенд ещё не поднимался.
let prepared;
try {
  prepared = repoTaskDir
    ? harness('prepare-repo', repoTaskDir, workDir)
    : harness(
        'prepare',
        opts.task,
        workDir,
        ...(opts.sabotage && opts.sabotage !== SOLO_NO_TEXT ? [opts.sabotage] : []),
      );
} catch (error) {
  if (!repoTaskDir) throw error;
  console.log(`Не проверено: ${error.message.split('\n')[0]}`);
  dropRunDir(workDir);
  process.exit(2);
}
const road = opts.road ?? prepared.entry;
if (!ROADS.has(road)) {
  console.log(`Не проверено: дорога ${road} задачи ${opts.task} харнессу неизвестна`);
  dropRunDir(workDir);
  process.exit(2);
}
const soloRefused = soloRefusal({ opts, road });
if (soloRefused) {
  console.log(`Не проверено: ${soloRefused}`);
  dropRunDir(workDir);
  process.exit(2);
}
// Плечо судит журнал одной вошедшей задачи: группа, входящие и задача XL разошлись бы по многим.
// Это же условие для `--delegate` проверяет `delegationRefusal` (дорога вне `SINGLE_TASK_ROADS`, F-129).
const localMisfit = opts.localOwn
  ? (localLeg?.localOwnFits({ cls: prepared.class, road }) ?? null)
  : null;
if (localMisfit) {
  console.log(`Не проверено: ${localMisfit}`);
  dropRunDir(workDir);
  process.exit(2);
}
// Флаги этапа 18: отказ до стенда (код 2). CLI делегата обязан стоять в PATH — иначе сеанс не начнётся.
const s18Refused =
  delegationRefusal({ flags: s18, opts, stop: prepared.stop, kind: prepared.kind, road }) ??
  (s18.delegate === 'qwen-local' && !findCli('qwen')
    ? '--delegate qwen-local: qwen (Qwen Code) не найден в PATH — сеанс делегата не начнётся'
    : null);
if (s18Refused) {
  console.log(`Не проверено: ${s18Refused}`);
  dropRunDir(workDir);
  process.exit(2);
}
// Слияние планов: класс задачи не L/XL — кандидатов не будет; прогон идёт, предупреждение названо.
const fusionWarnings = s18.fusion ? fusionWarningsOf({ libraryClass: prepared.class }) : [];
for (const w of fusionWarnings) console.log(`Предупреждение (--fusion): ${w}`);
// Сухой план пары: задача, которую срез не делит на куски `mechanical`, не даст ни одной строки
// механики — отказ до стенда, а не красное плечо через час.
if (opts.dryMechPlan) {
  const { cutRefusal } = await import('./proof/pair-dry-script.mjs');
  const why = cutRefusal(JSON.parse(readFileSync(prepared.refFile, 'utf8')).files);
  if (why) {
    console.log(`Не проверено: --dry-mech-plan у ${opts.task}: ${why}`);
    dropRunDir(workDir);
    process.exit(2);
  }
}
const bare = makeOrigin(prepared.repoDir, workDir, prepared.baseBranch);
const armOverlay = opts['config-overlay']
  ? JSON.parse(readFileSync(opts['config-overlay'], 'utf8'))
  : null;
let local = null;
if (localLeg) {
  const { DRY_SCRIPT } = await import('./proof/harness.mjs');
  local = await localLeg.prepareLocalLeg({
    real: !opts.dry,
    workDir,
    refFile: prepared.refFile,
    dryScript: DRY_SCRIPT,
    ...(opts.model ? { tag: opts.model } : {}),
    ...(opts.quant ? { quant: opts.quant } : {}),
  });
  if (local.refused) {
    console.log(local.refused);
    dropRunDir(workDir);
    process.exit(2);
  }
  local.vramBeforeMiB = local.reads.vram();
  // Пик за прогон: след модели (пик − до) судит рост после прогона (`vramVerdict`, дрейф).
  local.vramPeakMiB = local.vramBeforeMiB;
  const free = local.mode === 'real' ? (await import('./local-model-kit.mjs')).nvidiaVram() : null;
  local.vramFreeBeforeMiB = free?.freeMiB ?? null;
  console.log(
    `Модель ${local.tag} (${local.quant}), окно ${local.context}, кеш ${local.kvCache}, режим ${local.mode}; адрес ядра :${local.frontPort}`,
  );
  console.log(
    local.mode === 'real'
      ? `  видеопамять до: занято ${free?.usedMiB} МиБ, свободно ${free?.freeMiB} МиБ из ${free?.totalMiB}`
      : `  «память» подставных раннеров до: ${local.vramBeforeMiB} МиБ`,
  );
}
// Плечо «потолок»: правка ведущего проекта под ключом, который оценка ядра даст этой папке.
const pairRepoKey = isPairedTask(opts.task) ? await coreRepoKey(prepared.repoDir, REPO) : null;
// Сухой делегат идёт входом самого CLI (как `--dry-cli-route`): маршрут-заглушка просит модель в адресе, а
// выбор модели человеком отключил бы и понижение, и делегирование — суду нужна модель CLI по умолчанию.
const dryCli = Boolean(opts.dryCliRoute) || (opts.dry && Boolean(s18.delegate));
// Слияние: планировщик — CLI делегата на `local:own`; настройка разобрана схемой контрактов до записи.
// Отказ схемы здесь — не проверено (код 2) с уборкой рабочего каталога, а не падение без неё (F-451).
let fusionSetting = null;
if (s18.fusion)
  try {
    fusionSetting = fusionSettingOf({
      adapter: DELEGATE_CHOICES[s18.delegate].adapter,
      // Своя модель стенда: без неё пол шага плана берёт модель Claude, которой на `local:own` нет.
      model: local?.overlay?.routes?.localOwn?.models?.[0]?.id,
      schema: (await import('../../packages/contracts/src/core/fusion.ts')).fusionSchema,
    });
  } catch (error) {
    console.log(`Не проверено: --fusion: ${error?.message ?? error}`);
    dropRunDir(workDir);
    process.exit(2);
  }
// Делегат: настройка делегирования и класс своей модели — в одноразовый дом ядра стенда (наложение).
const delegateOverlay =
  s18.delegate && local
    ? delegationOverlay({
        delegate: s18.delegate,
        localOverlay: local.overlay,
        fusion: fusionSetting,
      })
    : null;
const overlay = runOverlay({
  armOverlay,
  localOverlay: delegateOverlay ?? local?.overlay ?? null,
  ceiling: ceilingArm,
  repoKey: pairRepoKey,
  merge: mergeOverlay,
});
/** Тикеты заглушки трекера: у группы — все тикеты группы, у входящих — помеченный тикет задачи. */
function trackerIssues() {
  if (!TRACKER_ROADS.has(road)) return null;
  if (road === 'group')
    return prepared.groupTickets.map((t) => ({
      key: t.ticket,
      summary: t.title,
      description: t.prompt,
      type: 'Story',
      assignee: 'agent',
    }));
  return [
    {
      key: prepared.ticket,
      summary: prepared.title,
      description: prepared.prompt,
      type: 'Story',
      labels: [INBOX_LABEL],
      assignee: 'agent',
    },
  ];
}
/**
 * Протокол после прогона своей модели: стенд снят → ни одного сервера модели → видеопамять
 * вернулась; чтения журнала (путь, освобождение, окно), опросы `/slots`, лента. Блок `local` —
 * в run.json, строки ✓/✗ — на экран; итог — все обязательные пункты сошлись.
 */
async function finishLocal({ local, lines, samples, trapRequests, front }) {
  const leg = localLeg;
  const settleMs = local.mode === 'real' ? 60_000 : 20_000;
  const settleStart = Date.now();
  let left;
  let vramAfter;
  for (;;) {
    left = await local.reads.left(ownServers);
    vramAfter = local.reads.vram();
    // Чужой llama-server держит память сам: ждать её возврата незачем, пункт будет «не измерено».
    const done =
      left !== null &&
      left.own.length === 0 &&
      (left.foreign.length > 0 || leg.vramVerdict(local.vramBeforeMiB, vramAfter).ok);
    if (done || Date.now() - settleStart > settleMs) break;
    await wait(1000);
  }
  const slotsRead = local.reads.slots();
  const polls = leg.idleSlotPolls(slotsRead.events);
  const facts = {
    mode: local.mode,
    frontPort: local.frontPort,
    front,
    // Делегат: судятся только ходы на маршрут своей модели — ходы ведущего на D чужими не считаются.
    coverage: s18.delegate
      ? leg.routeCoverage(lines, undefined, { only: true })
      : leg.routeCoverage(lines),
    trapRequests,
    release: leg.releaseFacts(lines),
    left: leg.llamaLeftVerdict(left),
    vram: leg.vramVerdict(local.vramBeforeMiB, vramAfter, undefined, {
      peakMiB: local.vramPeakMiB,
      noLlama: left !== null && left.own.length === 0 && left.foreign.length === 0,
    }),
    ctx: leg.ctxFit(lines, local.context),
    slots:
      slotsRead.measured === false
        ? { ...polls, measured: false, reason: slotsRead.reason }
        : polls,
    feed: leg.feedStaleness(samples),
  };
  const rows = leg.localRows(facts, {
    delegated: Boolean(s18.delegate),
    // Сколько кусков ушло делегату: без них свою модель никто не просил (F-92/F-93/F-112).
    pieces: delegatedPiecesOf(lines).length,
  });
  const passed = rows.every((r) => r.ok);
  mkdirSync(join(runDir, 'local'), { recursive: true });
  // Журнал каждой загрузки модели (падение и перезагрузка — несколько), не только последней.
  for (const from of [local.reads.requestLog, ...local.loadLogs()])
    if (from && existsSync(from)) cpSync(from, join(runDir, 'local', basename(from)));
  const runFile = join(runDir, 'run.json');
  const run = JSON.parse(readFileSync(runFile, 'utf8'));
  run.local = {
    mode: local.mode,
    model: {
      tag: local.tag,
      quant: local.quant,
      context: local.context,
      kvCache: local.kvCache,
      file: local.file,
      sizeBytes: local.sizeBytes,
    },
    binary: local.binary,
    frontPort: local.frontPort,
    front,
    routerPorts: facts.release.servers.map((s) => s.port),
    vramBeforeMiB: local.vramBeforeMiB,
    vramFreeBeforeMiB: local.vramFreeBeforeMiB,
    vramAfterMiB: vramAfter,
    vramDeltaMiB: facts.vram.delta,
    settledMs: Date.now() - settleStart,
    llamaLeft: facts.left.left,
    llamaForeign: facts.left.foreign ?? null,
    trapRequests,
    coverage: facts.coverage,
    release: facts.release,
    ctx: facts.ctx,
    slots: facts.slots,
    feed: facts.feed,
    rows,
    passed,
  };
  writeFileSync(runFile, `${JSON.stringify(run, null, 2)}\n`);
  console.log(`  своя модель ${local.tag} (${local.mode}):`);
  for (const r of rows)
    console.log(
      `  ${r.measured === false ? '?' : r.ok ? '✓' : '✗'} ${r.what}${r.detail ? ` — ${r.detail}` : ''}`,
    );
  console.log(`  лента этапа: ${facts.feed.detail}`);
  return passed;
}

/**
 * Блок `pair` в run.json задачи с парой: плечо пары, правка (у «потолка»), ключ репозитория и
 * строки суда `tier` механических кусков из журналов задачи и её детей — по нему сбор пары судит,
 * что правка дошла до маршрута (у «потолка» — ни одного понижения, строка проекта `ceiling`).
 */
function recordPair(dir, run) {
  const lines = pairJournalLines(dir);
  const evidence = pairEvidence({ lines, ceiling: ceilingArm, repoKey: pairRepoKey });
  run.pair = {
    libraryId: opts.task,
    baseArm,
    variant: ceilingArm ? PAIR_VARIANT : 'default',
    patch: ceilingArm ? MECH_CEILING_PATCH : null,
    repoKey: pairRepoKey,
    ...evidence,
  };
  writeFileSync(join(dir, 'run.json'), `${JSON.stringify(run, null, 2)}\n`);
  const what = ceilingArm
    ? 'правка «потолок» дошла до суда маршрута'
    : 'механика плеча по умолчанию понижена, без правки проекта';
  const detail = evidence.rows
    .map((r) => `${r.unitId}: ${r.asked}→${r.applied} (${r.roleSource})`)
    .join('; ');
  console.log(
    pairApplicable({ pair: evidence, real: !opts.dry })
      ? `  ${evidence.reached ? '✓' : '✗'} ${what} — ${[detail, ...evidence.problems].filter(Boolean).join('; ')}`
      : `  ○ пара ${opts.task}: ${PAIR_NOT_APPLICABLE}`,
  );
  return run.pair;
}

const st = await proofStand({
  label: `proof-${opts.task}`,
  prepared,
  bare,
  // Плечо своей модели — со своим домом CLI и в настоящем режиме: вход человека ему не нужен, а
  // сеанс мимо маршрута ловит заглушка CLI стенда (пункт «мимо local:own запросов нет»).
  // У делегата вход ведущего — настоящий в `--real` (дом человека, как у обычного прогона): стенд своего
  // дома CLI ему не строит.
  dry: opts.dry || (Boolean(local) && !s18.delegate),
  extraPath: toolDirs,
  overlay,
  env: local?.env ?? null,
  issues: trackerIssues(),
  ...(opts.dryMechPlan ? { dryScript: DRY_SCRIPT_MECH_PLAN } : {}),
  ...(opts.dryDirPlan ? { dryScript: DRY_SCRIPT_DIR_PLAN } : {}),
  // Цепочка B (P9 + P10): заметки к правкам ведёт браузер на фронте панели стенда; сухая модель
  // отвечает в чате перехвата на слово и на заметки. Прочие прогоны — без фронта и без этой модели.
  ...(opts.intervene === 'chain-b' ? { web: true } : {}),
  ...(opts.intervene === 'chain-b' && opts.dry ? { dryScript: DRY_SCRIPT_NOTES } : {}),
  // Один агент (P7): сценарий `solo@1` ложится в библиотеку дома ядра, оценка ссылается на него.
  scenarios: opts.preset === 'solo' ? [soloScenario(prepared, { sabotage: opts.sabotage })] : [],
  // Темп заглушки: каждый ход шага держится, у шага появляется середина для хода человека.
  dryPace:
    opts.intervene && opts.dry
      ? { paceMs: Number(opts['pace-ms'] ?? 3000), holdFile: join(workDir, 'model-hold') }
      : null,
});

let stand;
/** Пробник SSE вмешательств: снимается после хода и, если прогон упал раньше, в `finally`. */
let sseProbe = null;
let code = 1;
/**
 * Серверы модели из журнала (`pid` + `start`): протокол после ищет их дерево среди живых и снимает
 * только его — чужой llama-server машины (панель или чат человека) не трогается.
 */
let ownServers = [];
/** Судимая задача: прогон, упавший до чтения журнала, берёт серверы из него же в `finally`. */
let judgedTaskId = null;
// Происхождение снимается ДО прогона: правка дерева во время прогона не должна выдать себя за его код.
// Плечо своей модели идёт на CLI и доме стенда — версия CLI и слой человека к нему не относятся.
const origin = provenance({ repo: REPO, real: !opts.dry && (!local || Boolean(s18.delegate)) });
const started = Date.now();
try {
  // Дом ядра уходит вместе со стендом: крючок стенда копирует `core.jsonl` в каталог прогона после
  // снятия ядра на любом пути удаления — заметки `note(...)` живут только там.
  stand = await startStand(proofStandOptions(st.options, runDir));
  const client = coreClient(stand);
  const entered = await enter({
    road,
    client,
    prepared,
    preset: opts.preset,
    dry: opts.dry,
    // Делегат: задача не целиком на своей модели — набор маршрутов строит суд уровней из настройки.
    local: s18.delegate ? null : local,
    dryRoute: dryCli ? 'cli' : 'stub',
    extras: { stand, forge: st.forge, bare, workDir },
  });
  const { taskId } = entered;
  judgedTaskId = taskId;
  console.log(`${opts.task}: задача ядра ${taskId}, дорога ${road}, пресет ${opts.preset}`);
  const log = [];
  // Своя модель медленнее облачной: настоящему плечу — втрое против бюджета; сухой путь входом CLI
  // поднимает настоящий CLI на каждый шаг — ему час, а не 15 минут заглушки (`runMinutesOf`).
  const minutes = Number(
    opts.minutes ??
      runMinutesOf({
        dry: opts.dry,
        dryCliRoute: dryCli,
        local: Boolean(local),
        budgetMinutes: prepared.budget.minutes,
      }),
  );
  // Лента этапа своей модели (что видит строка состояния), пока задача идёт.
  const samples = [];
  let sampling = Boolean(local);
  const sampler = local
    ? (async () => {
        for (let tick = 0; sampling; tick += 1) {
          // Видеопамять — раз в 20 тактов, такт = 500 мс паузы + ответ /v1/local/activity: не чаще
          // раза в 10 с. nvidia-smi — отдельный процесс на каждое чтение, и чтение синхронное
          // (execFileSync) — оно стоит весь цикл прогона, опрос журнала загрузки тоже.
          if (tick % 20 === 0) {
            const used = local.reads.vram();
            if (Number.isFinite(used))
              local.vramPeakMiB = Number.isFinite(local.vramPeakMiB)
                ? Math.max(local.vramPeakMiB, used)
                : used;
          }
          const got = await client.direct('GET', '/v1/local/activity').catch(() => null);
          const at = Date.now();
          for (const r of got?.body?.routes ?? [])
            samples.push({
              at,
              route: r.route,
              phase: r.phase,
              inFlight: r.inFlight,
              lastMoveAt: r.lastMoveAt,
            });
          await wait(500);
        }
      })()
    : null;
  const driving = drive({
    stand,
    client,
    taskId,
    stop: prepared.stop,
    kind: prepared.kind,
    minutes,
    log,
    // Срок ожидания — время бодрствования: сон машины сдвигает его (замер — та же строка, что в run.json).
    slept: () => sleepOfTree(stand.coreHome, taskId, { log: () => {} }),
    forceHandoff: s18.forceHandoff,
  });
  const ivLog = [];
  // Замер задержки SSE панели (P14 пункт 8): поток событий задачи через прокладку панели, пока идут
  // вмешательства; пробник только предупреждает и снимается ниже, ничего не держит.
  sseProbe = opts.intervene
    ? (await import('./proof/sse-lag.mjs')).startSseProbe({
        url: `${stand.apiUrl}/api/core/tasks/${taskId}/events`,
      })
    : null;
  const moves = opts.intervene
    ? (await import('./proof/interventions.mjs')).intervene({
        chain: opts.intervene,
        stand,
        client,
        taskId,
        dry: opts.dry,
        holdFile: join(workDir, 'model-hold'),
        waitMs: waitMinutesOf(opts) * 60_000,
        log: ivLog,
        outDir: join(runDir, 'notes'),
      })
    : null;
  const [ended, ivFacts] = await Promise.all([driving, moves]);
  const sse = sseProbe ? await sseProbe.stop() : null;
  sampling = false;
  await sampler;
  let localLines = null;
  if (local) {
    const { journalOf } =
      await import('../../apps/core/src/stub-tasks/__fixtures__/proof/interventions/stand.ts');
    const { releaseFacts } = await import('./proof/local-own.mjs');
    const { awaitRelease, openTreeIds, taskTreeLines } = await import('./proof/release-wait.mjs');
    // Освобождение аренды идёт за концом задачи: ждём подтверждений ядра, а не снимаем стенд раньше.
    // Строки — задача и её дети XL; задача, не кончившаяся к сроку, сперва отменяется.
    const released = await awaitRelease({
      ended,
      openIds: () => openTreeIds(stand.coreHome, taskId),
      cancel: async (id, reason) => {
        const got = await client.command(id, 'cancel', { reason });
        if (!got.applied) throw new Error(`${got.status} ${String(got.text ?? '').slice(0, 300)}`);
      },
      read: () =>
        taskTreeLines(stand.coreHome, taskId, (id) => journalOf({ home: stand.coreHome }, id)),
      releaseFacts,
      deadlineMs: local.mode === 'real' ? 180_000 : 60_000,
      wait,
    });
    localLines = released.lines;
    if (released.cancelled)
      console.log(
        `  отмена открытых задач прогона: ${released.cancelled.join('; ') || 'открытых нет'}`,
      );
    ownServers = releaseFacts(localLines).servers.filter((s) => s.pid);
  }
  let interventions;
  if (ivFacts) {
    const { judgeInterventions } = await import('./proof/interventions-judge.mjs');
    const { coreLog: coreNotes, journalOf } =
      await import('../../apps/core/src/stub-tasks/__fixtures__/proof/interventions/stand.ts');
    const home = { home: stand.coreHome };
    interventions = {
      ...judgeInterventions({
        chain: opts.intervene,
        // Шаг ходов мог найтись у ребёнка XL — суд читает журнал той задачи, где шли ходы.
        lines: journalOf(home, ivFacts.taskId ?? taskId),
        coreLog: coreNotes(home),
        facts: ivFacts,
      }),
      log: ivLog,
    };
  }
  // Этап 18: леджер экономии — функции ядра (strip-types), вводятся в сборщик, а не импортируются им.
  const stage18 =
    s18.delegate || s18.forceHandoff
      ? {
          flags: s18,
          fusion: fusionSetting ? { planners: fusionSetting.planners } : null,
          ledger: s18.delegate
            ? await import('../../apps/core/src/economy/delegate/ledger.ts')
            : null,
          viewOf: s18.delegate
            ? (await import('../../apps/core/src/economy/delegate/view.ts')).delegationViewOf
            : null,
        }
      : null;
  const run = collect({
    stage18,
    stand,
    taskId,
    runDir,
    workDir,
    prepared,
    bare,
    setup: client.setup,
    policy: { ...ended, ask: undefined, log },
    entered: { taskIds: entered.taskIds, facts: entered.facts },
    forge: st.forge.state(),
    meta: runMetaOf({
      arm,
      opts,
      road,
      minutes,
      started,
      provenance: origin,
      interventions,
      local,
      // Сон машины — строками `clock.jump` журналов задачи и детей, пока дом ядра жив.
      suspendedMs: sleepOfTree(stand.coreHome, taskId),
    }),
  });
  const slept = sleepLine(run.suspendedMs ?? 0);
  if (slept) console.log(`  ${slept}`);
  for (const r of run.verdict.rows)
    console.log(`  ${r.ok ? '✓' : '✗'} ${r.what}${r.detail ? ` — ${r.detail}` : ''}`);
  // Пункты этапа 18 (делегат / передача на стыке / части): сводка уже в run.json, здесь — на экран.
  if (run.stage18) {
    console.log('  этап 18:');
    for (const r of run.stage18.rows) console.log(rowLine(r));
    for (const w of run.fusion?.warnings ?? []) console.log(`  ! fusion: ${w}`);
  }
  // Плечи этапа 18 идут одним прогоном и пару не судят — её пункт не печатается и в run.json не пишется.
  const pair =
    isPairedTask(opts.task) && !s18.delegate && !s18.forceHandoff ? recordPair(runDir, run) : null;
  // Один агент (P7): пункты `solo:` судят копию журнала и сеансов задачи в каталоге прогона — то, что
  // ядро в самом деле исполнило, а не то, что харнесс положил в библиотеку.
  let soloPassed = true;
  if (opts.preset === 'solo') {
    const journal = readFileSync(join(runDir, 'task', 'journal.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const checks = await soloChecks({
      lines: journal,
      sessionsDir: join(runDir, 'task', 'sessions'),
      prompt: prepared.prompt,
      mode: opts.dry ? 'dry' : 'real',
      cliRoute: Boolean(opts.dryCliRoute),
    });
    const pinned = !opts.dry || opts.dryCliRoute;
    recordSolo(runDir, run, {
      scenario: soloScenario(prepared, { sabotage: opts.sabotage }),
      prompt: prepared.prompt,
      pin: pinned ? SOLO_PIN : null,
      checks,
    });
    for (const c of checks)
      console.log(
        `  solo: ${c.ok === null ? '○' : c.ok ? '✓' : '✗'} ${c.what}${c.detail ? ` — ${c.detail}` : ''}`,
      );
    soloPassed = soloOk(checks);
  }
  if (interventions) {
    console.log(`  вмешательства ${interventions.chain} (${interventions.moves.join(' → ')}):`);
    for (const r of interventions.rows)
      console.log(
        `  ${r.ok ? '✓' : '✗'}${r.weak ? ' (слабо)' : ''} ${r.what}${r.detail ? ` — ${r.detail}` : ''}`,
      );
  }
  if (sse) {
    // Вход `--sse` P14: `legs.sse.lagMs`; слияние нескольких прогонов — `proof/sse-lag.mjs merge`.
    writeFileSync(join(runDir, 'sse-lag.json'), `${JSON.stringify(sse, null, 2)}\n`);
    const sorted = [...sse.lagMs].sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    console.log(
      `  SSE: n=${sse.lagMs.length}, медиана ${sorted.length ? `${median} мс` : '—'}, ` +
        `переподключений ${sse.reconnects}, кадров хвоста ${sse.backlog}`,
    );
  }
  const n = run.judge.numbers;
  console.log(
    `  числа: бюджет ${n.tokens.total.budget}, ходов ${n.tokens.total.turns}, вопросов ${n.asks.total}, вмешательств ${n.interventions.count}, переделок ${n.rework}`,
  );
  let localPassed = true;
  if (local) {
    const trapRequests = st.cliStub?.requests.length ?? 0;
    // Порт, который ядро в самом деле слушало, — из ядра, пока оно живо, а не выбранный харнессом.
    const hold = await client.direct('GET', '/v1/local/hold').catch(() => null);
    const front = hold?.body?.front
      ? { port: hold.body.front.port, listening: hold.body.front.listening === true }
      : null;
    await stand.stop();
    localPassed = await finishLocal({ local, lines: localLines, samples, trapRequests, front });
  }
  console.log(`Каталог прогона: ${runDir}`);
  // Вмешательства судятся своими пунктами (конец задачи — среди них): прочие пункты вердикта
  // печатаются, но код выхода не решают — эталонным прогоном этот прогон не бывает.
  // Плечо пары, не показавшее своего (у «потолка» правка не дошла, у плеча по умолчанию механика
  // не понижена или её нет в сухом плане), — красное: пара иначе ничего не доказывает. Настоящий
  // прогон без механики в плане — пара не применима (`pairApplicable`), не красная.
  const pairOk = pairPassed({ paired: arms[0].paired, pair, real: !opts.dry });
  code =
    (interventions ? interventions.passed : run.verdict.passed) &&
    localPassed &&
    (run.stage18 ? run.stage18.passed : true) &&
    pairOk &&
    soloPassed
      ? 0
      : 1;
  if (code !== 0 && stand) console.log(`\nЖурнал ядра (хвост):\n${stand.coreLog().slice(-3000)}`);
} catch (error) {
  console.log(`✗ прогон не дошёл до конца: ${error?.stack ?? error}`);
  if (stand) console.log(`\nЖурнал ядра (хвост):\n${stand.coreLog().slice(-3000)}`);
} finally {
  await settle('остановка счётчика SSE', () => sseProbe?.stop());
  if (local) {
    // Серверы из журнала — до снятия стенда (снятие удаляет дом ядра с журналом); снимается только
    // СВОЁ дерево, по дескриптору со сверкой времени создания; чужой llama-server лишь называется.
    // Под `settle`: сбой самой уборки (в том числе загрузки `stand.ts`) — строка протокола рядом с кодом
    // выхода, а не исключение из `finally`, которое пропустило бы закрытие хранилища и каталог (F-108).
    const legCleaned = await settle('уборка плеча', async () => {
      const { journalOf } =
        await import('../../apps/core/src/stub-tasks/__fixtures__/proof/interventions/stand.ts');
      const home = stand ? { home: stand.coreHome } : null;
      await localLeg.cleanupLocalLeg({
        reads: local.reads,
        ownServers,
        readJournal: home && judgedTaskId ? () => journalOf(home, judgedTaskId) : null,
        stopStand: stand ? () => stand.stop() : null,
        log: (line) => console.log(line),
      });
    });
    // Уборка плеча не дошла до снятия стенда (не загрузился `stand.ts`) — стенд снимается здесь.
    if (!legCleaned && stand) await settle('снятие стенда', () => stand.stop());
  } else if (stand) await settle('снятие стенда', () => stand.stop());
  await settle('закрытие хранилища', () => st.close());
  // `--real`: разговоры настоящего Claude по репозиторию и копиям прогона — из дома человека в
  // протокол прогона, иначе они копились в `~/.claude/projects` и истории чатов панели навсегда.
  if (!opts.dry) {
    // Без исключения: перенос — улика, а не повод оставить рабочий каталог и подменить код выхода (F-452).
    const { forgetRealTranscriptsSafe } = await import('./proof/real-transcripts.mjs');
    const moved = forgetRealTranscriptsSafe(workDir, { keepIn: runDir }, (line) =>
      console.log(line),
    );
    if (moved) console.log(`Разговоры прогона унесены из дома в протокол: ${moved}`);
  }
  if (!opts.keep) dropRunDir(workDir);
  else console.log(`Рабочий каталог оставлен: ${workDir}`);
}
process.exit(code);
