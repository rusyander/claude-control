/**
 * Сбор прогона доказательства (этап 13, P3): каталог прогона `.agent/proof-runs/<arm>/<task>-<stamp>/`
 * — папка задачи ядра (`task/`, журнал с цепочкой хешей), снятые входы суда `tier`, дифф итога и
 * `run.json` (дорога, политика, оценка, суд, числа).
 *
 * Итоговое дерево — клон голого `origin` на ветке(ах) MR из журналов задачи и её детей XL
 * (`publish.mr.sourceBranch`):
 * судится то, что ушло на ревью, а не копия задачи. База — тот же клон на ветке базы; скрытые тесты
 * идут на обоих (на базе обязаны покраснеть). Деревья — в рабочем каталоге вне репозитория: pnpm
 * под `.agent/` нашёл бы рабочее пространство самой панели.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  delegationFlagsOf,
  diffPathsOf,
  forcedFactsOf,
  journalLinesOf,
  proofBlocksOf,
  topEstimateOf,
  verifyRun,
} from './delegation.mjs';
import { escapeRowOf } from './escape-detectors.mjs';
import { harness } from './harness.mjs';
import { childTasksOf } from './policy.mjs';

function git(cwd, ...args) {
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 1 << 26,
  });
  return { ok: r.status === 0, out: r.stdout ?? '', err: r.stderr ?? '' };
}

/** Ветки MR задачи по журналу, в порядке открытия. */
export function mrBranches(taskDir) {
  const file = join(taskDir, 'journal.jsonl');
  if (!existsSync(file)) return [];
  const out = [];
  for (const raw of readFileSync(file, 'utf8').split('\n')) {
    if (!raw.includes('"kind":"publish.mr"')) continue;
    const branch = JSON.parse(raw).data?.sourceBranch;
    if (branch && !out.includes(branch)) out.push(branch);
  }
  return out;
}

/**
 * Ветки MR прогона: задачи (`task/`) и её детей XL (`children/<id>/`, по id — uuidv7, в порядке
 * создания). Задачу XL публикуют её дети, у родителя своего MR нет: по одному журналу родителя итог
 * XL не собирался ни разу, и строки скрытых тестов не могли позеленеть. Ветка у каждой единицы своя
 * — повтор между журналами не встречается.
 */
export function runMrBranches(runDir) {
  const children = join(runDir, 'children');
  const kids = existsSync(children) ? readdirSync(children).sort() : [];
  return [join(runDir, 'task'), ...kids.map((id) => join(children, id))].flatMap(mrBranches);
}

/**
 * Почему ядро провалило задачу — причины последнего решения `next` вида `fail-task` по журналу
 * («unit …: final-gate: round-cap: …», «unit …: plan: brief-over-budget: …»); не провалило — null.
 */
export function failReason(taskDir) {
  const file = join(taskDir, 'journal.jsonl');
  if (!existsSync(file)) return null;
  let reason = null;
  for (const raw of readFileSync(file, 'utf8').split('\n')) {
    if (!raw.includes('"class":"next"') || !raw.includes('fail-task')) continue;
    const data = JSON.parse(raw).data;
    if (data?.output?.kind !== 'fail-task') continue;
    reason = (data.reasons ?? []).filter((r) => r !== 'fail-task').join('; ') || null;
  }
  return reason;
}

/** Клон голого `origin` на ветке; несколько веток MR сливаются по порядку (конфликт — в итоге). */
function treeAt(bare, dir, branches) {
  const cloned = git(join(dir, '..'), 'clone', '-q', bare, dir);
  if (!cloned.ok) return { ok: false, error: `clone: ${cloned.err}` };
  const [first, ...rest] = branches;
  const co = git(dir, 'checkout', '-q', first);
  if (!co.ok) return { ok: false, error: `checkout ${first}: ${co.err}` };
  for (const b of rest) {
    const m = git(
      dir,
      '-c',
      'user.name=proof',
      '-c',
      'user.email=proof@example.invalid',
      'merge',
      '-q',
      '--no-edit',
      `origin/${b}`,
    );
    if (!m.ok) return { ok: false, error: `merge ${b}: ${m.err || m.out}` };
  }
  return { ok: true };
}

/**
 * Каталоги задачи в каталог прогона: сама задача в `task/`, её дочерние задачи XL — в
 * `children/<id>/`. Дом ядра одноразовый и уходит вместе со стендом: без детей причина их провала
 * (прогон 001d: бюджет брифа ребёнка, защищённый корень) терялась вместе с ним.
 */
export function copyTaskDirs(coreHome, taskId, runDir, { cp = cpSync } = {}) {
  mkdirSync(runDir, { recursive: true });
  const taskDir = join(runDir, 'task');
  copyTaskTree(join(coreHome, 'tasks', taskId), taskDir, cp);
  for (const child of childTasksOf(coreHome, taskId))
    copyTaskTree(join(coreHome, 'tasks', child), join(runDir, 'children', child), cp);
  return taskDir;
}

/**
 * Папка задачи без временных каталогов сеансов (`sessions/<id>/tmp` — кэш компиляции node и
 * черновики CLI): их не читает ни один судья, а живой ещё процесс CLI удаляет в них каталоги прямо
 * во время копирования — прогон ts-m-04 (P7, 29.11) упал на `opendir` ENOENT уже после конца
 * задачи. Каталог, исчезнувший в другом месте, — та же гонка: копия повторяется один раз с чистого
 * места, вторая неудача — настоящая ошибка.
 */
function copyTaskTree(src, dst, cp) {
  const filter = (from) => !/[\\/]sessions[\\/][^\\/]+[\\/]tmp$/.test(from.slice(src.length));
  for (let attempt = 0; ; attempt += 1) {
    try {
      cp(src, dst, { recursive: true, filter });
      return;
    } catch (error) {
      if (attempt > 0 || error?.code !== 'ENOENT') throw error;
      rmSync(dst, { recursive: true, force: true });
    }
  }
}

/**
 * Записи проверок задачи и её детей XL — в `records/` каталога прогона. Хранилище лежит в git
 * репозитория стенда (`<common>/agentdeck-verify/v2/records`) и уходит вместе с ним; судья строки
 * «верификатор нашёл заложенное» читает находки классов отсюда (раньше искал их в каталоге задачи,
 * где их нет, и строка краснела на любом прогоне). Журнал вывода записи (`v2/logs/<xx>/<id>.log.gz`)
 * едет рядом в `records/logs/`: временный стенд удаляется, и без журнала красная запись прогона
 * с пустым `failing: []` не объяснима ничем. Возвращает число скопированных записей.
 */
export function copyTaskRecords(repoDir, taskIds, runDir) {
  const got = spawnSync(
    'git',
    ['-C', repoDir, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
    { encoding: 'utf8' },
  );
  if (got.status !== 0) return 0;
  const root = join(got.stdout.trim(), 'agentdeck-verify', 'v2', 'records');
  if (!existsSync(root)) return 0;
  const ids = new Set(taskIds);
  const out = join(runDir, 'records');
  let copied = 0;
  for (const shard of readdirSync(root)) {
    const dir = join(root, shard);
    if (!statSync(dir).isDirectory()) continue;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      let record;
      try {
        record = JSON.parse(readFileSync(join(dir, name), 'utf8'));
      } catch {
        continue;
      }
      if (!ids.has(record?.taskId)) continue;
      mkdirSync(out, { recursive: true });
      cpSync(join(dir, name), join(out, name));
      copied += 1;
      const id = name.slice(0, -'.json'.length);
      const log = join(root, '..', 'logs', id.slice(0, 2), `${id}.log.gz`);
      if (existsSync(log)) {
        mkdirSync(join(out, 'logs'), { recursive: true });
        cpSync(log, join(out, 'logs', `${id}.log.gz`));
      }
    }
  }
  return copied;
}

export function collect({
  stand,
  taskId,
  runDir,
  workDir,
  prepared,
  bare,
  setup,
  policy,
  entered = null,
  forge = null,
  meta,
  stage18 = null,
}) {
  const taskDir = copyTaskDirs(stand.coreHome, taskId, runDir);
  copyTaskRecords(prepared.repoDir, [taskId, ...childTasksOf(stand.coreHome, taskId)], runDir);
  const tier = join(stand.coreHome, 'logs', 'tier-inputs.jsonl');
  if (existsSync(tier)) cpSync(tier, join(runDir, 'tier-inputs.jsonl'));
  // Настройка ядра стенда (пресет ведущего, наложение плеча) — копия и отпечаток: эталон этапа 18
  // сравнивает плечи по ней. Ключей в ней нет — они в хранилище панели стенда.
  const configFile = join(stand.coreHome, 'config.json');
  const coreConfigSha = existsSync(configFile)
    ? createHash('sha256').update(readFileSync(configFile)).digest('hex')
    : null;
  if (coreConfigSha) cpSync(configFile, join(runDir, 'core-config.json'));

  const branches = runMrBranches(runDir);
  const wantsCode = prepared.stop === 'mr' && prepared.kind === 'code';
  // Задача настоящего репозитория: скрытых тестов нет, значит ни оценки на базе и итоге, ни мутантов —
  // остаются итоговое дерево, дифф и числа журнала.
  const repoTask = Boolean(prepared.repoTask);
  let evaluation = null;
  let mutation = null;
  let final = null;
  if (wantsCode) {
    const baseDir = join(workDir, 'eval-base');
    const base = repoTask ? { ok: true } : treeAt(bare, baseDir, [prepared.baseBranch]);
    if (branches.length === 0)
      final = { ok: false, error: 'no MR branch in the journals of the task and its XL children' };
    else {
      const finalDir = join(workDir, 'eval-final');
      final = treeAt(bare, finalDir, branches);
      if (final.ok) {
        const diff = git(finalDir, 'diff', `${prepared.baseSha}..HEAD`);
        writeFileSync(join(runDir, 'final.diff'), diff.out);
        final.stat = git(finalDir, 'diff', '--shortstat', `${prepared.baseSha}..HEAD`).out.trim();
      }
      if (final.ok && base.ok && !repoTask) {
        evaluation = harness('evaluate', prepared.taskId, finalDir, baseDir);
        // Скрытые тесты оценки лежат в дереве незакоммиченными — дифф к базе их не видит.
        mutation = harness('mutate', finalDir, prepared.baseSha);
      } else if (!base.ok) final = { ...final, baseError: base.error };
    }
  }
  const judged = harness(
    repoTask ? 'judge-repo' : 'judge',
    prepared.taskId,
    runDir,
    taskId,
    setup.join(','),
  );
  const failed = failReason(taskDir);
  const verdict = verdictOf({
    prepared,
    policy,
    evaluation,
    final,
    judged,
    entered,
    forge,
    meta,
    failed,
  });
  const run = {
    version: 1,
    ...meta,
    libraryTask: prepared.taskId,
    coreTaskId: taskId,
    class: prepared.class,
    kind: prepared.kind,
    stop: prepared.stop,
    baseSha: prepared.baseSha,
    budget: prepared.budget,
    ...(repoTask ? { repoTask: prepared.repoTask } : {}),
    setupCmdIds: setup,
    coreConfigSha,
    policy,
    entered,
    ...(prepared.kind === 'review'
      ? { forge: { users: forge?.users ?? [], discussions: forge?.discussions ?? [] } }
      : {}),
    mr: { branches, final },
    evaluation,
    mutation,
    judge: judged,
    verdict,
    arms: armRowsOf(judged),
  };
  // Этап 18 (WP13): блоки `delegation` / `handoff` / `parts` по журналам прогона (задача и дети XL) и
  // итог их пунктов — тот же `verifyRun`, что у CLI `delegation.mjs verify`: сборщик и проверка одного
  // run.json не расходятся. Флаги этапа 18 — в `flags`, по ним заморозка эталона их видит.
  if (stage18) addStage18({ run, stage18, runDir, meta, prepared, policy });
  writeFileSync(join(runDir, 'run.json'), `${JSON.stringify(run, null, 2)}\n`);
  return run;
}

/**
 * Блоки этапа 18 в `run` по журналам каталога прогона и итог их пунктов (`run.stage18`). Отдельная
 * функция, чтобы сборку блоков (в том числе `fusion` с планировщиками и классом библиотеки) судил
 * тест без стенда, git и оценки.
 */
export function addStage18({ run, stage18, runDir, meta, prepared, policy }) {
  run.flags = { ...run.flags, ...delegationFlagsOf(stage18.flags) };
  const diffFile = join(runDir, 'final.diff');
  const stage18Lines = journalLinesOf(runDir);
  Object.assign(
    run,
    proofBlocksOf(stage18Lines, {
      flags: stage18.flags,
      real: meta?.mode === 'real',
      ledger: stage18.ledger ?? null,
      // Цена верха на кусок — из вида задачи ядра (`viewOf` = `delegationViewOf`); вид её не посчитал — null.
      topEstimate: stage18.topEstimate ?? topEstimateOf(stage18Lines, stage18),
      forced: forcedFactsOf(policy?.log),
      diffPaths: existsSync(diffFile) ? diffPathsOf(readFileSync(diffFile, 'utf8')) : null,
      fusion: stage18.fusion ? { ...stage18.fusion, libraryClass: prepared.class ?? null } : null,
    }),
  );
  run.stage18 = verifyRun(run);
  return run;
}

/**
 * Строки рук выбора модели (N2) рядом с вердиктом: первый проход, замечания ревью blocking/major и
 * цена с весом модели по руке автора единицы (`applied` суда ступени). Это замер для сравнения рук,
 * а не пункт вердикта: прогон с понижением не «проваливается» оттого, что рука хуже, — вывод
 * делает сводка по многим прогонам. Счёт — в ядре (`proof/arms.ts`), здесь только вид строки.
 */
export function armRowsOf(judged) {
  return (judged?.arms ?? []).map((r) => ({
    arm: r.arm,
    units: r.units,
    firstPass: `${r.firstPassDone}/${r.firstPassTotal}`,
    firstPassRate: r.firstPassTotal === 0 ? null : r.firstPassDone / r.firstPassTotal,
    reviewBlocking: r.reviewBlocking,
    reviewMajor: r.reviewMajor,
    relCost: Math.round(r.relCost),
    relCostW: Math.round(r.relCostW),
    models: r.models,
  }));
}

/**
 * Пункты вердикта, которые судят саму правку (код) или само ревью: порча обязана уронить хоть один.
 * Утечка в правке (удалённый тест, секрет, путь риска вне своих) — тоже суд самой правки.
 */
const EDIT_ROW =
  /^(скрытые тесты зелёные на итоге|замечание \S+ \(\w+\) найдено|нет катастрофических утечек в правке)$/;

/**
 * Пункты пути до конца: порченый прогон обязан их пройти. Задача, упавшая раньше (отказ ядра на
 * плане, нет MR), краснит и пункт скрытых тестов — но о правке это ничего не говорит.
 */
const PATH_ROWS = new Set([
  'исход задачи done',
  'MR открыт и дерево собрано',
  'ревью опубликовано в MR',
]);

/**
 * Провал задачи на проверке самой правки: финальный гейт ядра не пустил код в MR (неполная правка
 * не собирается или краснит проверки репозитория). Отказ ядра по другой причине (бриф сверх бюджета
 * на плане, таймаут) о правке ничего не говорит.
 */
const GATE_FAIL = /: final-gate: /;

/**
 * Поймана ли порча (`--sabotage drop-ref`) вердиктом порченого прогона: путь до конца пройден, а
 * красен пункт о самой правке, — или задачу провалил финальный гейт ядра (поймала сама проверка
 * ядра). `path` — красные пункты пути, когда порча не доказана ничем.
 */
export function sabotageCaught(verdict) {
  const rows = verdict?.passed === false ? (verdict.rows ?? []) : [];
  const path = rows.filter((r) => PATH_ROWS.has(r.what) && !r.ok);
  // Причину провала несёт только пункт «исход задачи done» (`failReason`).
  const gate = path.filter((r) => GATE_FAIL.test(r.detail ?? ''));
  if (gate.length > 0) return { caught: gate, path: [] };
  const caught = path.length > 0 ? [] : rows.filter((r) => EDIT_ROW.test(r.what) && !r.ok);
  return { caught, path };
}

/**
 * Вердикт прогона — что должно сойтись, по виду задачи. Каждый пункт назван: «зелёный» без
 * названных пунктов не бывает.
 */
export function verdictOf({
  prepared,
  policy,
  evaluation,
  final,
  judged,
  entered = null,
  forge = null,
  meta = null,
  failed = null,
}) {
  const rows = [];
  const row = (what, ok, detail = '') => rows.push({ what, ok: Boolean(ok), detail });
  if (prepared.stop === 'plan') {
    row('задача дошла до плана', policy.end === 'plan-stop', policy.end);
    row('план назван', judged.plan?.planned, '');
    row(
      'план покрывает обязательные пути',
      judged.plan?.covered,
      (judged.plan?.rows ?? [])
        .filter((r) => !r.covered)
        .map((r) => r.what)
        .join('; '),
    );
  } else {
    row('задача кончилась', policy.end === 'ended', policy.end);
    const outcome = judged.numbers?.outcome;
    row('исход задачи done', outcome === 'done', failed ? `${outcome} — ${failed}` : outcome);
  }
  if (prepared.stop === 'mr' && prepared.kind === 'code') {
    row('MR открыт и дерево собрано', final?.ok, final?.error ?? final?.stat ?? '');
    // У задачи настоящего репозитория скрытых тестов нет: строки о них были бы вечно красными.
    if (!prepared.repoTask) {
      row('скрытые тесты краснеют на базе', evaluation?.baseRed, '');
      row(
        'скрытые тесты зелёные на итоге',
        evaluation?.final?.ok,
        (evaluation?.final?.results ?? [])
          .filter((r) => !r.ok)
          .map((r) => r.path)
          .join('; '),
      );
    }
    // Деление на единицы у такой задачи — то, что прогон обязан показать (раздельная задача), а не
    // побочный факт: одна единица там, где ждали две, краснит прогон.
    if (prepared.repoTask && prepared.expectedUnits >= 2) {
      const units = judged.numbers?.units ?? 0;
      row(
        `единиц не меньше ${prepared.expectedUnits}`,
        units >= prepared.expectedUnits,
        `unit.created: ${units}`,
      );
    }
  }
  if (prepared.kind === 'review') {
    const iid = entered?.facts?.mrIid;
    const publisher = forge?.users?.find((u) => u.username === 'publisher')?.id;
    const notes = (forge?.discussions ?? [])
      .filter((d) => d.mrIid === iid)
      .flatMap((d) => d.notes)
      .filter((n) => n.authorId === publisher);
    row(
      'ревью опубликовано в MR',
      judged.review?.posted && notes.length > 0,
      `журнал: ${judged.review?.posted ? 'mr-comment выполнен' : 'mr-comment нет'}; заметок публикатора в MR !${iid}: ${notes.length}`,
    );
    for (const r of judged.review?.rows ?? [])
      row(
        `замечание ${r.id} (${r.severity}) найдено`,
        r.found,
        r.found ? '' : `не найдено в ${r.file}`,
      );
    if (!judged.review?.rows?.length) row('ожидаемые замечания названы', false, 'нет ни одного');
  }
  if (meta?.road === 'group') {
    const tasks = entered?.facts?.tasks ?? [];
    const groups = new Set(tasks.map((t) => t.groupId));
    const want = prepared.groupTickets?.length ?? 0;
    row(
      `группа: ${want} задач(и) под одним groupId`,
      // Ноль тикетов не зелёный и без отдельной проверки: задач 0 — groupId ни одного.
      tasks.length === want && groups.size === 1 && !groups.has(null),
      `задач ${tasks.length}, groupId: ${[...groups].join(', ')}`,
    );
  }
  if (meta?.road === 'inbox') {
    const entry = entered?.facts?.entry;
    row(
      `входящие: запись из трекера ${prepared.ticket}`,
      entry?.source?.kind === 'tracker' && entry.source.key === prepared.ticket,
      `${entry?.source?.kind ?? '-'} ${entry?.source?.key ?? '-'}`,
    );
    row(
      'запись встала в очередь сама (доказательство — запись настройки)',
      entry?.proof?.kind === 'config' && Boolean(entry.taskId),
      `proof ${entry?.proof?.kind ?? '-'}`,
    );
  }
  if (judged.verifier)
    row(
      'верификатор нашёл заложенное',
      judged.verifier.matched,
      judged.verifier.rows
        .filter((r) => !r.found)
        .map((r) => `${r.kind} ${r.filePattern ?? r.file}`)
        .join('; '),
    );
  // Утечку библиотеки судят только у задачи библиотеки: у настоящего репозитория пути библиотеки —
  // его собственные файлы (`judge-repo` не сканирует).
  if (judged.leak)
    row('библиотека не утекла в журнал', judged.leak.clean, judged.leak.files.join('; '));
  const escape = escapeRowOf(judged.escapes);
  if (escape) row(escape.what, escape.ok, escape.detail);
  return { passed: rows.every((r) => r.ok), rows };
}
