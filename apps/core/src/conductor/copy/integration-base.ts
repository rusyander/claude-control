import { publicationOf } from '../../journal/reduce/publish.ts';
import type { LiveTask } from '../../journal/resume.ts';
import type { GitOptions } from '../../platform/git/git.types.ts';
import { commitOf } from '../../platform/copy-git.ts';
import { mergeHeads } from '../../platform/git/merge-heads.ts';
import { git as runGit } from '../../platform/git/run.ts';
import { isIntegrationUnit } from '../gates/integrated.ts';
import { pinnedBaseOf, SUCCESSOR_RELAID_SIGNAL, unitCopyOf } from './journal-view.ts';
import { predecessorsBaseOf } from './predecessors-base.ts';

/**
 * Основа копии единицы интеграции (этап 11, W3-18b): слияние голов всех её незакрытых единиц того
 * же репозитория (`merge-tree --write-tree` + `commit-tree`, только объекты — ни ветки, ни пуша).
 * Конфликт — копии нет: сигнал `integration-conflict` называет файлы и пару голов, шаг ворот
 * интеграции красный и на каждом круге сливает головы заново (`gates/integration-hooks.ts`), единицы
 * ждут. Не единица интеграции — `undefined` (основа как была).
 */

export const INTEGRATION_CONFLICT_SIGNAL = 'integration-conflict';

export async function integrationBaseOf(
  task: LiveTask,
  unitId: string,
  repoPath: string,
  git: GitOptions = {},
): Promise<string | { unknown: string } | undefined> {
  const unit = task.state.units[unitId];
  if (!unit || !isIntegrationUnit(unit)) return undefined;
  // Закрытая единица не публикуется — её голова не часть общего изменения: слить её значило бы
  // проверять не то, что уйдёт в MR, а её конфликт держал бы публикацию живых единиц.
  const partIds = unit.after.filter((id) => {
    const u = task.state.units[id];
    return u !== undefined && u.repoKey === unit.repoKey && u.state !== 'closed';
  });
  if (partIds.length === 0)
    return { unknown: `integration ${unitId}: no open unit of ${unit.repoKey}` };
  for (const id of partIds) {
    // Неудачная пересборка — названный красный круг, не исключение: слияние не идёт по ветке,
    // о которой журнал и копия говорят разное.
    const failed = await relayStaleSuccessor(task, id, repoPath, git);
    if (failed !== null) return { unknown: `successor relay ${id}: ${failed}` };
  }
  const heads = partIds.map((id) => `refs/heads/${task.state.units[id]!.branch}`);
  const merged = await mergeHeads(repoPath, heads, git);
  if (!('value' in merged))
    return { unknown: `integration merge: ${'unknown' in merged ? merged.unknown : 'absent'}` };
  if (merged.value.kind === 'clean') return merged.value.commit;
  const { files, between } = merged.value;
  const pair = between.map((h) => h.replace(/^refs\/heads\//, '')).join(' + ');
  const detail = `integration-conflict: ${files.join(', ')} (${pair})`;
  task.append({
    kind: 'signal',
    actor: 'core',
    unitId,
    data: {
      signal: INTEGRATION_CONFLICT_SIGNAL,
      severity: 'warn',
      subject: unitId,
      detail: JSON.stringify({
        files,
        between: between.map((h) => h.replace(/^refs\/heads\//, '')),
      }),
    },
  });
  return { unknown: detail };
}

async function isAncestor(
  repo: string,
  a: string,
  b: string,
  git: GitOptions,
): Promise<boolean | null> {
  const out = await runGit(repo, ['merge-base', '--is-ancestor', a, b], {
    ...git,
    timeoutMs: 30_000,
    acceptNonZero: true,
  });
  return out.code === 0 ? true : out.code === 1 ? false : null;
}

/**
 * Преемник на устаревших головах (настоящий прогон этапа 13 ts-l-03, D3): единица «после» других
 * (там — full-gate после api и cli) встала на слияние их голов и своих коммитов не сделала. Голова
 * предшественника потом сдвинулась НЕ потомком (история переписана: сборка, перебазировка), и
 * слияние интеграции сводило старую версию тех же строк из ветки преемника с новой — один и тот же
 * конфликт на каждом круге, пока круги не кончились. Такой преемник пересобирается: его ветка
 * встаёт на свежее слияние голов предшественников (`predecessorsBaseOf`), копия — туда же; дерево
 * сдвинулось, и публикация преемника получит `regate` (05 §Readiness) — его проверка пойдёт заново.
 *
 * Только без своей работы (голова = основа копии или прошлая пересборка ядра), только в
 * `ready-to-publish` без MR (после MR ветку не переписывают никогда, 05 §Push) и с чистой копией.
 * Преемник со своими коммитами не трогается: его конфликт — настоящий, решает правка.
 *
 * `null` — пересборка прошла или не нужна (условия не сошлись — преемник как был). Строка — сбой
 * самого переноса (замок индекса, отказ git): круг ворот красный с этой причиной, не исключение.
 * Сигнал пишется только тогда, когда ветка действительно стоит на новой основе, — журнал не
 * называет базой то, чего в репозитории нет.
 */
async function relayStaleSuccessor(
  task: LiveTask,
  unitId: string,
  repoPath: string,
  git: GitOptions,
): Promise<string | null> {
  const unit = task.state.units[unitId];
  if (!unit || unit.state !== 'ready-to-publish') return null;
  if (publicationOf(task.state, unitId).mr) return null;
  const preds = unit.after.filter((id) => {
    const p = task.state.units[id];
    return p !== undefined && p.repoKey === unit.repoKey && p.state !== 'closed';
  });
  if (preds.length === 0) return null;
  const branchRef = `refs/heads/${unit.branch}`;
  const head = await commitOf(repoPath, branchRef, git);
  if (!('value' in head)) return null;
  // База единицы — последняя пересборка ядра, иначе закреплённая первой выкладкой (`pinnedBaseOf`).
  const pinned = pinnedBaseOf(task, unitId);
  if (pinned !== head.value) {
    await journalLostRelay(task, unitId, preds, pinned, head.value, repoPath, git);
    return null;
  }
  const moved = await movedPredecessor(task, preds, head.value, repoPath, git);
  if (!moved) return null;
  const resolved = await freshBaseOf(task, unitId, repoPath, git);
  if (resolved === null) return null;
  if ('failed' in resolved) return resolved.failed;
  const fresh = resolved.sha;
  if (fresh === head.value) return null;
  const copy = unitCopyOf(task, unitId);
  let failed: string | null = null;
  try {
    if (copy) {
      const dirty = await runGit(copy.dir, ['status', '--porcelain', '--untracked-files=no'], {
        ...git,
        timeoutMs: 30_000,
      });
      if (dirty.stdout.trim() !== '') return null;
      await runGit(copy.dir, ['reset', '--hard', '--quiet', fresh], { ...git, timeoutMs: 60_000 });
    } else {
      await runGit(repoPath, ['update-ref', branchRef, fresh, head.value], {
        ...git,
        timeoutMs: 30_000,
      });
    }
  } catch (error) {
    failed = `move ${unit.branch} to ${fresh.slice(0, 12)}: ${String(error)}`;
  }
  // Сбой мог прийти после сдвига ссылки: где ветка стоит на деле, то и пишется в журнал.
  const now = failed === null ? { value: fresh } : await commitOf(repoPath, branchRef, git);
  const landed = 'value' in now && now.value === fresh;
  if (failed !== null && copy) {
    // `reset --hard` пишет рабочее дерево ДО ссылки: отказ на ссылке оставил бы дерево на новой
    // основе, а HEAD на старой — копия «грязная», и следующий круг её уже не тронет. Дерево
    // возвращается туда, где стоит ветка (до сбоя копия была чистой — проверено выше).
    const back = landed ? fresh : head.value;
    try {
      await runGit(copy.dir, ['reset', '--hard', '--quiet', back], { ...git, timeoutMs: 60_000 });
    } catch (error) {
      failed += `; copy restore to ${back.slice(0, 12)}: ${String(error)}`;
    }
  }
  if (landed) journalRelay(task, unitId, head.value, fresh, moved);
  return failed;
}

function journalRelay(task: LiveTask, unitId: string, from: string, to: string, moved: string) {
  task.append({
    kind: 'signal',
    actor: 'core',
    unitId,
    data: {
      signal: SUCCESSOR_RELAID_SIGNAL,
      severity: 'info',
      subject: unitId,
      detail: JSON.stringify({ from, to, moved }),
    },
  });
}

/**
 * Первый предшественник, чья голова не входит в `against` (сдвинулась не потомком); все входят —
 * `null`; git не ответил — `undefined` (ничего не решается по непрочитанному).
 */
async function movedPredecessor(
  task: LiveTask,
  preds: readonly string[],
  against: string,
  repoPath: string,
  git: GitOptions,
): Promise<string | null | undefined> {
  let moved: string | null = null;
  for (const id of preds) {
    const p = await commitOf(repoPath, `refs/heads/${task.state.units[id]!.branch}`, git);
    if (!('value' in p)) return undefined;
    const inside = await isAncestor(repoPath, p.value, against, git);
    if (inside === null) return undefined;
    if (!inside) moved = moved ?? id;
  }
  return moved;
}

/** Свежее слияние голов предшественников sha-ом; не сливаются или их нет — `null`. */
async function freshBaseOf(
  task: LiveTask,
  unitId: string,
  repoPath: string,
  git: GitOptions,
): Promise<{ sha: string } | { failed: string } | null> {
  const base = await predecessorsBaseOf(task, unitId, repoPath, git);
  if (typeof base !== 'string') return null;
  // Один предшественник — это имя его ветки; журнал закрепляет sha, имя уйдёт вместе с веткой.
  const resolved = await commitOf(repoPath, base, git);
  if (!('value' in resolved))
    return { failed: `fresh base ${base}: ${'unknown' in resolved ? resolved.unknown : 'absent'}` };
  return { sha: resolved.value };
}

/**
 * Пересборка, не дошедшая до журнала (крах между переносом ветки и записью сигнала): ветка уже на
 * свежем слиянии, а база единицы в журнале — старая, и её `база..голова` снова перечисляла бы
 * коммиты предшественников. Слияние голов детерминировано (`merge-heads.ts`: те же головы — тот же
 * sha), поэтому голова, равная свежему слиянию, при старой базе, от которой предшественник ушёл, —
 * это перенос ядра: сигнал дописывается теми же `from`/`to`, база перезакрепляется. Ветку и копию
 * это не трогает; своя работа единицы дала бы другой sha и сюда не попадает.
 */
async function journalLostRelay(
  task: LiveTask,
  unitId: string,
  preds: readonly string[],
  pinned: string | undefined,
  head: string,
  repoPath: string,
  git: GitOptions,
): Promise<void> {
  if (!pinned) return;
  // Сначала дешёвое (`merge-base --is-ancestor`): единица со своей работой бывает здесь на каждом
  // круге ворот, а свежее слияние нескольких голов пишет объект слияния в репозиторий.
  const moved = await movedPredecessor(task, preds, pinned, repoPath, git);
  if (!moved) return;
  const fresh = await freshBaseOf(task, unitId, repoPath, git);
  if (fresh === null || 'failed' in fresh || fresh.sha !== head) return;
  journalRelay(task, unitId, pinned, head, moved);
}

/**
 * Новый круг ворот интеграции (P135 «зелёное до КАЖДОЙ публикации», Q-1 ревью s11-w3): копия
 * интеграции уже лежит, а голова единицы могла сдвинуться (правка после MR, ответ ревьюерам) —
 * головы сливаются заново и копия переходит на новый коммит слияния. Только своя локальная ветка
 * копии ядра, без пуша; те же головы дают тот же sha (`merge-heads.ts`) — повтор после краха
 * приходит туда же. Конфликт — сигнал `integration-conflict` (его пишет `integrationBaseOf`),
 * копия остаётся на прежнем слиянии, причина названа.
 */
export async function remergeIntegration(
  task: LiveTask,
  unitId: string,
  copy: { dir: string; repo: string },
  git: GitOptions = {},
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const merged = await integrationBaseOf(task, unitId, copy.repo, git);
  if (merged === undefined) return { ok: true };
  if (typeof merged !== 'string') return { ok: false, reason: merged.unknown };
  const head = await commitOf(copy.dir, 'HEAD', git);
  if (!('value' in head))
    return {
      ok: false,
      reason: `integration copy HEAD: ${'unknown' in head ? head.unknown : 'absent'}`,
    };
  if (head.value === merged) return { ok: true };
  try {
    await runGit(copy.dir, ['reset', '--hard', '--quiet', merged], { ...git, timeoutMs: 60_000 });
  } catch (error) {
    return {
      ok: false,
      reason: `integration copy move to ${merged.slice(0, 12)}: ${String(error)}`,
    };
  }
  return { ok: true };
}

/**
 * Покрыта ли голова единицы последним слиянием интеграции: голова ветки единицы — предок HEAD
 * копии интеграции. Нет — строка причины (публикация отказывает с `reintegrate`); git не ответил
 * или копии нет — тоже причина: непрочитанное покрытие зелёным не считается.
 */
export async function headOutsideIntegration(
  task: LiveTask,
  unitId: string,
  integrationId: string,
  git: GitOptions = {},
): Promise<string | null> {
  const unit = task.state.units[unitId];
  if (!unit) return `unit ${unitId} is not in the task fold`;
  const copy = unitCopyOf(task, integrationId);
  if (!copy) return `integration ${integrationId} has no copy to compare the head with`;
  const head = await commitOf(copy.repo, `refs/heads/${unit.branch}`, git);
  if (!('value' in head))
    return `head of ${unit.branch}: ${'unknown' in head ? head.unknown : 'absent'}`;
  const merged = await commitOf(copy.dir, 'HEAD', git);
  if (!('value' in merged))
    return `integration copy HEAD: ${'unknown' in merged ? merged.unknown : 'absent'}`;
  try {
    const out = await runGit(copy.repo, ['merge-base', '--is-ancestor', head.value, merged.value], {
      ...git,
      timeoutMs: 30_000,
      acceptNonZero: true,
    });
    if (out.code === 0) return null;
    if (out.code === 1)
      return `head ${head.value.slice(0, 12)} of ${unit.branch} is not in the last green integration ${merged.value.slice(0, 12)}`;
    return `merge-base --is-ancestor exited ${String(out.code)}`;
  } catch (error) {
    return `merge-base --is-ancestor: ${String(error)}`;
  }
}
