import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { LeadRole, ReconMap, TaskClassDecision } from '@agentdeck/contracts/core/lead';
import { classSignalsOf } from '../../../conductor/classify/signals.ts';
import { decideRisk } from '../../../conductor/classify/risk.ts';
import { readJournalLines } from '../../../journal/read-lines.ts';
import { textRiskOf } from '../../../lib/task-text/risk-words.ts';
import { covers } from '../../../verifier/key/index.ts';
import { listTaskIds, loadTask, patchPaths } from './library/library.ts';
import { materialiseProofRepo, type ProofRepoId } from './repos/repos.ts';
import type { RepoFacts, RiskRow } from './risk-replay.types.ts';

/**
 * Риск в тени (план эталона, N4): `decideRisk` над записанными фактами без запуска модели.
 * - прогон (`riskOfRun`) — замороженный журнал: `unit.created` (свои пути, роль, контракт) задачи и
 *   её детей XL, признаки решения класса (`classSignals.risk`, покрытие), текст задачи библиотеки;
 * - библиотека (`riskOfLibrary`) — каждая задача v1 без прогона: куски — каталоги единиц эталонной
 *   правки (`packages/<p>`, `services/<s>`, иначе верхний каталог), файлы куска — её файлы,
 *   покрытие — файлы тестов под каталогом в развёрнутом репозитории, классы проверок — реестр
 *   репозитория (`.agentdeck/checks.json`) над каталогом.
 * В выбор ступени ничего не уходит: это замер, на котором решат, включать ли риск вживую.
 */

const TEST_NAME = /\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.go$|(?:^|\/)test_[^/]*\.py$|_test\.py$/;
const SKIP_DIRS: ReadonlySet<string> = new Set(['.git', 'node_modules']);

function walk(root: string, rel = ''): string[] {
  const out: string[] = [];
  for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    const path = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...walk(root, path));
    else out.push(path);
  }
  return out;
}

function repoFactsOf(dir: string): RepoFacts {
  const registry = join(dir, '.agentdeck', 'checks.json');
  const checks = existsSync(registry)
    ? ((
        JSON.parse(readFileSync(registry, 'utf8')) as { checks?: { class: string; cwd?: string }[] }
      ).checks ?? [])
    : [];
  return {
    files: walk(dir),
    checks: checks.map((c) => ({ class: c.class, cwd: c.cwd ?? '' })),
  };
}

/** Каталог единицы по рубрике библиотеки: `packages|services|tools/<имя>`, иначе верхний каталог. */
export function unitDirOf(path: string): string {
  const parts = path.split('/');
  if (['packages', 'services', 'tools'].includes(parts[0]!) && parts.length > 2)
    return parts.slice(0, 2).join('/');
  return parts.length > 1 ? parts[0]! : path;
}

const textOf = (task: { title: string; prompt: string }): string => `${task.title}\n${task.prompt}`;

export function riskOfLibraryTask(id: string, repos: Record<ProofRepoId, RepoFacts>): RiskRow[] {
  const { task, reference } = loadTask(id);
  const paths = patchPaths(reference);
  const repo = repos[task.repo];
  const signals = classSignalsOf({
    map: { files: paths.map((path) => ({ path })) } as unknown as ReconMap,
    registry: null,
    items: 1,
  });
  const units = new Map<string, string[]>();
  for (const p of paths) units.set(unitDirOf(p), [...(units.get(unitDirOf(p)) ?? []), p]);
  return [...units].map(([dir, files]) => ({
    task: id,
    class: task.class,
    source: 'library' as const,
    unit: dir,
    ownedPaths: [dir],
    decision: decideRisk({
      ownedPaths: [dir],
      files,
      role: task.mechanical ? 'mechanical' : 'implement',
      contract: false,
      signalRisk: signals.risk,
      checkCovered: repo.files.some((f) => covers(dir, f) && TEST_NAME.test(f)),
      checkClasses: repo.checks
        .filter((c) => c.cwd !== '' && (covers(c.cwd, dir) || covers(dir, c.cwd)))
        .map((c) => c.class),
      textRisk: textRiskOf(textOf(task)),
      hint: null,
    }),
  }));
}

/** Все задачи библиотеки; репозитории разворачиваются по одному разу в `scratch`. */
export function riskOfLibrary(scratch: string): RiskRow[] {
  mkdirSync(scratch, { recursive: true });
  const repos = {} as Record<ProofRepoId, RepoFacts>;
  try {
    for (const id of ['synthetic', 'backend'] as const) {
      const dir = join(scratch, id);
      materialiseProofRepo(id, dir);
      repos[id] = repoFactsOf(dir);
    }
    return listTaskIds().flatMap((id) => riskOfLibraryTask(id, repos));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function classOf(lines: readonly JournalLine[]): TaskClassDecision | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const d = lines[i]!.data as { class?: string; output?: unknown };
    if (lines[i]!.kind === 'decision' && d.class === 'classify')
      return d.output as TaskClassDecision;
  }
  return null;
}

/** Куски прогона: задача и дети XL (`children/<id>/`), признаки — решение класса их журнала. */
export function riskOfRun(runDir: string, coreTaskId: string, libraryTaskId: string): RiskRow[] {
  const { task } = loadTask(libraryTaskId);
  const journals: { dir: string; id: string }[] = [{ dir: join(runDir, 'task'), id: coreTaskId }];
  const children = join(runDir, 'children');
  if (existsSync(children))
    for (const id of readdirSync(children)) journals.push({ dir: join(children, id), id });
  const parentClass = classOf(readJournalLines(journals[0]!.dir, coreTaskId).lines);
  return journals.flatMap(({ dir, id }) => {
    const lines = readJournalLines(dir, id).lines;
    const cls = classOf(lines) ?? parentClass;
    return lines
      .filter((l) => l.kind === 'unit.created')
      .map((l) => {
        const u = (l as JournalLine<'unit.created'>).data;
        return {
          task: libraryTaskId,
          class: cls?.class ?? task.class,
          source: 'run' as const,
          unit: u.name,
          ownedPaths: u.ownedPaths,
          decision: decideRisk({
            ownedPaths: u.ownedPaths,
            files: [],
            role: (u.role ?? null) as LeadRole | null,
            contract: u.contract,
            signalRisk: cls?.signals.risk ?? [],
            checkCovered: cls?.signals.checkCovered ?? null,
            // Реестр проверок в журнал не пишется: классы проверок над куском прогону неизвестны.
            checkClasses: [],
            textRisk: textRiskOf(textOf(task)),
            hint: null,
          }),
        };
      });
  });
}
