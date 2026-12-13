import { join } from 'node:path';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { parseModelCall, type ModelToolReply } from '@agentdeck/contracts/core/model-tools';
import type { LiveTask } from '../../journal/resume.ts';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { matchesGlob } from '../../lib/glob/glob.ts';
import { pathKind } from '../../platform/links.ts';
import { unitCopyOf } from '../copy/index.ts';
import { OWNERSHIP_FOLD_CASE } from '../gates/index.ts';
import { handOffOfDef, handOffsOfStep, nextHandOffDefId } from '../next/index.ts';
import type { ModelToolDeps, SessionBinding } from './model-tools.types.ts';

/**
 * `hand_off` (этап 18, P228, развилка A4): сессия отдаёт кусок своей единицы ядру. Ответ сразу —
 * `handOffId`; кусок идёт дочерним шагом той же единицы (`conductor/next/hand-off.ts`), куда —
 * решает суд делегата ядра по куску (`decideDelegation` → `decideTier` → ступени L1–L5), исход
 * читается через `core_state`. Отказы: дочерний шаг передачи не передаёт дальше (глубина 1), путь
 * вне единицы вызывающего, проверка не из реестра репозитория (`hand-off-check`), вторая открытая
 * передача единицы (дочерние шаги единицы идут по одному).
 */

export const HAND_OFF_DEPTH = 'hand-off-depth';
export const HAND_OFF_PATHS = 'hand-off-paths';
/** Путь с символами маски, а файла с таким именем в копии нет. */
export const HAND_OFF_GLOB = 'hand-off-glob';
export const HAND_OFF_BUSY = 'hand-off-busy';
/** `check` вызова неизвестна реестру проверок репозитория единицы. */
export const HAND_OFF_CHECK = 'hand-off-check';
/** Отказ `step_done` шага, чья передача ещё открыта. */
export const HAND_OFF_OPEN = 'hand-off-open';
/**
 * Передач у одного шага и у всей задачи не больше. Каждая передача — новая сессия с бюджетом шага-
 * родителя, поэтому предел нужен настоящий: 10 на шаг (живая работа отдаёт 2–5 кусков) и 100 на
 * задачу (≈ 10 шагов, что держат передачи). Он же держит id `hand-off-<n>` в границе разбора
 * `isHandOffDefId` (до 99999): защита глубины видит каждого ребёнка, пока `n` разбирается.
 */
export const HAND_OFFS_PER_STEP = 10;
export const HAND_OFFS_PER_TASK = 100;
export const HAND_OFF_LIMIT = 'hand-off-limit';
/** Отказ `step_done` и `hand_off` шагу, уже остановленному сигналом (`steps[id].stops`). */
export const STEP_STOPPED = 'step-stopped';

const GLOB_CHARS = /[*?[\]{}]/;

/** Путь содержит символы маски (`[ ] { } * ?`). */
function hasGlob(path: string): boolean {
  return GLOB_CHARS.test(path);
}

/**
 * Путь относительный и внутри копии: ни корня, ни диска, ни `..`, ни NUL. Символы маски отказаны,
 * пока файла с таким именем нет в копии: суды владения и риска читают переданный путь как маску и
 * расширили бы его за пределы владения единицы (F-236), но `app/[id]/page.tsx` — настоящий файл
 * маршрута, его имя передаётся буквально (F-67).
 */
function confined(path: string, isFile: (path: string) => boolean): boolean {
  const p = path.replaceAll('\\', '/');
  if (p.includes('\0')) return false;
  if (p.startsWith('/') || /^[a-z]:/i.test(p)) return false;
  if (p.split('/').includes('..')) return false;
  return !hasGlob(p) || isFile(normalized(path));
}

/**
 * Путь так, как его сверяет суд владения и как он пишется в журнал: слэши прямые, пустые и `.`-
 * сегменты убраны (`src//a.ts`, `./src/a.ts`, `src/./a.ts` — один путь `src/a.ts`; F-150, F-68, F-129).
 * `..` сюда не доходит — `confined` отказывает его раньше.
 */
function normalized(path: string): string {
  const slashed = path.replaceAll('\\', '/');
  const kept = slashed.split('/').filter((s) => s !== '' && s !== '.');
  if (kept.length === 0) return '.';
  return `${kept.join('/')}${slashed.endsWith('/') ? '/' : ''}`;
}

const NO_FILES = (): boolean => false;

/**
 * Пути вне единицы вызывающего; у единицы без своих путей (соло) — вся копия её. `isFile` — есть ли
 * в копии файл с таким именем (путь с символами маски принимается только как имя настоящего файла).
 */
export function pathsOutside(
  state: TaskFoldState,
  unitId: string,
  paths: readonly string[],
  isFile: (path: string) => boolean = NO_FILES,
): string[] {
  const unit = state.units[unitId];
  const owned = [...(unit?.ownedPaths ?? []), ...(unit?.handedOver ?? []).map((h) => h.path)];
  const fold = (s: string): string => (OWNERSHIP_FOLD_CASE ? s.toLowerCase() : s);
  return paths.filter((path) => {
    if (!confined(path, isFile)) return true;
    if (!unit) return true;
    if (owned.length === 0) return false;
    const p = normalized(path);
    // Регистр сверяется как у суда владения (F-235): на Windows и macOS `SRC/a.ts` — тот же файл единицы.
    // Путь единицы с `[id]` в имени — тот же файл буквально, не класс символов (F-67).
    return !owned.some(
      (g) => fold(g) === fold(p) || matchesGlob(p, g, OWNERSHIP_FOLD_CASE, 'rooted'),
    );
  });
}

/** Пути-маски среди переданных: символы маски и нет файла с таким именем в копии (F-67). */
function masksOf(paths: readonly string[], isFile: (path: string) => boolean): string[] {
  return paths.filter((p) => hasGlob(p) && !isFile(normalized(p)));
}

/** Открытая передача шага-родителя; `null` — открытых нет. */
export function openHandOffOf(state: TaskFoldState, stepId: string): string | null {
  return handOffsOfStep(state, stepId).find((h) => h.fold.settled === null)?.handOffId ?? null;
}

/** Откуда `hand_off` знает копию единицы: по умолчанию — по журналу задачи; тест подменяет. */
export interface HandOffCopy {
  copyDirOf?(task: LiveTask, b: SessionBinding): string | undefined;
}

/** «Файл с таким именем есть в копии единицы»; копию не назвать или чтение не удалось — нет. */
function fileOfCopy(
  task: LiveTask,
  b: SessionBinding,
  deps: HandOffCopy,
): (path: string) => boolean {
  let dir: string | undefined;
  try {
    dir = deps.copyDirOf ? deps.copyDirOf(task, b) : unitCopyOf(task, b.unitId)?.dir;
  } catch {
    dir = undefined;
  }
  return (path) => dir !== undefined && pathKind(join(dir, path)) === 'file';
}

function refuse(code: string, message: string): ModelToolReply {
  return { ok: false, code, message };
}

/**
 * Проверка вызова по реестру репозитория единицы: `null` — проверка есть в реестре; строка —
 * отказ (имя неизвестно реестру) либо «не сверена» (порта нет, реестр не прочитан) — тогда
 * передача идёт, как шла, а ответ называет причину. Реестр приходит снимком порта: его чтение
 * обновляется в фоне не чаще раза в 30 с и действует со следующего вызова, поэтому проверка,
 * добавленная только что, ещё может быть «неизвестной» — отказ говорит об этом (F-140).
 */
function checkAgainstRegistry(
  state: TaskFoldState,
  unitId: string,
  check: string,
  deps: Pick<ModelToolDeps, 'checkRegistry'>,
): { refusal: ModelToolReply } | { unchecked: string } | null {
  if (!deps.checkRegistry) return { unchecked: 'check registry is not wired' };
  const repoKey = state.units[unitId]?.repoKey;
  const repo = state.created?.repos.find((r) => r.repoKey === repoKey);
  if (!repo) return { unchecked: `repository ${repoKey} is not a repository of the task` };
  const registry = deps.checkRegistry({ repoKey: repo.repoKey, path: repo.path });
  if (!('value' in registry))
    return { unchecked: 'unknown' in registry ? registry.unknown : 'check registry is absent' };
  const ids = registry.value.checks.map((c) => c.id);
  if (ids.includes(check)) return null;
  return {
    refusal: refuse(
      HAND_OFF_CHECK,
      `check ${check} is not in the check registry of the repository; name one of: ${ids.join(', ') || '(the registry has no checks)'} (the registry is a snapshot up to 30 s old: a check added just now appears on a later call)`,
    ),
  };
}

export function handOff(
  task: LiveTask,
  b: SessionBinding,
  input: unknown,
  deps: Pick<ModelToolDeps, 'checkRegistry'> & HandOffCopy = {},
): ModelToolReply {
  const parsed = parseModelCall('hand_off', input);
  if (!parsed.ok)
    return { ok: false, code: 'invalid', message: 'call failed its schema', issues: parsed.issues };
  const call = parsed.value;
  const state = task.state;
  const step = state.steps[b.stepId];
  if (!step || step.state !== 'running')
    return refuse('step-not-running', `step is ${step?.state ?? 'unknown'}`);
  // Остановленный сигналом шаг ещё `running`, пока дирижёр снимает сессию: передача открыла бы
  // дочерний шаг со свежим бюджетом родителя, а остановка ждала бы его конца (F-100).
  const stops = step.stops ?? [];
  if (stops.length > 0) return refuse(STEP_STOPPED, `step stopped: ${stops.join('; ')}`);
  if (handOffOfDef(state, step.stepDefId))
    return refuse(
      HAND_OFF_DEPTH,
      'this step is itself a hand-off: it cannot hand off again (depth 1); do the piece here',
    );
  const isFile = fileOfCopy(task, b, deps);
  const masks = masksOf(call.paths, isFile);
  if (masks.length > 0)
    return refuse(
      HAND_OFF_GLOB,
      `glob characters are not allowed in a hand-off path: ${masks.join(', ')}; name each file (a file whose own name has [ ] { } * ? is accepted when it exists in the copy)`,
    );
  const outside = pathsOutside(state, b.unitId, call.paths, isFile);
  if (outside.length > 0)
    return refuse(
      HAND_OFF_PATHS,
      `paths outside your unit: ${outside.join(', ')}; hand off only paths your unit owns (${(state.units[b.unitId]?.ownedPaths ?? []).join(', ') || 'the whole copy'})`,
    );
  const checked = checkAgainstRegistry(state, b.unitId, call.check, deps);
  if (checked && 'refusal' in checked) return checked.refusal;
  // Число передач ограничено: «закрылась — передал снова» гоняла бы дочерние сессии без конца (F-121).
  if (handOffsOfStep(state, b.stepId).length >= HAND_OFFS_PER_STEP)
    return refuse(
      HAND_OFF_LIMIT,
      `this step already handed off ${HAND_OFFS_PER_STEP} pieces; do the rest here`,
    );
  if (Object.keys(state.handOffs ?? {}).length >= HAND_OFFS_PER_TASK)
    return refuse(
      HAND_OFF_LIMIT,
      `this task already has ${HAND_OFFS_PER_TASK} hand-offs; do the rest here`,
    );
  const busy = Object.entries(state.handOffs ?? {}).find(
    ([, f]) => f.unitId === b.unitId && f.settled === null,
  );
  if (busy)
    return refuse(
      HAND_OFF_BUSY,
      `hand-off ${busy[0]} of this unit is still open; read it with core_state and hand off the next piece after it settles`,
    );
  const handOffId = newId();
  const defId = nextHandOffDefId(state);
  task.append({
    kind: 'handoff.requested',
    actor: `session:${b.sessionId}`,
    unitId: b.unitId,
    stepId: b.stepId,
    sessionId: b.sessionId,
    data: {
      handOffId,
      parentStepId: b.stepId,
      unitId: b.unitId,
      defId,
      what: call.what,
      // В журнал — путь в том виде, в каком его судил суд владения: потребители куска сверяют строки (F-68, F-69).
      paths: [...new Set(call.paths.map(normalized))],
      check: call.check,
    },
  });
  return {
    ok: true,
    result: {
      handOffId,
      state: 'open',
      // Сверка `check` с реестром: прошла, либо названо, почему её не было (тогда его судит ворота шага).
      checkValidated: checked === null ? true : `not validated: ${checked.unchecked}`,
      next: 'keep working on the rest of your step; read the outcome with core_state; step_done is refused until this hand-off settles',
    },
  };
}

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((p): p is string => typeof p === 'string') : [];

interface DiscardNotes {
  /** Правки родителя, вернувшиеся вместе с черновиком делегата. */
  reverted: string[];
  /** Пути, что откат оставил нетронутыми: они ведут из копии по ссылке делегата (F-133). */
  linkRefused: string[];
}

/**
 * Что откат черновика делегата записал по передаче (`bootstrap/conductor-wiring/delegation-draft.ts`):
 * решения `ownership` с `parentEditsReverted` (FIX3) и с исходом `link-refused` — путь под ссылкой,
 * который откат не тронул (ссылку, снятую самим откатом, родителю называть незачем: путь чист).
 */
function discardNotesOf(lines: readonly JournalLine[]): Map<string, DiscardNotes> {
  const out = new Map<string, DiscardNotes>();
  const add = (id: string, key: keyof DiscardNotes, files: string[]): void => {
    const notes = out.get(id) ?? { reverted: [], linkRefused: [] };
    notes[key] = [...new Set([...notes[key], ...files])];
    out.set(id, notes);
  };
  for (const l of lines) {
    if (l.kind !== 'decision') continue;
    const d = (l as JournalLine<'decision'>).data;
    const o = d?.output as
      | {
          verdict?: unknown;
          handOffId?: unknown;
          parentEditsReverted?: unknown;
          files?: unknown;
          linksRemoved?: unknown;
        }
      | undefined;
    if (d?.class !== 'ownership' || typeof o?.handOffId !== 'string') continue;
    if (Array.isArray(o.parentEditsReverted))
      add(o.handOffId, 'reverted', strings(o.parentEditsReverted));
    if (o.verdict === 'link-refused') {
      const removed = new Set(strings(o.linksRemoved));
      add(
        o.handOffId,
        'linkRefused',
        strings(o.files).filter((p) => !removed.has(p)),
      );
    }
  }
  return out;
}

/**
 * Передачи шага для `core_state`: что, пути, состояние и исход; `parentEditsReverted` — правки
 * сессии-родителя, которые вернулись вместе с черновиком делегата (их надо сделать заново);
 * `linkRefused` — пути, что остались в общей копии под ссылкой наружу (записи в них уйдут из копии).
 * Журнал читается, только когда у шага есть передачи.
 */
export function handOffsView(
  state: TaskFoldState,
  stepId: string,
  lines: () => readonly JournalLine[] = () => [],
) {
  const handOffs = handOffsOfStep(state, stepId);
  const notes = handOffs.length > 0 ? discardNotesOf(lines()) : new Map<string, DiscardNotes>();
  return handOffs.map(({ handOffId, fold }) => ({
    handOffId,
    what: fold.what,
    paths: fold.paths,
    check: fold.check,
    state: fold.settled ? fold.settled.outcome : 'open',
    childStepId: fold.settled?.childStepId ?? null,
    reason: fold.settled?.reason ?? null,
    parentEditsReverted: notes.get(handOffId)?.reverted ?? [],
    linkRefused: notes.get(handOffId)?.linkRefused ?? [],
  }));
}
