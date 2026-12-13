import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { CORE_MCP_SERVER } from '@agentdeck/contracts/core/model-tools';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import type { OsKind } from '../../platform/os-kind.ts';
import { foldsCaseAt, joinPath, pathFlavour } from '../../platform/paths.ts';
import { canonicalPath } from '../observer-wiring/effect-class.ts';

/**
 * Авторство правок шага передачи куска, отданного делегату (этап 18, P228, FIX3): копию делит идущий
 * шаг-родитель, и файл вне путей передачи, изменившийся со старта дочернего шага, мог править
 * родитель. Кто правил, ядро читает из своих же строк `tool.event` (кран наблюдателя,
 * `observer-wiring/tool-events.ts`): у каждой — шаг сессии, класс действия и канонический путь
 * правки. Строки пишет любой переходник, чей поток несёт вызовы, через своё сопоставление права,
 * так что правило одно на все CLI, без флагов по переходнику.
 *
 * Файл — родителя, только если родитель правил его с известной целью, делегат его не правил и
 * делегат не делал ни одного вызова, который пишет с неизвестной ядру целью (оболочка, «другое»,
 * подагент, чужой MCP, правка без пути, вызов без конца). Иначе — считается за делегатом
 * (закрыто при сомнении), и причина решения называет, почему. Правили оба — правка делегата:
 * откат вернёт файл к основе, правка родителя теряется, и это названо.
 */

/**
 * Инструменты ядра, которые копию не пишут. `check` — тоже: результат проверки ядро отдаёт повтором
 * по ключу (03b §Process capture), а повтор предполагает, что проверка дерево не меняет.
 * Браузерные `browse_*` сюда не входят: про файлы копии у них договора нет.
 */
const CORE_NON_WRITING = [
  'step_done',
  'core_state',
  'unit_diff',
  'ask_human',
  'blocker',
  'hand_off',
  'check',
] as const;

/** Классы `effectOf`, вызов которых может писать файлы с неизвестной ядру целью. */
const BLIND_CLASSES = new Set(['exec', 'other', 'agent']);

/** Разделители, которыми CLI склеивают имя сервера MCP и инструмента (`mcp__agentdeck__check`). */
const NAME_SEPARATORS = new Set(['_', '.', '/', ':', '-']);

/**
 * Голова имени вызова — сервер ядра целиком: `agentdeck` или `mcp` + разделитель + `agentdeck`
 * (`mcp__agentdeck`, `mcp.agentdeck`). Сегмент сверяется точно: `agentdeck-fs`, `myagentdeck`,
 * `mcp__evil__agentdeck` — чужие серверы (F-34, F-35).
 */
function isCoreServerHead(head: string): boolean {
  let end = head.length;
  while (end > 0 && NAME_SEPARATORS.has(head[end - 1] ?? '')) end -= 1;
  const server = head.slice(0, end);
  if (server === CORE_MCP_SERVER) return true;
  if (!server.endsWith(CORE_MCP_SERVER)) return false;
  const prefix = server.slice(0, server.length - CORE_MCP_SERVER.length);
  return (
    prefix.startsWith('mcp') &&
    prefix.length > 3 &&
    prefix.length <= 5 &&
    [...prefix.slice(3)].every((c) => NAME_SEPARATORS.has(c))
  );
}

/**
 * Инструмент ядра по имени вызова: хвост — имя инструмента, перед ним разделитель, а голова —
 * сервер ядра целиком (`isCoreServerHead`). Посимвольно, без регулярного выражения: имя — строка
 * CLI, не текст модели.
 */
export function isCoreNonWritingTool(name: string): boolean {
  const lower = name.toLowerCase();
  for (const tool of CORE_NON_WRITING) {
    if (!lower.endsWith(tool)) continue;
    const head = lower.slice(0, lower.length - tool.length);
    const sep = head.at(-1);
    if (sep === undefined || !NAME_SEPARATORS.has(sep)) continue;
    if (isCoreServerHead(head)) return true;
  }
  return false;
}

/** Окно суда: шаг родителя, попытка делегата и строка её старта. */
export interface AuthorWindow {
  parentStepId: string;
  attemptStepId: string;
  fromSeq: number;
}

/** Окно по свёртке; `null` — попытки нет в свёртке (суд без авторства). */
export function authorWindowOf(
  state: Pick<TaskFoldState, 'steps'>,
  parentStepId: string,
  attemptStepId: string,
): AuthorWindow | null {
  const attempt = state.steps[attemptStepId];
  if (!attempt) return null;
  return { parentStepId, attemptStepId, fromSeq: attempt.startedSeq };
}

/**
 * Попытка, отданная делегату, для повтора на D: прежняя попытка того же шага передачи (круг − 1)
 * той же единицы; `null` — повтор первый или попытки нет.
 */
export function previousAttemptOf(
  state: Pick<TaskFoldState, 'steps'>,
  unitId: string,
  stepDefId: string,
  round: number,
): string | null {
  for (const [stepId, rec] of Object.entries(state.steps)) {
    if (rec.unitId === unitId && rec.stepDefId === stepDefId && rec.round === round - 1)
      return stepId;
  }
  return null;
}

export interface Authors {
  /** Канонические пути, которые правили сессии родителя (вызов прошёл). */
  parent: ReadonlySet<string>;
  /** Канонические пути, которые правили сессии попытки делегата (любой исход вызова). */
  delegate: ReadonlySet<string>;
  /** Вызовы делегата без известной цели записи (имя инструмента; `<no recorded call>` — нет ни одного). */
  blind: readonly string[];
}

export const NO_RECORDED_CALL = '<no recorded call>';

type ToolEventLine = JournalLine<'tool.event'>;
type ToolStartedLine = JournalLine<'tool.started'>;

/** Авторы правок в окне по строкам журнала (после строки старта попытки). */
export function authorsOf(lines: readonly JournalLine[], w: AuthorWindow): Authors {
  const parent = new Set<string>();
  const delegate = new Set<string>();
  const blind: string[] = [];
  const started = new Map<string, string>();
  const ended = new Set<string>();
  let recorded = false;
  for (const line of lines) {
    if (line.seq <= w.fromSeq) continue;
    const ofParent = line.stepId === w.parentStepId;
    const ofDelegate = line.stepId === w.attemptStepId;
    if (!ofParent && !ofDelegate) continue;
    if (line.kind === 'tool.started') {
      if (!ofDelegate) continue;
      recorded = true;
      const d = (line as ToolStartedLine).data;
      if (d) started.set(`${d.sessionId}\u0000${d.toolUseId}`, d.tool);
      continue;
    }
    if (line.kind !== 'tool.event') continue;
    const d = (line as ToolEventLine).data;
    if (ofDelegate) recorded = true;
    // Данные строки вынесены в артефакт или замаскированы: цель не сверить.
    if (!d || line.masked !== undefined) {
      if (ofDelegate) blind.push(d?.tool ?? '<unreadable line>');
      continue;
    }
    if (ofDelegate) ended.add(`${d.sessionId}\u0000${d.toolUseId}`);
    // Отказ CLI: вызов не исполнялся.
    if (d.denied === true) continue;
    if (ofParent) {
      if (d.effectClass === 'edit' && d.target !== '' && !d.isError) parent.add(d.target);
      continue;
    }
    if (d.effectClass === 'edit') {
      if (d.target === '') blind.push(d.tool);
      // Ошибка правки не доказывает, что файл не тронут: правка делегата засчитывается.
      else delegate.add(d.target);
    } else if (d.effectClass === 'mcp' || d.effectClass === 'other') {
      // Инструмент ядра узнаётся по имени и там, где переходник не выделяет MCP (ACP: «другое»).
      if (!isCoreNonWritingTool(d.tool)) blind.push(d.tool);
    } else if (BLIND_CLASSES.has(d.effectClass)) blind.push(d.tool);
  }
  for (const [key, tool] of started) {
    if (!ended.has(key) && !isCoreNonWritingTool(tool)) blind.push(tool);
  }
  if (!recorded) blind.push(NO_RECORDED_CALL);
  return { parent, delegate, blind };
}

/** Канон пути файла копии в той же форме, что цель `tool.event`. */
export function canonOf(copyDir: string, rel: string, os: OsKind): string {
  return normalTarget(canonicalPath(joinPath(os, copyDir, rel), null, os), os);
}

// Вид пути — из platform/ (P51): ядро выше него модуль путей ОС не берёт.
const normalTarget = (target: string, os: OsKind): string => {
  const normal = pathFlavour(os).normalize(target);
  // Тот же ответ, что у суда путей (`OWNERSHIP_FOLD_CASE`): macOS нечувствителен, как и Windows (F-36).
  return foldsCaseAt(undefined, os) ? normal.toLowerCase() : normal;
};

export interface CountedFile {
  path: string;
  why: 'delegate' | 'mixed' | 'blind' | 'unattributed';
}

export interface Attribution {
  /** Правка родителя: не судится и откатом не трогается. */
  kept: string[];
  /** Остаются за делегатом (судятся как вне путей, откатываются). */
  counted: CountedFile[];
}

/** Разбор файлов вне путей передачи, изменившихся с основы (пути относительные к копии). */
export function attributeOutside(
  files: readonly string[],
  copyDir: string,
  authors: Authors,
  os: OsKind,
): Attribution {
  const parent = new Set([...authors.parent].map((t) => normalTarget(t, os)));
  const delegate = new Set([...authors.delegate].map((t) => normalTarget(t, os)));
  const kept: string[] = [];
  const counted: CountedFile[] = [];
  for (const path of files) {
    const c = canonOf(copyDir, path, os);
    if (delegate.has(c)) counted.push({ path, why: parent.has(c) ? 'mixed' : 'delegate' });
    else if (!parent.has(c)) counted.push({ path, why: 'unattributed' });
    else if (authors.blind.length > 0) counted.push({ path, why: 'blind' });
    else kept.push(path);
  }
  return { kept, counted };
}

/** Суд авторства файлов попытки делегата по журналу задачи; `null` — попытки нет в свёртке. */
export function attributeHandOff(
  lines: readonly JournalLine[],
  state: Pick<TaskFoldState, 'steps'>,
  parentStepId: string,
  attemptStepId: string,
  files: readonly string[],
  copyDir: string,
  os: OsKind,
): { attribution: Attribution; authors: Authors } | null {
  const w = authorWindowOf(state, parentStepId, attemptStepId);
  if (!w) return null;
  const authors = authorsOf(lines, w);
  return { authors, attribution: attributeOutside(files, copyDir, authors, os) };
}

/** Строк причин о файлах не больше этого; остальное — счётом. */
const REASONS_MAX = 20;

/** Причины решения владения: почему файл оставлен родителю или посчитан за делегатом. */
export function attributionReasons(a: Attribution, authors: Authors): string[] {
  const tools = [...new Set(authors.blind)];
  const shown = tools.slice(0, 5).join(', ') + (tools.length > 5 ? `, +${tools.length - 5}` : '');
  const lines = [
    ...a.kept.map(
      (p) => `${p}: written by the parent session during the hand-off — not the delegate's`,
    ),
    ...a.counted.flatMap((f) => {
      if (f.why === 'mixed')
        return [
          `${f.path}: written by the parent and by the delegate — rolled back with the draft, the parent edit is lost`,
        ];
      if (f.why === 'blind')
        return [
          `${f.path}: the parent wrote it, but the delegate made ${authors.blind.length} call(s) with no known write target (${shown}): author unknown`,
        ];
      if (f.why === 'unattributed')
        return [
          `${f.path}: no session wrote it with a known target (shell or untargeted tool): author unknown`,
        ];
      return [];
    }),
  ];
  if (lines.length <= REASONS_MAX) return lines;
  return [...lines.slice(0, REASONS_MAX), `+${lines.length - REASONS_MAX} more attribution notes`];
}
