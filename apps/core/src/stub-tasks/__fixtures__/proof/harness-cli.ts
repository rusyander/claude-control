import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { readJournalLines } from '../../../journal/read-lines.ts';
import { armsOf } from './arms.ts';
import { escapesOf } from './escapes.ts';
import { escapesOfRun } from './escapes-run.ts';
import type { DryRef } from './dry-script.types.ts';
import { EMPTY_RUN, hiddenCall, pythonBinary, runCall } from './library/library-runners.ts';
import {
  applyPatch,
  budgetOf,
  LIBRARY_DIR,
  listTaskIds,
  loadTask,
  materialiseHidden,
  patchPaths,
} from './library/library.ts';
import type { LoadedTask, PlanExpectations } from './library/library.types.ts';
import { mutationScore } from './mutation-score.ts';
import { numbersOfRunDir } from './numbers.ts';
import { materialiseProofRepo, readProofManifest } from './repos/repos.ts';
import { matchReview, reviewFindingsOf, type ReviewClaimed } from './review.ts';
import { riskOfLibrary, riskOfRun } from './risk-replay.ts';
import { sabotaged } from './sabotage.ts';
import { classFindingsOf, matchVerifier } from './verifier-match.ts';

/**
 * Половина харнесса P3, которой нужен код ядра (этап 13): `tools/qa/proof-run.mjs` зовёт этот файл
 * ребёнком под `--experimental-strip-types` и читает одну строку JSON. Здесь — подготовка
 * репозитория и эталона, оценка скрытыми тестами (на итоговом дереве И на базе: оценка, не умеющая
 * покраснеть, ничего не доказывает), покрытие плана, сверка находок верификатора, утечка
 * библиотеки в журнал и числа прогона. Стенд, дороги входа и политика ответов — в `tools/qa/proof/`.
 *
 *   prepare  <taskId> <workDir>             → repo/, ref.json; JSON задачи и базы
 *   evaluate <taskId> <finalDir> <baseDir>  → скрытые тесты на итоге и на базе
 *   judge    <taskId> <runDir> <coreTaskId> [setupCmdIds,…] → план, верификатор, утечка, числа, руки
 *            (по `<runDir>/task`; команды подготовки стенда вмешательством не считаются)
 *   prepare-repo <taskDir> <workDir>        → клон настоящего репозитория на базе задачи, ref.json (P8)
 *   judge-repo <taskId> <runDir> <coreTaskId> [setupCmdIds,…] → числа, руки, утечки правки (без библиотеки)
 *   mutate   <finalDir> <baseSha>          → мутанты в коде модели против её же тестов (после evaluate)
 *   escapes  <diffFile> [ownedPathsJson]     → детекторы утечек над диффом (N3; без путей — без суда вне своих)
 *   risk-library <scratchDir>               → риск каждого куска задач библиотеки (N4, в тени)
 *   risk-run <runDir> <coreTaskId> <taskId> → риск кусков замороженного прогона (N4, в тени)
 */

const TAIL = 1_500;

/** Файлы эталона: текст после `reference.patch` на отдельном клоне базы (модель сдаёт файлы, не правку). */
function refFilesOf(loaded: LoadedTask, workDir: string, repoDir: string): DryRef['files'] {
  const scratch = join(workDir, `ref-tree-${loaded.task.id}`);
  materialiseProofRepo(loaded.task.repo, scratch);
  applyPatch(scratch, loaded.reference);
  const files = patchPaths(loaded.reference).map((path) => ({
    path,
    text: existsSync(join(scratch, path)) ? readFileSync(join(scratch, path), 'utf8') : null,
    existed: existsSync(join(repoDir, path)),
  }));
  rmSync(scratch, { recursive: true, force: true });
  return files;
}

/** Задачи библиотеки той же группы (дорога `group`), по ключу тикета. */
function groupOf(task: LoadedTask['task']): LoadedTask[] {
  if (!task.group) return [];
  return listTaskIds()
    .map((id) => loadTask(id))
    .filter((t) => t.task.group?.id === task.group!.id)
    .sort((a, b) => a.task.group!.ticket.localeCompare(b.task.group!.ticket));
}

function prepare(taskId: string, workDir: string, sabotage?: string) {
  const loaded = loadTask(taskId);
  const { task } = loaded;
  const repo = materialiseProofRepo(task.repo, join(workDir, 'repo'));
  const review = loaded.expectations?.kind === 'review' ? loaded.expectations : null;
  const files = review ? [] : refFilesOf(loaded, workDir, repo.dir);
  const own: DryRef = {
    taskId,
    title: task.title,
    prompt: task.prompt,
    class: task.class,
    files: review ? files : sabotaged(files, sabotage, Object.keys(loaded.hidden)),
    ...(task.ticket ? { ticket: task.ticket } : {}),
    ...(review ? { findings: reviewFindingsOf(review, sabotage) } : {}),
  };
  // Группа: каждая задача группы сдаёт эталон своего тикета (заглушка выбирает по брифу);
  // порча трогает только судимую задачу.
  const siblings = groupOf(task);
  const ref: DryRef =
    siblings.length > 0
      ? {
          ...own,
          group: siblings.map((s) =>
            s.task.id === taskId
              ? own
              : {
                  taskId: s.task.id,
                  title: s.task.title,
                  prompt: s.task.prompt,
                  class: s.task.class,
                  files: refFilesOf(s, workDir, repo.dir),
                  ticket: s.task.group!.ticket,
                },
          ),
        }
      : own;
  const refFile = join(workDir, 'ref.json');
  writeFileSync(refFile, `${JSON.stringify(ref, null, 2)}\n`);
  let mrPatch: string | null = null;
  if (review) {
    if (!loaded.mrPatch || !task.mr)
      throw new Error(`${taskId}: kind review needs mr.patch and mr`);
    mrPatch = join(workDir, 'mr.patch');
    writeFileSync(mrPatch, loaded.mrPatch);
  }
  return {
    taskId,
    repoDir: repo.dir,
    baseSha: repo.sha,
    baseBranch: readProofManifest().repos[task.repo].baseBranch,
    title: task.title,
    prompt: task.prompt,
    repo: task.repo,
    entry: task.entry,
    stop: task.stop,
    kind: task.kind,
    class: task.class,
    expectedUnits: task.expectedUnits,
    budget: task.budget,
    ticket: task.ticket ?? null,
    group: task.group ?? null,
    // Тикеты группы для засева заглушки трекера: ключ, заголовок, описание = промпт задачи.
    groupTickets: siblings.map((s) => ({
      taskId: s.task.id,
      ticket: s.task.group!.ticket,
      title: s.task.title,
      prompt: s.task.prompt,
    })),
    mr: review ? { ...task.mr!, patchFile: mrPatch } : null,
    refFile,
    files: files.length,
  };
}

/** Описание задачи настоящего репозитория (`<taskDir>/task.json`, P8): без библиотеки и скрытых тестов. */
interface RepoTask {
  id: string;
  title: string;
  prompt: string;
  class: 'S' | 'M' | 'L';
  expectedUnits: number;
  entry: 'launch';
  stop: 'mr';
  kind: 'code';
  repo: { source: string; baseRef: string; baseSha: string };
  budget?: { tokens: number; minutes: number };
}

function repoTaskOf(taskDir: string): RepoTask {
  const raw = JSON.parse(readFileSync(join(taskDir, 'task.json'), 'utf8')) as Record<
    string,
    unknown
  >;
  const need = (name: string, ok: boolean) => {
    if (!ok) throw new Error(`task.json: ${name} missing or invalid`);
  };
  const text = (v: unknown) => typeof v === 'string' && v.length > 0;
  need('id (rr-<s|m|l>-NN)', typeof raw.id === 'string' && /^rr-[sml]-\d\d$/.test(raw.id));
  need('title', text(raw.title));
  need('prompt', text(raw.prompt));
  need('class (S|M|L)', raw.class === 'S' || raw.class === 'M' || raw.class === 'L');
  need(
    'expectedUnits (>= 1)',
    Number.isInteger(raw.expectedUnits) && (raw.expectedUnits as number) >= 1,
  );
  need("entry ('launch')", raw.entry === 'launch');
  need("stop ('mr')", raw.stop === 'mr');
  need("kind ('code')", raw.kind === 'code');
  const repo = (raw.repo ?? {}) as Record<string, unknown>;
  need('repo.source', text(repo.source));
  need('repo.baseRef', text(repo.baseRef));
  need('repo.baseSha', text(repo.baseSha));
  return raw as unknown as RepoTask;
}

function gitOut(cwd: string, args: string[]): string {
  const run = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    // Системный конфиг Git for Windows несёт autocrlf=true — клон лёг бы с CR, а эталон считан без них.
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
  });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr}`);
  return run.stdout.trim();
}

/**
 * Подготовка задачи настоящего репозитория (P8): клон базы (`--local` — объекты ссылками), голова
 * обязана быть `baseSha` (сдвинувшаяся база — другая задача), `origin` снят, чтобы стенд завёл свой
 * (`makeOrigin` добавляет, а не заменяет). Эталон — по желанию: `reference.patch` ложится на копию
 * только своих файлов, модель сдаёт файлы, не правку. Нет правки — эталон пуст (настоящая модель).
 */
function prepareRepo(taskDir: string, workDir: string) {
  const task = repoTaskOf(taskDir);
  const repoDir = join(workDir, 'repo');
  gitOut(workDir, [
    'clone',
    '-q',
    '--local',
    '--branch',
    task.repo.baseRef,
    task.repo.source,
    repoDir,
  ]);
  const head = gitOut(repoDir, ['rev-parse', 'HEAD']);
  if (head !== task.repo.baseSha) throw new Error(`base moved: ${head} != ${task.repo.baseSha}`);
  gitOut(repoDir, ['remote', 'remove', 'origin']);
  // Дом стенда без глобального конфига Git: у человека имя автора — в его ~/.gitconfig, у копии —
  // в её собственном (как у библиотечных репозиториев, `repos.ts`). Без него коммит собранного
  // дерева в копии деления падал «Author identity unknown» (rr-l-01). Рабочие копии деления делят
  // конфиг клона.
  gitOut(repoDir, ['config', 'user.name', 'proof']);
  gitOut(repoDir, ['config', 'user.email', 'proof@example.invalid']);

  let files: DryRef['files'] = [];
  const patchFile = join(taskDir, 'reference.patch');
  if (existsSync(patchFile)) {
    const patch = readFileSync(patchFile, 'utf8');
    const scratch = join(workDir, `ref-tree-${task.id}`);
    mkdirSync(scratch, { recursive: true });
    const paths = patchPaths(patch);
    for (const path of paths) {
      if (!existsSync(join(repoDir, path))) continue;
      mkdirSync(dirname(join(scratch, path)), { recursive: true });
      copyFileSync(join(repoDir, path), join(scratch, path));
    }
    applyPatch(scratch, patch);
    files = paths.map((path) => ({
      path,
      text: existsSync(join(scratch, path)) ? readFileSync(join(scratch, path), 'utf8') : null,
      existed: existsSync(join(repoDir, path)),
    }));
    rmSync(scratch, { recursive: true, force: true });
  }
  const ref: DryRef = {
    taskId: task.id,
    title: task.title,
    prompt: task.prompt,
    class: task.class,
    files,
  };
  const refFile = join(workDir, 'ref.json');
  writeFileSync(refFile, `${JSON.stringify(ref, null, 2)}\n`);
  return {
    taskId: task.id,
    repoDir,
    baseSha: head,
    baseBranch: task.repo.baseRef,
    title: task.title,
    prompt: task.prompt,
    repo: 'real-repo',
    entry: task.entry,
    stop: task.stop,
    kind: task.kind,
    class: task.class,
    expectedUnits: task.expectedUnits,
    budget: task.budget ?? budgetOf(task),
    ticket: null,
    group: null,
    groupTickets: [],
    mr: null,
    refFile,
    files: files.length,
    repoTask: {
      source: task.repo.source,
      baseRef: task.repo.baseRef,
      baseSha: task.repo.baseSha,
      dir: taskDir,
    },
  };
}

function install(dir: string): string | null {
  if (!existsSync(join(dir, 'package.json'))) return null;
  const r = runCall(dir, {
    runner: 'vitest',
    cwd: '',
    argv: ['pnpm', 'install', '--offline', '--frozen-lockfile'],
  });
  return r.code === 0 ? null : r.out.slice(-TAIL);
}

/** Скрытые тесты в дерево и прогон каждого своим раннером; `ok` — код 0 и прогон не пустой. */
function hiddenRun(loaded: LoadedTask, dir: string, python: string | undefined) {
  const installError = install(dir);
  if (installError) return { installError, results: [], ok: false };
  const results = materialiseHidden(loaded, dir).map((path) => {
    const call = hiddenCall(dir, path);
    const r = runCall(dir, call, python);
    const empty = EMPTY_RUN.test(r.out);
    return {
      path,
      argv: call.argv,
      cwd: call.cwd,
      code: r.code,
      empty,
      ok: r.code === 0 && !empty,
      tail: r.out.slice(-TAIL),
    };
  });
  return { installError: null, results, ok: results.length > 0 && results.every((r) => r.ok) };
}

function evaluate(taskId: string, finalDir: string, baseDir: string) {
  const loaded = loadTask(taskId);
  const python = pythonBinary();
  const final = hiddenRun(loaded, finalDir, python);
  const base = hiddenRun(loaded, baseDir, python);
  // Оценка годна, только если на базе краснеет КАЖДЫЙ скрытый тест (P2 это обещал, здесь — сверено).
  const baseRed = base.results.length > 0 && base.results.every((r) => r.code !== 0 && !r.empty);
  return { final, base, baseRed, passed: final.ok && baseRed };
}

/** Все файлы каталога рекурсивно (журнал, записи проверок). */
function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

/** Путь плана покрыт, если план называет его или файл под ним. */
function planCoverage(expect: PlanExpectations, planText: string) {
  const text = planText.replaceAll('\\\\', '/').replaceAll('\\', '/');
  const rows = expect.mustCover.map((row) => ({
    what: row.what,
    paths: row.paths,
    covered: row.paths.some((p) => text.includes(p.replace(/\/$/, ''))),
  }));
  return { units: expect.units, rows, covered: rows.every((r) => r.covered) };
}

function judge(taskId: string, runDir: string, coreTaskId: string, setupCsv = '') {
  const setupCmdIds = setupCsv.split(',').filter(Boolean);
  const loaded = loadTask(taskId);
  const taskDir = join(runDir, 'task');
  const { lines } = readJournalLines(taskDir, coreTaskId);
  const claims = lines.filter((l) => l.kind === 'step.claimed');
  const kinds = new Map<string, string>();
  for (const l of lines)
    if (l.kind === 'step.started') {
      const d = l.data as { stepId: string; stepKind: string };
      kinds.set(d.stepId, d.stepKind);
    }

  let plan = null;
  if (loaded.expectations?.kind === 'plan') {
    const planText = claims
      .filter((l) => kinds.get((l.data as { stepId: string }).stepId) === 'plan')
      .map((l) => JSON.stringify((l.data as { claim: unknown }).claim))
      .join('\n');
    plan = { ...planCoverage(loaded.expectations, planText), planned: planText.length > 0 };
  }

  let verifier = null;
  if (loaded.task.verifier) {
    // Записи проверок задачи прогон кладёт в `records/` (collect.mjs `copyTaskRecords`).
    const texts = walk(join(runDir, 'records'))
      .filter((file) => file.endsWith('.json'))
      .map((file) => readFileSync(file, 'utf8'));
    const found = classFindingsOf(texts);
    verifier = { ...matchVerifier(loaded.task.verifier.findings, found), found };
  }

  // Ревью (`kind: 'review'`): замечания шагов ревью против заложенных дефектов и итог ревью
  // заметкой в MR (действие `mr-comment` доведено до `action.done`).
  let review = null;
  if (loaded.expectations?.kind === 'review') {
    const claimed = claims
      .filter((l) => kinds.get((l.data as { stepId: string }).stepId) === 'review')
      .flatMap((l) => (l.data as { claim: { findings?: ReviewClaimed[] } }).claim.findings ?? []);
    const comments = new Set(
      lines
        .filter(
          (l) => l.kind === 'action.started' && (l.data as { kind: string }).kind === 'mr-comment',
        )
        .map((l) => (l.data as { actionId: string }).actionId),
    );
    const posted = lines.some(
      (l) => l.kind === 'action.done' && comments.has((l.data as { actionId: string }).actionId),
    );
    review = { ...matchReview(loaded.expectations, claimed), claimed, posted };
  }

  // Библиотека не видна модели: ни один путь к ней не попал в журнал задачи.
  const needles = [LIBRARY_DIR, LIBRARY_DIR.replaceAll('\\', '/'), '__fixtures__/proof/library'];
  const leaks = walk(taskDir).flatMap((file) => {
    const text = readFileSync(file, 'utf8').replaceAll('\\\\', '\\');
    return needles.some((n) => text.includes(n)) ? [relative(runDir, file)] : [];
  });

  return {
    plan,
    verifier,
    review,
    leak: { files: leaks, clean: leaks.length === 0 },
    ...runFacts(runDir, coreTaskId, lines, setupCmdIds),
  };
}

/** Числа, руки и утечки правки — то, что судит и библиотечная задача, и задача настоящего репозитория. */
function runFacts(
  runDir: string,
  coreTaskId: string,
  lines: Parameters<typeof armsOf>[0],
  setupCmdIds: string[],
) {
  return {
    numbers: numbersOfRunDir(runDir, coreTaskId, { setupCmdIds }),
    // Руки выбора модели (N2): первый проход, тяжёлые замечания ревью и цена с весом по `applied`.
    arms: armsOf(lines),
    // Утечки правки (N3): ослабление тестов, секрет, путь риска вне своих путей; `null` — диффа нет.
    escapes: escapesOfRun(runDir, coreTaskId),
  };
}

/**
 * Суд задачи настоящего репозитория (P8): библиотеки нет — ни плана-эталона, ни верификатора, ни ревью,
 * ни утечки (сам репозиторий несёт `__fixtures__/proof/library`, поиск по этим путям ложно краснел бы).
 */
function judgeRepo(_taskId: string, runDir: string, coreTaskId: string, setupCsv = '') {
  const { lines } = readJournalLines(join(runDir, 'task'), coreTaskId);
  return {
    plan: null,
    verifier: null,
    review: null,
    leak: null,
    ...runFacts(runDir, coreTaskId, lines, setupCsv.split(',').filter(Boolean)),
  };
}

const [cmd, ...args] = process.argv.slice(2);
const out = (v: unknown) => process.stdout.write(`${JSON.stringify(v)}\n`);
try {
  if (cmd === 'prepare') out(prepare(args[0]!, args[1]!, args[2]));
  else if (cmd === 'evaluate') out(evaluate(args[0]!, args[1]!, args[2]!));
  else if (cmd === 'judge') out(judge(args[0]!, args[1]!, args[2]!, args[3]));
  else if (cmd === 'prepare-repo') out(prepareRepo(args[0]!, args[1]!));
  else if (cmd === 'judge-repo') out(judgeRepo(args[0]!, args[1]!, args[2]!, args[3]));
  else if (cmd === 'mutate') out(mutationScore(args[0]!, args[1]!, pythonBinary()));
  else if (cmd === 'escapes')
    out(
      escapesOf(readFileSync(args[0]!, 'utf8'), args[1] ? (JSON.parse(args[1]) as string[]) : null),
    );
  else if (cmd === 'risk-library') out(riskOfLibrary(args[0]!));
  else if (cmd === 'risk-run') out(riskOfRun(args[0]!, args[1]!, args[2]!));
  else
    throw new Error(
      `unknown command ${cmd ?? '(none)'}: prepare | prepare-repo | evaluate | judge | judge-repo | mutate | escapes | risk-library | risk-run`,
    );
} catch (error) {
  out({ error: error instanceof Error ? error.message : String(error) });
  process.exitCode = 1;
}
