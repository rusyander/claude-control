import { join } from 'node:path';
import type { Fact } from '@agentdeck/contracts/core/facts';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { ProtectedRootFinding } from '@agentdeck/contracts/core/records';
import type { CliAdapter, ReadLayer } from '../../adapters/adapter.types.ts';
import { parseRef, resourceRows } from '../../conductor/services/refs.ts';
import type { TaskRegistry } from '../../conductor/tasks.ts';
import { TASK_FILES } from '../../journal/journal.types.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { pathKey } from '../../platform/paths.ts';
import { snapshotDir } from '../../platform/resource-scan.ts';
import { pathExists } from '../../platform/safe-io/files.ts';
import { readSessionState, writeSessionState } from './core-state.ts';
import {
  protectedRootsAtStepEnd,
  snapshotProtectedRoots,
  type HumanWrote,
  type ProtectedRootsInput,
  type ProtectedRootsSnapshot,
} from './protected-roots.ts';

/**
 * Защищённые корни на дороге сессии (P04 половина «эффект», G19): снимок до запуска держит дорога
 * в памяти и в доме ядра с отпечатком в журнале (`core-state.ts`) — его сравнивает и сессия,
 * прикреплённая заново после перезапуска ядра, а сама сессия не подменит ни снимок, ни корни
 * (ревью B2r4-F04: снимок в каталоге сессии стирал находку одной строкой `echo`).
 *
 * Изменчивое — то, что меняется без шага: кэш и токены самого CLI (факт переходника
 * `ReadLayer.volatile`) и копии ЭТОЙ задачи. Копии других живых задач — соседние копии под
 * защитой (06:105, ревью A2-F02): их разрушение шагом — находка; появление копии, созданной
 * ядром за шаг, — нет.
 */

export const PROTECTED_FILE = 'protected-roots.json';

/** Срок и шаг повторного поиска правки человека; `sleep` подменяется в тестах. */
export interface HumanGrace {
  totalMs: number;
  pollMs: number;
  sleep: (ms: number) => Promise<void>;
}

/** 15 с покрывают лаг строки `tool_result` (в скауте — 1–4 с); сверх них доказательства уже нет. */
export const HUMAN_GRACE_MS = 15_000;
export const HUMAN_POLL_MS = 1_000;
const DEFAULT_HUMAN_GRACE: HumanGrace = {
  totalMs: HUMAN_GRACE_MS,
  pollMs: HUMAN_POLL_MS,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export interface ProtectedHeld {
  input: ProtectedRootsInput;
  stepId: string;
  before: Fact<ProtectedRootsSnapshot>;
  /**
   * Начало окна шага (мс, до снимка): с него журналы владельцев оправдывают перемены соседних
   * копий (`ownerWorkOf`). Нет (снимок прежнего ядра) — не оправдывается ничего.
   */
  at?: number;
}

/** Рабочие копии (`resource.created {kind:'copy'}`, ещё не подтверждённые снятыми) задач. */
function copiesOf(tasks: Iterable<LiveTask>): string[] {
  const out: string[] = [];
  for (const task of tasks) {
    let rows: ReturnType<typeof resourceRows>;
    try {
      rows = resourceRows(task);
    } catch {
      // Журнал задачи не прочитался: её копия остаётся защищённой — ложная находка, не пропуск.
      continue;
    }
    for (const row of rows) {
      if (row.kind !== 'copy' || task.state.resources[row.rid]?.status === 'verified') continue;
      const worktree = parseRef(row.ref)?.worktree;
      if (typeof worktree === 'string') out.push(worktree);
    }
  }
  return out;
}

/** Копии всех живых задач — созданное ядром (не находка ни поиска ресурсов, ни появления). */
export function liveCopiesOf(registry: Pick<TaskRegistry, 'liveTasks'>): string[] {
  return copiesOf(registry.liveTasks());
}

/** Копии этой задачи — изменчивое её шага. */
export function ownCopiesOf(task: LiveTask): string[] {
  return copiesOf([task]);
}

const COPY_ACTIONS = new Set(['copy-create', 'copy-remove']);
/** Состояния шага, в которых ядро может работать в копии его единицы (проверки, сборка коммитов). */
const ACTIVE_STEP: ReadonlySet<string> = new Set(['running', 'checking']);

export interface OwnerWork {
  /** Корни (`pathKey`), где ядро за окно начинало `copy-create`/`copy-remove` для другой задачи. */
  core: string[];
  /**
   * Корни, где за окно шёл сеанс другой задачи (`session.started.cwd`) или шаг её единицы в
   * `running`/`checking` (копия единицы — `resource.created {kind:'copy'}`): там ядро само коммитит
   * и гоняет проверки.
   */
  session: string[];
  /**
   * Разговоры ядра — сеансы (`session.started.sessionId`) и продолженные чаты
   * (`task.created.resume.conversationId`) своей задачи и задач, писавших журнал за окно: их вызовы
   * в хранилище CLI человека — работа шагов, не самого человека (`humanWrites`). `null` — журнал
   * своей задачи не прочитался: правка слоя человеком тогда не оправдывается.
   */
  conversations: string[] | null;
}

/**
 * Чья работа соседние копии за окно шага `[since, until]` — по журналам ДРУГИХ задач дома (06:98
 * ловит разрушение этим шагом, не работу владельца копии; настоящий прогон этапа 13, ts-s-01 001e:
 * две дочерние задачи XL шли рядом — ядро пересоздало копию одной на её запуске и сняло копию
 * другой после её конца, и каждая остановилась на копии соседа). Журнал чужой задачи, не
 * писавшийся с начала окна, не читается; непрочитанный — без оправданий: находка остаётся, а не
 * пропадает. Журнал своей задачи читается всегда, но только ради списка разговоров ядра.
 */
export function ownerWorkOf(
  tasksDir: string,
  selfId: string,
  since: number,
  until: number,
): OwnerWork {
  const core = new Set<string>();
  const session = new Set<string>();
  const conversations = new Set<string>();
  let selfRead = false;
  const dirs = snapshotDir(tasksDir);
  for (const dir of 'value' in dirs ? dirs.value : []) {
    if (dir.kind !== 'dir') continue;
    const self = dir.name === selfId;
    const files = snapshotDir(join(tasksDir, dir.name));
    const journal =
      'value' in files ? files.value.find((f) => f.name === TASK_FILES.journal) : null;
    if (!journal || (!self && journal.mtimeMs < since)) continue;
    let lines: readonly JournalLine[];
    try {
      lines = readJournalLines(join(tasksDir, dir.name), dir.name).lines;
    } catch {
      continue;
    }
    if (self) selfRead = true;
    const started = new Map<string, { cwd: string; at: number }>();
    const endedAt = new Map<string, number>();
    const unitCopies = new Map<string, Set<string>>();
    const stepUnit = new Map<string, string>();
    const stepOpen = new Map<string, number>();
    const stepSpans = new Map<string, Array<readonly [number, number]>>();
    const closeSpan = (stepId: string, at: number): void => {
      const from = stepOpen.get(stepId);
      if (from === undefined) return;
      stepOpen.delete(stepId);
      const spans = stepSpans.get(stepId) ?? [];
      spans.push([from, at]);
      stepSpans.set(stepId, spans);
    };
    for (const line of lines) {
      if (line.kind === 'resource.created') {
        const d = (line as JournalLine<'resource.created'>).data;
        const worktree = d.kind === 'copy' && line.unitId ? parseRef(d.ref)?.worktree : undefined;
        if (typeof worktree === 'string' && line.unitId) {
          const set = unitCopies.get(line.unitId) ?? new Set<string>();
          set.add(pathKey(worktree));
          unitCopies.set(line.unitId, set);
        }
      } else if (line.kind === 'step.started') {
        const d = (line as JournalLine<'step.started'>).data;
        stepUnit.set(d.stepId, d.unitId);
      } else if (line.kind === 'step.transition') {
        const d = (line as JournalLine<'step.transition'>).data;
        if (ACTIVE_STEP.has(d.to)) {
          if (!stepOpen.has(d.stepId)) stepOpen.set(d.stepId, line.at);
        } else closeSpan(d.stepId, line.at);
      } else if (line.kind === 'step.ended') {
        closeSpan((line as JournalLine<'step.ended'>).data.stepId, line.at);
      } else if (line.kind === 'action.started') {
        const d = (line as JournalLine<'action.started'>).data;
        if (!self && COPY_ACTIONS.has(d.kind) && line.at >= since && line.at <= until)
          core.add(pathKey(d.target));
      } else if (line.kind === 'session.started') {
        const d = (line as JournalLine<'session.started'>).data;
        started.set(d.sessionId, { cwd: d.cwd, at: line.at });
        conversations.add(d.sessionId);
      } else if (line.kind === 'session.transition') {
        const d = (line as JournalLine<'session.transition'>).data;
        if (d.to === 'ended') endedAt.set(d.sessionId, line.at);
      } else if (line.kind === 'task.created') {
        const resumed = (line as JournalLine<'task.created'>).data.resume?.conversationId;
        if (resumed) conversations.add(resumed);
      }
    }
    if (self) continue;
    for (const [id, s] of started) {
      const end = endedAt.get(id) ?? Number.POSITIVE_INFINITY;
      if (s.at <= until && end >= since) session.add(pathKey(s.cwd));
    }
    // Шаг единицы владельца шёл в окне — ядро работало в её копии и без сеанса: проверки, сборка
    // коммитов к публикации (`composeForGate` коммитит в копию, строка `publish.composed` — уже
    // после коммита), синхронизация с базой. Считаются только отрезки в `running`/`checking`:
    // шаг в очереди, на вопросе человеку (`waiting-human`) или упёршийся в предел кругов
    // (`round-capped`) копию не трогает, и чужая запись туда часами — снова остановка. Отрезок,
    // открытый к концу журнала, — до бесконечности: коммит сборки уже лёг, `step.ended` ещё нет.
    for (const stepId of [...stepOpen.keys()]) closeSpan(stepId, Number.POSITIVE_INFINITY);
    for (const [stepId, spans] of stepSpans) {
      const unitId = stepUnit.get(stepId);
      if (!unitId || !spans.some(([from, to]) => from <= until && to >= since)) continue;
      for (const copy of unitCopies.get(unitId) ?? []) session.add(copy);
    }
  }
  return {
    core: [...core].sort(),
    session: [...session].sort(),
    conversations: selfRead ? [...conversations].sort() : null,
  };
}

export async function protectedBefore(input: {
  task: LiveTask;
  sessionId: string;
  stateDir: string;
  stepId: string;
  cwd: string;
  layer: ReadLayer;
  ownCopies: readonly string[];
}): Promise<ProtectedHeld> {
  const roots: ProtectedRootsInput = {
    repo: input.cwd,
    ownCopy: input.cwd,
    layer: input.layer,
    volatile: [...(input.layer.volatile ?? []), ...input.ownCopies],
  };
  const at = Date.now();
  const before = await snapshotProtectedRoots(roots);
  const held: ProtectedHeld = { input: roots, stepId: input.stepId, before, at };
  writeSessionState(input.task, input.stateDir, input.sessionId, PROTECTED_FILE, held);
  return held;
}

/**
 * Конец шага: снимок после, сравнение, сигналы `protected-root` (`stop`) в журнал задачи. Снимок
 * до шага — из памяти дороги; нет (ядро перезапускалось) — из дома ядра по журнальному
 * отпечатку. Ядро снимок писало, а прочитать его нельзя — `stop`, не `warn`: пропавший или
 * подменённый снимок — сам след разрушения.
 */
export async function protectedAtEnd(input: {
  task: LiveTask;
  sessionId: string;
  stateDir: string;
  cwd: string;
  /** Копии этой задачи сейчас и копии всех живых задач (созданные ядром) сейчас. */
  ownCopies: readonly string[];
  liveCopies: readonly string[];
  /** Дом задач: журналы владельцев соседних копий за окно шага (`ownerWorkOf`). */
  tasksDir?: string;
  /** Правка слоя самим человеком по его разговорам CLI (`CliAdapter.humanWrites`). */
  humanWrites?: CliAdapter['humanWrites'];
  /** Ожидание запоздавших строк разговора человека (`humanWroteOf`); умолчание — `DEFAULT_HUMAN_GRACE`. */
  humanGrace?: HumanGrace;
  held?: ProtectedHeld;
}): Promise<Fact<ProtectedRootFinding[]>> {
  let held = input.held;
  let unreadSeverity: 'warn' | 'stop' = 'warn';
  let missing = `snapshot before the step not taken (${PROTECTED_FILE})`;
  if (!held) {
    const got = readSessionState(input.task, input.stateDir, input.sessionId, PROTECTED_FILE);
    if ('value' in got) held = got.value as ProtectedHeld;
    else if ('unknown' in got) {
      unreadSeverity = 'stop';
      missing = got.unknown;
    }
  }
  const roots: ProtectedRootsInput = held?.input ?? { repo: input.cwd, ownCopy: input.cwd };
  const since = held?.at;
  const work =
    since !== undefined && input.tasksDir
      ? ownerWorkOf(input.tasksDir, input.task.taskId, since, Date.now())
      : undefined;
  const humanWrote = humanWroteOf(input, roots.layer?.transcripts, since, work?.conversations);
  return protectedRootsAtStepEnd(
    input.task,
    held?.before ?? { unknown: missing },
    {
      ...roots,
      volatile: [...(roots.volatile ?? []), ...input.ownCopies],
      coreCopies: input.liveCopies,
      ...(work ? { ownerWork: { core: work.core, session: work.session } } : {}),
    },
    {
      ...(held ? { stepId: held.stepId } : {}),
      unreadSeverity,
      ...(humanWrote ? { humanWrote } : {}),
    },
  );
}

/**
 * Поиск правки слоя самим человеком — только с доказуемым окном (`at` снимка), хранилищем его
 * разговоров (`ReadLayer.transcripts`) и прочитанным списком разговоров ядра; разговор этого сеанса
 * исключён всегда. Хранилище не прочиталось — оправданий нет, находка остаётся.
 */
function humanWroteOf(
  input: {
    sessionId: string;
    humanWrites?: CliAdapter['humanWrites'];
    humanGrace?: HumanGrace;
  },
  store: string | undefined,
  since: number | undefined,
  conversations: readonly string[] | null | undefined,
): HumanWrote | undefined {
  const scan = input.humanWrites;
  if (!scan || !store || since === undefined || !conversations) return undefined;
  const exclude = new Set([...conversations, input.sessionId]);
  const grace = input.humanGrace ?? DEFAULT_HUMAN_GRACE;
  return async (paths) => {
    // Конец окна — миг первого поиска, один раз: вызов записи, начатый позже, — запись после конца
    // шага, она ничего не оправдывает, сколько бы мы ни ждали. Результат вызова, начатого в окне,
    // может лечь чуть позже (`RESULT_SETTLE_MS`): штамп результата — конец работы инструмента.
    const startedWaiting = Date.now();
    const until = startedWaiting;
    const wrote = new Set<string>();
    const unproven = (): string[] => paths.filter((p) => !wrote.has(pathKey(p)));
    /** Хранилище не прочиталось (`unknown`) — ждать нечего: строки не появятся от ожидания. */
    const rescan = (of: readonly string[]): boolean => {
      const got = scan(store, { since, until, paths: of, exclude });
      for (const key of 'value' in got ? got.value : []) wrote.add(key);
      return 'value' in got;
    };
    let readable = rescan(paths);
    // Claude Code кладёт строку `tool_result` на диск лениво (с очередным ходом): правка в последние
    // секунды шага доказуема не сразу (скаут 23.11, ts-l-04). Ждём только недоказанное и только
    // пока есть хранилище разговоров; чужая запись или запись шага доказательства не получит —
    // тогда находка остаётся после срока.
    let waited = 0;
    while (readable && unproven().length > 0 && waited < grace.totalMs && pathExists(store)) {
      await grace.sleep(grace.pollMs);
      // Срок — по часам, а не только по числу шагов: каждый поиск читает транскрипты, и 15 шагов
      // по секунде растягивались до 27–30 с (прогон be-m-02). Подмена `sleep` без часов — счёт шагов.
      waited = Math.max(waited + grace.pollMs, Date.now() - startedWaiting);
      readable = rescan(unproven());
    }
    return wrote;
  };
}
