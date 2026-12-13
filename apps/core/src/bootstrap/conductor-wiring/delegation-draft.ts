import { delegationOf } from '@agentdeck/contracts/core/lead-resolve';
import { OWNERSHIP_FOLD_CASE } from '../../conductor/gates/index.ts';
import { handOffOfDef } from '../../conductor/next/index.ts';
import { matchesGlob } from '../../lib/glob/glob.ts';
import { leadConfigOf } from '../../conductor/classify/index.ts';
import type { ConductorHooks, HookVerdict, StepCtx } from '../../conductor/run/run.types.ts';
import { linesOf } from '../../conductor/split/index.ts';
import { unitBaseOf } from '../../conductor/units/index.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { removeDraftFile, removeLinkEntries } from '../../platform/draft-files.ts';
import { git as runGit } from '../../platform/git/run.ts';
import { currentOs } from '../../platform/os-kind.ts';
import { copyFile } from '../../platform/safe-io/files.ts';
import { removeVerified } from '../../platform/safe-io/remove.ts';
import type { ConductorWiringDeps } from './conductor-wiring.types.ts';
import { attributeHandOff, previousAttemptOf } from './hand-off-authors.ts';
import {
  dirtyOutside,
  escapesCopy,
  handOffBaseOf,
  pieceMatcher,
  writeBackFromBase,
  type HandOffBase,
} from './hand-off-base.ts';

/**
 * Черновик отвергнутого делегата (этап 18, §3.5, D4): по умолчанию выбрасывается — повтор на D
 * начинает с базы единицы, а не с правок слабой модели (сильная модель иначе якорится на чужом
 * коде). Флаг `lead.delegation.keepDraft` оставляет черновик. Решает только попытка с причиной
 * эскалации `delegated-failure`; любой другой шаг копию не трогает. Сбой git — отказ шага с
 * причиной: шаг на непочищенной копии принял бы правки делегата за свои.
 */

const ok: HookVerdict = { ok: true };

/** Куда вернуть копию: база единицы (sha закрепа репозитория) или ветка предшественника. */
function baseRef(deps: ConductorWiringDeps, s: StepCtx): string | { unknown: string } {
  const task = deps.registry.live(s.taskId);
  const unit = task?.state.units[s.unitId];
  if (!task || !unit) return { unknown: 'unit is not in the live task' };
  const units = Object.entries(task.state.units).map(([unitId, u]) => ({ unitId, ...u }));
  const base = unitBaseOf(unit, units, task.state.created?.repos ?? []);
  if ('unknown' in base) return base;
  return base.kind === 'base' ? base.sha : base.branch;
}

function keepDraft(deps: ConductorWiringDeps, s: StepCtx): boolean {
  const task = deps.registry.live(s.taskId);
  const repoKey = task?.state.units[s.unitId]?.repoKey ?? null;
  const read = leadConfigOf(deps.layout);
  return delegationOf({ section: read.section, repoKey }).delegation.keepDraft;
}

/** Суд авторства, которым прошёл выброс черновика (для решения о правках родителя). */
export interface Authored {
  handOffId: string;
  judged: ReturnType<typeof attributeHandOff>;
}

/**
 * Пути передачи и пути единицы шага передачи куска (P228); `null` — шаг не передачи. С основой
 * шага — и суд авторства (FIX3) над попыткой делегата (прежний круг того же шага передачи): файл,
 * который правил только родитель, черновик не откатывает.
 */
function handOffScope(
  deps: ConductorWiringDeps,
  s: StepCtx,
  copyDir: string,
  authored: Authored,
): HandOffScope | null {
  const task = deps.registry.live(s.taskId);
  const state = task?.state;
  const found = state ? handOffOfDef(state, s.def.id) : null;
  if (!task || !state || !found) return null;
  const unit = state.units[s.unitId];
  const unitOwned = [...(unit?.ownedPaths ?? []), ...(unit?.handedOver ?? []).map((h) => h.path)];
  const base = handOffBaseOf(task, found.handOffId);
  const attempt = previousAttemptOf(state, s.unitId, s.def.id, s.round);
  authored.handOffId = found.handOffId;
  const keptOf =
    base && attempt
      ? (dirty: readonly string[]): readonly string[] => {
          authored.judged = attributeHandOff(
            linesOf(task),
            state,
            found.fold.parentStepId,
            attempt,
            dirty,
            copyDir,
            currentOs(),
          );
          return authored.judged?.attribution.kept ?? [];
        }
      : undefined;
  return {
    paths: found.fold.paths,
    unitOwned,
    ...(base ? { base } : {}),
    ...(keptOf ? { keptOf } : {}),
  };
}

interface HandOffScope {
  paths: readonly string[];
  unitOwned: readonly string[];
  /** Основа шага передачи (`hand-off-base.ts`); нет — перезапуск ядра или слишком большая правка. */
  base?: HandOffBase;
  /** Суд авторства над изменёнными вне путей передачи файлами: что оставить родителю (FIX3). */
  keptOf?: (dirty: readonly string[]) => readonly string[];
}

/**
 * Пути, что откат не пошёл разворачивать по ссылке делегата (F-01, F-09): вход-ссылку откат снимает
 * сам, не заходя в цель, остальное остаётся как есть; решение `ownership` с исходом `link-refused` называет оба.
 * Без передачи (`handOffId` нет) запись та же, без её идентификатора.
 */
function noteOutside(
  task: LiveTask,
  s: StepCtx,
  handOffId: string | undefined,
  refused: readonly string[],
  removedLinks: readonly string[],
): void {
  if (refused.length === 0 && removedLinks.length === 0) return;
  const files = [...new Set([...removedLinks, ...refused])];
  task.append({
    kind: 'decision',
    actor: 'core',
    unitId: s.unitId,
    stepId: s.stepId,
    data: {
      decisionId: newId(),
      class: 'ownership',
      inputs: [],
      facts: [{ readClass: 'git.diff-unit', kind: 'value' }],
      numbers: { refused: files.length, linksRemoved: removedLinks.length },
      reasons: files.map((p) =>
        removedLinks.includes(p)
          ? `${p}: a link the delegate left was removed itself, not followed; nothing outside the copy was written or deleted`
          : `${p}: left untouched, its path leads outside the copy through a link`,
      ),
      // Свой исход, не `outside`: это не нарушение владения, а отказ идти по ссылке (F-162).
      output: {
        verdict: 'link-refused',
        ...(handOffId ? { handOffId } : {}),
        files,
        linksRemoved: [...removedLinks],
      },
    },
  });
}

/**
 * Правки родителя, которые откат черновика вернул (файл правили обе стороны или автор не доказан):
 * решение `ownership` с `parentEditsReverted` — родитель читает его в `core_state` передачи.
 */
export function noteParentEditsReverted(
  deps: ConductorWiringDeps,
  s: StepCtx,
  authored: Authored,
  reverted: readonly string[],
  refused: readonly string[] = [],
  removedLinks: readonly string[] = [],
): void {
  const task = deps.registry.live(s.taskId);
  if (task) noteOutside(task, s, authored.handOffId, refused, removedLinks);
  const counted = authored.judged?.attribution.counted ?? [];
  const lost = counted
    .filter((c) => (c.why === 'mixed' || c.why === 'blind') && reverted.includes(c.path))
    .map((c) => c.path);
  if (!task || lost.length === 0) return;
  task.append({
    kind: 'decision',
    actor: 'core',
    unitId: s.unitId,
    stepId: s.stepId,
    data: {
      decisionId: newId(),
      class: 'ownership',
      inputs: [],
      facts: [{ readClass: 'git.diff-unit', kind: 'value' }],
      numbers: { parentEditsReverted: lost.length },
      reasons: lost.map(
        (p) => `${p}: the parent session's edit was rolled back with the delegate draft`,
      ),
      output: {
        verdict: 'parent-reverted',
        handOffId: authored.handOffId,
        parentEditsReverted: lost,
      },
    },
  });
}

// Пути git читает буквально: `src/[id].tsx` — имя файла, а не шаблон (F-15).
const GIT_MS = { timeoutMs: 60_000, extraEnv: { GIT_LITERAL_PATHSPECS: '1' } };
const nulList = (out: string): string[] => out.split('\0').filter((p) => p !== '');

/**
 * Пачка путей на вызов git режется по сумме длин: командная строка Windows — около 32 тыс. символов
 * (F-136), и 200 путей по 170 символов её уже превышают (F-43). С запасом на имя команды и кавычки.
 */
export const GIT_ARGS_CHARS = 24_000;
export function chunksByLength(list: readonly string[], limit = GIT_ARGS_CHARS): string[][] {
  const out: string[][] = [];
  let part: string[] = [];
  let chars = 0;
  for (const item of list) {
    if (part.length > 0 && chars + item.length + 1 > limit) {
      out.push(part);
      part = [];
      chars = 0;
    }
    part.push(item);
    chars += item.length + 1;
  }
  if (part.length > 0) out.push(part);
  return out;
}

/**
 * Черновик делегата шага передачи (P228): копию делит идущий шаг-родитель, и `reset --hard`
 * выбросил бы его правки. Возвращаются к базе только файлы, изменённые против неё, в путях
 * передачи или вне путей единицы; прочие правки единицы — родителя, они остаются. Файл вне путей
 * единицы, который знает основа шага (`hand-off-base.ts`), решается основой, а не откатом к базе:
 * его правку родитель вправе сделать (суд владения даёт за неё сигнал, не отказ), и он возвращается
 * к содержимому основы или остаётся. Без основы (перезапуск ядра) файл вне единицы отличить не от
 * чего — он возвращается к базе. Файл, который суд авторства оставил родителю (`keptOf`), не
 * трогается. Ссылку или соединение, что делегат оставил на месте файла или каталога, откат снимает
 * саму, не заходя в цель (`removeLinkEntries`), называет в `refused` и `removedLinks` и возвращает
 * вход к базе: git ходит сквозь соединение и записал бы или стёр файлы вне копии (F-01, F-06, F-10).
 * Путь, который по-прежнему выходит из копии, не трогается и называется в `refused`. Ответ —
 * возвращённые файлы.
 */
export async function discardHandOffDraft(
  dir: string,
  ref: string,
  scope: HandOffScope,
  refused: string[] = [],
  removedLinks: string[] = [],
): Promise<string[]> {
  let { touched, fresh } = await touchedParts(dir, ref);
  const links = removeLinkEntries(dir, touched);
  if (links.length > 0) {
    removedLinks.push(...links);
    refused.push(...links);
    await restoreFromRef(dir, ref, links);
    ({ touched, fresh } = await touchedParts(dir, ref));
  }
  const inPiece = pieceMatcher(dir, scope.paths, [...touched, ...(scope.base?.keys() ?? [])]);
  // Переименование куска делегатом: старый путь вернёт база, новый — удаляется (F-30). Переименование
  // не через `git mv` видно, только если новый файл учтён в индексе (F-44).
  const status = await renameStatusOf(dir, ref, fresh);
  const renamedTo = new Set<string>();
  for (let i = 0; i < status.length;) {
    const kind = status[i] ?? '';
    const width = kind.startsWith('R') || kind.startsWith('C') ? 3 : 2;
    const to = status[i + 2] ?? '';
    // Файл, который знает основа, — правка родителя: git свёл его с удалённым файлом куска по
    // сходству, но удалять его нельзя (F-20).
    if (width === 3 && inPiece(status[i + 1] ?? '') && !scope.base?.has(to)) renamedTo.add(to);
    i += width;
  }
  const inScope = (p: string): boolean =>
    inPiece(p) ||
    renamedTo.has(p) ||
    (scope.unitOwned.length > 0 &&
      !scope.base?.has(p) &&
      !scope.unitOwned.some((g) => matchesGlob(p, g, OWNERSHIP_FOLD_CASE, 'rooted')));
  const outside = scope.base ? dirtyOutside(scope.base, dir, touched, scope.paths) : [];
  const kept = new Set(scope.keptOf && outside.length > 0 ? scope.keptOf(outside) : []);
  const safe = (list: readonly string[]): string[] =>
    list.filter((p) => {
      if (!escapesCopy(dir, p)) return true;
      refused.push(p);
      return false;
    });
  const dirty = outside.filter((p) => !kept.has(p));
  const parentsSafe = safe(dirty.filter((p) => scope.base?.has(p)));
  // Сбой одного пути не обрывает откат: путь назван в `refused`, остальные идут дальше (F-06, F-83).
  // Запись из основы идёт после git: упавший git отказывает шаг, а повтор находит родительские
  // файлы всё ещё грязными и возвращает их снова (F-207).
  const writeParents = (): string[] => {
    const written: string[] = [];
    for (const p of parentsSafe) {
      try {
        writeBackFromBase(scope.base!, dir, p);
        written.push(p);
      } catch {
        refused.push(p);
      }
    }
    return written;
  };
  const discard = safe(
    [...new Set([...touched.filter(inScope), ...dirty.filter((p) => !scope.base?.has(p))])].filter(
      (p) => !kept.has(p),
    ),
  );
  const done = (list: readonly string[]): string[] => [...new Set([...links, ...list])];
  if (discard.length === 0) return done(writeParents());
  const inBase = new Set<string>();
  for (const part of chunksByLength(discard)) {
    const listed = await runGit(
      dir,
      ['ls-tree', '-r', '-z', '--name-only', ref, '--', ...part],
      GIT_MS,
    );
    for (const p of nulList(listed.stdout)) inBase.add(p);
  }
  const restore = discard.filter((p) => inBase.has(p));
  for (const part of chunksByLength(restore))
    await runGit(dir, ['checkout', ref, '--', ...part], GIT_MS);
  const added = discard.filter((x) => !inBase.has(x));
  for (const part of chunksByLength(added))
    await runGit(dir, ['rm', '-q', '-f', '--cached', '--ignore-unmatch', '--', ...part], GIT_MS);
  // Отказ удалить один файл (занят другим процессом) не оставляет остальные: все пути пройдены, потом
  // отказ с именами (F-153).
  const failed: string[] = [];
  for (const p of added) {
    try {
      removeDraftFile(dir, p);
    } catch (error) {
      failed.push((error as Error).message);
    }
  }
  if (failed.length > 0) throw new Error(failed.join('; '));
  return done([...writeParents(), ...discard]);
}

/** Файлы копии, изменённые против `ref`, и новые вне игнорируемых (`fresh` — только новые). */
async function touchedParts(
  dir: string,
  ref: string,
): Promise<{ touched: string[]; fresh: string[] }> {
  const changed = nulList(
    (await runGit(dir, ['diff', '--name-only', '--no-renames', '-z', ref], GIT_MS)).stdout,
  );
  const fresh = nulList(
    (await runGit(dir, ['ls-files', '-z', '--others', '--exclude-standard'], GIT_MS)).stdout,
  );
  return { touched: [...new Set([...changed, ...fresh])], fresh };
}

const touchedOf = async (dir: string, ref: string): Promise<string[]> =>
  (await touchedParts(dir, ref)).touched;

/**
 * `diff --name-status -M` против `ref` с переименованиями и среди новых файлов: `git diff` сводит
 * в пару только отслеживаемые пути, поэтому новые файлы вносятся как «намерение добавить» во
 * ВРЕМЕННЫЙ индекс (копия настоящего, `GIT_INDEX_FILE`); настоящий индекс копии не меняется (F-42, F-44).
 */
async function renameStatusOf(
  dir: string,
  ref: string,
  fresh: readonly string[],
): Promise<string[]> {
  const plain = ['diff', '--name-status', '-M', '-z', ref];
  if (fresh.length === 0) return nulList((await runGit(dir, plain, GIT_MS)).stdout);
  const index = (
    await runGit(dir, ['rev-parse', '--path-format=absolute', '--git-path', 'index'], GIT_MS)
  ).stdout.trim();
  const temp = `${index}.agentdeck-${newId()}`;
  copyFile(index, temp);
  try {
    const call = { ...GIT_MS, extraEnv: { ...GIT_MS.extraEnv, GIT_INDEX_FILE: temp } };
    for (const part of chunksByLength(fresh)) await runGit(dir, ['add', '-N', '--', ...part], call);
    return nulList((await runGit(dir, plain, call)).stdout);
  } finally {
    removeVerified(temp);
  }
}

/** Вернуть из `ref` то, что лежало под снятой ссылкой (её содержимое было чужим деревом). */
async function restoreFromRef(dir: string, ref: string, entries: readonly string[]): Promise<void> {
  const inRef: string[] = [];
  for (const part of chunksByLength(entries)) {
    const listed = nulList(
      (await runGit(dir, ['ls-tree', '-r', '-z', '--name-only', ref, '--', ...part], GIT_MS))
        .stdout,
    );
    for (const entry of part)
      if (listed.some((p) => p === entry || p.startsWith(`${entry}/`))) inRef.push(entry);
  }
  for (const part of chunksByLength(inRef))
    await runGit(dir, ['checkout', ref, '--', ...part], GIT_MS);
}

export function delegationDraftHooks(deps: ConductorWiringDeps): ConductorHooks {
  return {
    async preStep(s) {
      const tier = s.routing?.tier;
      const returned = tier?.ok === true && tier.escalation?.cause.why === 'delegated-failure';
      if (!returned || !s.copyDir || keepDraft(deps, s)) return { verdict: ok, sections: [] };
      const ref = baseRef(deps, s);
      const refuse = (reason: string) => ({
        verdict: { ok: false, stop: 'step', code: 'delegate-draft', reason } as HookVerdict,
        sections: [],
      });
      if (typeof ref !== 'string') return refuse(`delegate draft not discarded: ${ref.unknown}`);
      const authored: Authored = { handOffId: '', judged: null };
      const handOff = handOffScope(deps, s, s.copyDir, authored);
      try {
        if (handOff) {
          const refused: string[] = [];
          const removed: string[] = [];
          let reverted: string[];
          try {
            reverted = await discardHandOffDraft(s.copyDir, ref, handOff, refused, removed);
          } catch (error) {
            // Ссылка уже снята, а повтор её не найдёт: решение об отказанных путях пишется и при сбое (F-205).
            noteParentEditsReverted(deps, s, authored, [], refused, removed);
            throw error;
          }
          noteParentEditsReverted(deps, s, authored, reverted, refused, removed);
          // Путь, что остался под чужой ссылкой, в копии не откачен: шаг на нём принял бы правки
          // делегата за свои (F-112).
          const left = refused.filter((p) => !removed.includes(p));
          if (left.length > 0)
            return refuse(
              `delegate draft not discarded: ${left.join(', ')} not rolled back (leads outside the copy through a link or cannot be written)`,
            );
        } else {
          // `reset --hard` и `clean` идут сквозь соединение каталогов: снять ссылки, потом git (F-09).
          const removed = removeLinkEntries(s.copyDir, await touchedOf(s.copyDir, ref));
          const task = deps.registry.live(s.taskId);
          if (task) noteOutside(task, s, undefined, [], removed);
          await runGit(s.copyDir, ['reset', '--hard', '--quiet', ref], { timeoutMs: 60_000 });
          await runGit(s.copyDir, ['clean', '-fdq'], { timeoutMs: 60_000 });
        }
      } catch (error) {
        return refuse(`delegate draft not discarded: ${String(error)}`);
      }
      return { verdict: ok, sections: [] };
    },
  };
}
