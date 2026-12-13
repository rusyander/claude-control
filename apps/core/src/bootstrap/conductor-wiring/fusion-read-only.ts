import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { pinnedBaseOf } from '../../conductor/copy/index.ts';
import { fusionPinned, isFusionDefId } from '../../conductor/fusion/index.ts';
import type { ConductorHooks, HookVerdict, StepCtx } from '../../conductor/run/run.types.ts';
import { unitBaseOf } from '../../conductor/units/index.ts';
import type { AppendInput } from '../../journal/journal.types.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { sha256Hex } from '../../platform/core-config/files.ts';
import { readDraftFile } from '../../platform/draft-files.ts';
import { readChangedFiles } from '../../platform/git/history.ts';
import { git } from '../../platform/git/run.ts';
import { factReason } from '../../platform/os-kind.ts';
import type { ConductorWiringDeps } from './conductor-wiring.types.ts';
import { discardHandOffDraft } from './delegation-draft.ts';
import { dirtyOutside } from './hand-off-base.ts';

/**
 * План-кандидат слияния (P229a) — только чтение, и это держит ядро, а не одни слова брифа и флаги
 * CLI. Вид шага `plan` уже снимает запись флагами переходника и дорогой права (`read-only-step`), но
 * CLI, который флаг пропустил или пишет мимо дороги права, правил бы копию оценки: следующий
 * кандидат и судья читали бы чужую правку как код задачи. Суд одинаков для любого CLI.
 *
 * Снимок — один на единицу, на старте ПЕРВОГО кандидата: чем копия уже отличается от базы единицы
 * (файл → содержимое) и какие игнорируемые git записи в ней есть (`git status --ignored`, F-15).
 * Сверка с ним и откат к нему (`discardHandOffDraft`, тот же откат, что черновик делегата) идут:
 * на заявлении кандидата — изменённое отказывает шаг кодом `fusion-candidate-edit`, слот закрыт
 * проваленным; на старте следующего кандидата и судьи — шаг кандидата мог кончиться не заявлением
 * (срок, окно маршрута, отказ сеанса — `failStep` крючков не зовёт, F-14), его правка откатывается
 * раньше, чем её прочтёт следующий; в конце задачи, кончившейся после кандидатов раньше судьи.
 * Новая игнорируемая запись — тоже правка: её файлы удаляются. Правка внутри игнорируемой записи,
 * уже бывшей на снимке (`node_modules/`), не видна — содержимое таких записей снимок не держит.
 *
 * Снимок лежит и в журнале (`fusion.snapshot`: путь + sha256 содержимого), поэтому перезапуск ядра
 * посреди шага его не теряет (F-52): файл, чьё содержимое с тех пор не менялось, восстанавливается
 * из копии; изменённый после снимка без сохранённого содержимого не трогается и называется. Нет
 * строки вовсе (журнал старше строки, строка замаскирована) — суд от базы единицы: дифф пуст —
 * чисто, иначе отказ `fusion-candidate-unjudged` «core restarted mid-step». Снимок не снялся (git не
 * прочитал копию, больше `MAX_SNAPSHOT_BYTES` изменённого, путей больше предела) — заявление
 * кандидата отказано тем же кодом без отката: доказать «ничего не правил» не по чему.
 */

export const FUSION_EDIT_CODE = 'fusion-candidate-edit';
export const FUSION_UNJUDGED_CODE = 'fusion-candidate-unjudged';
const RESTARTED = 'core restarted mid-step';

/** Больше этого изменённого против базы снимок не снимается. */
const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
/** Пределы строки `fusion.snapshot` и `fusion.reverted` — те же числа, что в контракте. */
const SNAPSHOT_FILES_MAX = 2000;
const SNAPSHOT_IGNORED_MAX = 5000;
const REVERTED_NAMED_MAX = 50;
/** Сколько путей причина называет по имени. */
const NAMED_PATHS = 5;
// Пути git читает буквально: `src/[id].tsx` — имя файла, а не шаблон.
const GIT_CALL = { timeoutMs: 30_000, extraEnv: { GIT_LITERAL_PATHSPECS: '1' } };
/** Пачка путей на вызов git: командная строка Windows — около 32 тыс. символов. */
const PATHS_PER_CALL = 200;

const ok: HookVerdict = { ok: true };
const pass = { verdict: ok, sections: [] };
const SAID_UNJUDGED = 'candidate copy not judged read-only';

/** Снимок копии единицы перед первым кандидатом. */
interface Snap {
  kind: 'snap';
  /** Первый кандидат: фаза слияния считается от его старта. */
  stepId: string;
  dir: string;
  files: Map<string, Buffer | null>;
  ignored: ReadonlySet<string>;
  /** Изменённые после снимка файлы без сохранённого содержимого (снимок из журнала). */
  lost: Set<string>;
}
/** `unread` — снимок не снялся; `unknown` — строка снимка есть, но не читается (маска). */
type Held = Snap | { kind: 'unread' | 'unknown'; stepId: string; reason: string };

const nulList = (out: string): string[] => out.split('\0').filter((p) => p !== '');

/** База единицы: закреплённая первой попыткой копии, иначе база задачи или ветка предшественника. */
function baseRefOf(task: LiveTask, unitId: string): string | { unknown: string } {
  const pinned = pinnedBaseOf(task, unitId);
  if (pinned) return pinned;
  const unit = task.state.units[unitId];
  if (!unit) return { unknown: `unit ${unitId} is not in the live task` };
  const units = Object.entries(task.state.units).map(([id, u]) => ({ unitId: id, ...u }));
  const base = unitBaseOf(unit, units, task.state.created?.repos ?? []);
  if ('unknown' in base) return base;
  return base.kind === 'base' ? base.sha : base.branch;
}

/** Игнорируемые записи копии, как их свёрнуто пишет `git status --ignored` (каталог — `dir/`). */
async function ignoredOf(dir: string): Promise<Set<string> | { unknown: string }> {
  try {
    const out = await git(
      dir,
      ['status', '--porcelain=v1', '-z', '--ignored', '--untracked-files=normal'],
      GIT_CALL,
    );
    const entries = nulList(out.stdout);
    const found = new Set<string>();
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i]!;
      if (e.startsWith('!! ')) found.add(e.slice(3));
      // Переименование и копия в индексе несут второй путь отдельной записью.
      else if (e.startsWith('R') || e.startsWith('C')) i++;
    }
    return found;
  } catch (error) {
    return { unknown: `git status --ignored: ${String(error)}` };
  }
}

/** Файлы внутри новых игнорируемых записей: откат их удаляет. Читается ДО отката `.gitignore`. */
async function filesUnder(dir: string, entries: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < entries.length; i += PATHS_PER_CALL) {
    const part = entries.slice(i, i + PATHS_PER_CALL);
    const listed = await git(
      dir,
      ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', ...part],
      GIT_CALL,
    );
    out.push(...nulList(listed.stdout));
  }
  return out;
}

/** Снять снимок: изменённое против базы с содержимым и игнорируемые записи; `{unknown}` — не снялся. */
async function snapshotOf(dir: string, ref: string) {
  const changed = await readChangedFiles(dir, ref);
  if (!('value' in changed)) return { unknown: factReason(changed) };
  if (changed.value.length > SNAPSHOT_FILES_MAX)
    return { unknown: `more than ${SNAPSHOT_FILES_MAX} files changed against the base` };
  const files = new Map<string, Buffer | null>();
  let bytes = 0;
  for (const path of changed.value) {
    const read = readDraftFile(dir, path);
    if ('unknown' in read) return { unknown: `${path}: ${read.unknown}` };
    const content = 'value' in read ? read.value : null;
    bytes += content?.length ?? 0;
    if (bytes > MAX_SNAPSHOT_BYTES)
      return { unknown: `more than ${MAX_SNAPSHOT_BYTES} bytes changed against the base` };
    files.set(path, content);
  }
  const ignored = await ignoredOf(dir);
  if ('unknown' in ignored) return ignored;
  if (ignored.size > SNAPSHOT_IGNORED_MAX)
    return { unknown: `more than ${SNAPSHOT_IGNORED_MAX} ignored entries in the copy` };
  return { files, ignored };
}

/** Первая строка снимка единицы в журнале — действует она. */
function snapshotRowOf(task: LiveTask, unitId: string): JournalLine<'fusion.snapshot'> | null {
  for (const line of readJournalLines(task.dir, task.taskId).lines) {
    if (line.kind !== 'fusion.snapshot') continue;
    const row = line as JournalLine<'fusion.snapshot'>;
    if (row.unitId === unitId || (row.data as { unitId?: unknown } | null)?.unitId === unitId)
      return row;
  }
  return null;
}

/** Снимок из строки журнала: файл, не менявшийся с тех пор, даёт своё содержимое из копии. */
function fromRow(row: JournalLine<'fusion.snapshot'>, dir: string | null): Held {
  const d = row.data as JournalLine<'fusion.snapshot'>['data'] | null;
  const stepId = d?.stepId ?? row.stepId ?? '';
  if (!d || row.masked) return { kind: 'unknown', stepId, reason: 'the snapshot row is masked' };
  if (d.unread !== null) return { kind: 'unread', stepId, reason: d.unread };
  const at = dir ?? d.dir;
  const files = new Map<string, Buffer | null>();
  const lost = new Set<string>();
  for (const f of d.files) {
    const read = readDraftFile(at, f.path);
    const now = 'value' in read ? read.value : null;
    const same =
      !('unknown' in read) &&
      (f.sha256 === null ? now === null : now !== null && sha256Hex(now) === f.sha256);
    if (same) files.set(f.path, now);
    else lost.add(f.path);
  }
  return { kind: 'snap', stepId, dir: at, files, ignored: new Set(d.ignored), lost };
}

/**
 * Фаза слияния единицы ещё идёт: после старта первого кандидата шли только кандидаты и попытки
 * одного шага-судьи, ни одна не сдана. Иначе правка в копии — уже работа задачи, не кандидата.
 */
function phaseOpen(
  task: LiveTask,
  unitId: string,
  firstStepId: string,
  current: { stepId: string; defId: string } | null,
): boolean {
  const from = task.state.steps[firstStepId]?.startedSeq;
  if (from === undefined) return false;
  const others = new Set<string>(current && !isFusionDefId(current.defId) ? [current.defId] : []);
  for (const [id, st] of Object.entries(task.state.steps)) {
    if (st.unitId !== unitId || st.startedSeq < from || id === current?.stepId) continue;
    if (isFusionDefId(st.stepDefId)) continue;
    if (st.state === 'done') return false;
    others.add(st.stepDefId);
  }
  return others.size <= 1;
}

function named(paths: readonly string[]): string {
  const shown = paths.slice(0, NAMED_PATHS).join(', ');
  return paths.length > NAMED_PATHS ? `${shown} +${paths.length - NAMED_PATHS} more` : shown;
}

function refusal(code: string, reason: string, facts: Record<string, unknown>) {
  const verdict: HookVerdict = { ok: false, stop: 'step', code, reason };
  return { verdict, facts };
}

type Checked =
  | { kind: 'clean' }
  | { kind: 'unknown'; reason: string }
  | { kind: 'edited'; edited: string[]; reverted: string[]; left: string[]; removed: string[] }
  | { kind: 'failed'; edited: string[]; error: string };

/** Сверка копии со снимком и откат найденного; файл без сохранённого содержимого остаётся. */
async function checkAndRevert(task: LiveTask, unitId: string, snap: Snap): Promise<Checked> {
  const ref = baseRefOf(task, unitId);
  if (typeof ref !== 'string') return { kind: 'unknown', reason: ref.unknown };
  const now = await readChangedFiles(snap.dir, ref);
  if (!('value' in now)) return { kind: 'unknown', reason: factReason(now) };
  const ignored = await ignoredOf(snap.dir);
  if ('unknown' in ignored) return { kind: 'unknown', reason: ignored.unknown };
  const fresh = [...ignored].filter((p) => !snap.ignored.has(p));
  const edited = [
    ...new Set([...dirtyOutside(snap.files, snap.dir, now.value, []), ...snap.lost, ...fresh]),
  ];
  if (edited.length === 0) return { kind: 'clean' };
  const left: string[] = [];
  // Ссылка, созданная кандидатом, удалена сама (её цель вне копии не тронута): discardHandOffDraft
  // кладёт её и в `left`, и сюда — в «не тронуто» её не называть.
  const removed: string[] = [];
  let reverted: string[];
  try {
    const base = new Map(snap.files);
    for (const p of await filesUnder(snap.dir, fresh)) if (!base.has(p)) base.set(p, null);
    const lost = snap.lost;
    reverted = await discardHandOffDraft(
      snap.dir,
      ref,
      { paths: [], unitOwned: [], base, keptOf: (dirty) => dirty.filter((p) => lost.has(p)) },
      left,
      removed,
    );
  } catch (error) {
    return { kind: 'failed', edited, error: String(error) };
  }
  // Изменённое без сохранённого содержимого вернуть не к чему: оно — новая точка сверки, иначе
  // каждый следующий чистый кандидат отказывался бы за чужую правку.
  const kept = [...snap.lost];
  for (const p of kept) {
    const read = readDraftFile(snap.dir, p);
    if (!('unknown' in read)) snap.files.set(p, 'value' in read ? read.value : null);
  }
  snap.lost.clear();
  const untouched = left.filter((p) => !removed.includes(p));
  return { kind: 'edited', edited, reverted, left: [...untouched, ...kept], removed };
}

export function fusionReadOnlyHooks(deps: ConductorWiringDeps): ConductorHooks {
  const held = new WeakMap<LiveTask, Map<string, Held>>();
  /** Шаги кандидатов, чей старт уже прошёл: повторный заход того же шага правку не откатывает. */
  const seen = new WeakMap<LiveTask, Set<string>>();

  function heldOf(task: LiveTask, unitId: string, dir: string | null): Held | null {
    const perTask = held.get(task) ?? new Map<string, Held>();
    held.set(task, perTask);
    const known = perTask.get(unitId);
    if (known) return known;
    const row = snapshotRowOf(task, unitId);
    if (!row) return null;
    const got = fromRow(row, dir);
    perTask.set(unitId, got);
    return got;
  }

  function seenOf(task: LiveTask): Set<string> {
    const set = seen.get(task) ?? new Set<string>();
    seen.set(task, set);
    return set;
  }

  function append(task: LiveTask, row: AppendInput): void {
    try {
      task.append(row);
    } catch (error) {
      deps.note('fusion.journal-failed', {
        taskId: task.taskId,
        kind: row.kind,
        why: String(error),
      });
    }
  }

  async function takeSnapshot(task: LiveTask, s: StepCtx, dir: string): Promise<void> {
    const ref = baseRefOf(task, s.unitId);
    const snap = typeof ref === 'string' ? await snapshotOf(dir, ref) : ref;
    const got: Held =
      'unknown' in snap
        ? { kind: 'unread', stepId: s.stepId, reason: String(snap.unknown) }
        : { kind: 'snap', stepId: s.stepId, dir, ...snap, lost: new Set() };
    held.get(task)?.set(s.unitId, got);
    const files =
      got.kind === 'snap'
        ? [...got.files].map(([path, c]) => ({ path, sha256: c === null ? null : sha256Hex(c) }))
        : [];
    append(task, {
      kind: 'fusion.snapshot',
      actor: 'core',
      unitId: s.unitId,
      stepId: s.stepId,
      data: {
        unitId: s.unitId,
        stepId: s.stepId,
        dir,
        files,
        ignored: got.kind === 'snap' ? [...got.ignored] : [],
        unread: got.kind === 'snap' ? null : got.reason,
      },
    });
  }

  function noteReverted(
    task: LiveTask,
    unitId: string,
    stepId: string | null,
    at: 'claim' | 'next-step' | 'task-end',
    got: Extract<Checked, { kind: 'edited' }>,
  ): void {
    append(task, {
      kind: 'fusion.reverted',
      actor: 'core',
      unitId,
      ...(stepId ? { stepId } : {}),
      data: {
        unitId,
        stepId,
        at,
        paths: got.edited.slice(0, REVERTED_NAMED_MAX),
        count: got.edited.length,
        left: got.left.slice(0, REVERTED_NAMED_MAX),
        removedLinks: got.removed.slice(0, REVERTED_NAMED_MAX),
      },
    });
  }

  /** Нет строки снимка (журнал старше её, ядро перезапущено): суд от базы единицы. */
  async function judgeFromBase(task: LiveTask, s: StepCtx, dir: string) {
    const unread = { fusionReadOnly: 'unread' };
    const ref = baseRefOf(task, s.unitId);
    if (typeof ref !== 'string')
      return refusal(FUSION_UNJUDGED_CODE, `${SAID_UNJUDGED}: ${ref.unknown}`, unread);
    const now = await readChangedFiles(dir, ref);
    if (!('value' in now))
      return refusal(FUSION_UNJUDGED_CODE, `${SAID_UNJUDGED}: ${factReason(now)}`, unread);
    if (now.value.length === 0) return { verdict: ok, facts: { fusionReadOnly: 'clean' } };
    const why = `${RESTARTED}, no snapshot before the candidates and the copy differs from the unit base: ${named(now.value)}`;
    return refusal(FUSION_UNJUDGED_CODE, `${SAID_UNJUDGED}: ${why}`, unread);
  }

  return {
    async preStep(s) {
      if (!s.copyDir) return pass;
      const candidate = isFusionDefId(s.def.id);
      // Судья — шаг плана после кандидатов: на его старте копия сверяется так же.
      if (!candidate && s.def.kind !== 'plan') return pass;
      const task = deps.registry.live(s.taskId);
      if (!task || (!candidate && !fusionPinned(task.state))) return pass;
      const at = heldOf(task, s.unitId, s.copyDir);
      if (!at) {
        if (candidate) {
          seenOf(task).add(s.stepId);
          await takeSnapshot(task, s, s.copyDir);
        }
        return pass;
      }
      // Повторный заход того же кандидата (потерянный сеанс): правка между заходами — его, её судит
      // заявление.
      if (candidate && (seenOf(task).has(s.stepId) || at.stepId === s.stepId)) return pass;
      if (candidate) seenOf(task).add(s.stepId);
      if (at.kind !== 'snap') return pass;
      if (!phaseOpen(task, s.unitId, at.stepId, { stepId: s.stepId, defId: s.def.id })) return pass;
      const got = await checkAndRevert(task, s.unitId, at);
      if (got.kind === 'edited') noteReverted(task, s.unitId, s.stepId, 'next-step', got);
      if (got.kind !== 'failed') return pass;
      // Чужая правка осталась в копии: шаг, что прочёл бы её как код задачи, не идёт.
      const why = `a previous candidate edited ${named(got.edited)}; revert failed: ${got.error}`;
      return {
        verdict: { ok: false, stop: 'step', code: FUSION_UNJUDGED_CODE, reason: why },
        sections: [],
      };
    },
    async postStep(s) {
      if (!isFusionDefId(s.def.id) || !s.copyDir) return { verdict: ok, facts: {} };
      const task = deps.registry.live(s.taskId);
      if (!task) return { verdict: ok, facts: {} };
      const at = heldOf(task, s.unitId, s.copyDir);
      if (!at || at.kind === 'unknown') return judgeFromBase(task, s, s.copyDir);
      const unread = { fusionReadOnly: 'unread' };
      if (at.kind !== 'snap')
        return refusal(FUSION_UNJUDGED_CODE, `${SAID_UNJUDGED}: ${at.reason}`, unread);
      const got = await checkAndRevert(task, s.unitId, at);
      if (got.kind === 'clean') return { verdict: ok, facts: { fusionReadOnly: 'clean' } };
      if (got.kind === 'unknown')
        return refusal(FUSION_UNJUDGED_CODE, `${SAID_UNJUDGED}: ${got.reason}`, unread);
      const said = `a candidate plan is read-only, the session edited ${named(got.edited)}`;
      if (got.kind === 'failed')
        return refusal(FUSION_EDIT_CODE, `${said}; revert failed: ${got.error}`, {
          fusionReadOnly: 'edited',
          edited: got.edited.length,
        });
      noteReverted(task, s.unitId, s.stepId, 'claim', got);
      const left = got.left.length > 0 ? `; left untouched: ${named(got.left)}` : '';
      const links = got.removed.length > 0 ? `; link removed itself: ${named(got.removed)}` : '';
      return refusal(FUSION_EDIT_CODE, `${said}; reverted ${named(got.reverted)}${left}${links}`, {
        fusionReadOnly: 'edited',
        edited: got.edited.length,
        reverted: got.reverted.length,
      });
    },
    // Задача кончилась после кандидатов раньше судьи: следующего старта, что откатил бы правку, нет.
    async onTaskEnd(taskId) {
      const task = deps.registry.live(taskId);
      if (!task) return;
      try {
        const units = new Set(held.get(task)?.keys() ?? []);
        for (const line of readJournalLines(task.dir, task.taskId).lines)
          if (line.kind === 'fusion.snapshot' && line.unitId) units.add(line.unitId);
        for (const unitId of units) {
          const at = heldOf(task, unitId, null);
          if (!at || at.kind !== 'snap' || !phaseOpen(task, unitId, at.stepId, null)) continue;
          const got = await checkAndRevert(task, unitId, at);
          if (got.kind === 'edited') noteReverted(task, unitId, null, 'task-end', got);
          else if (got.kind !== 'clean')
            deps.note('fusion.task-end-unchecked', {
              taskId,
              unitId,
              why: got.kind === 'failed' ? got.error : got.reason,
            });
        }
      } catch (error) {
        deps.note('fusion.task-end-unchecked', { taskId, why: String(error) });
      }
    },
  };
}
