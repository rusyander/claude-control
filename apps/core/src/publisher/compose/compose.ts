import type { CommitConvention, CommitShape, TextVerdict } from '@agentdeck/contracts/core/publish';
import {
  commitWorktree,
  lineCommits,
  revParse,
  rewriteChain,
  unitCommits,
  type LineCommit,
  type UnitCommit,
} from '../../platform/git/commit-shape.ts';
import type { GitOptions } from '../../platform/git/git.types.ts';
import { matchesConvention } from '../text/index.ts';

/**
 * Форма коммитов единицы (05 §Commit shape): коммиты автора остаются, когда КАЖДОЕ сообщение
 * проходит сито текста и соглашение репозитория; сообщение, с которого сито сняло подпись,
 * переписывается тем же деревом. Иначе — один коммит на единицу с сообщением из журнала.
 *
 * Переписывается только хвост от первого изменённого коммита (настоящий прогон этапа 13 ts-l-03):
 * коммиты до него остаются теми же объектами. Иначе правка после зелёной интеграции с подписью
 * `Co-Authored-By` пересобирала всю цепочку новыми sha, уже слитая преемником и интеграцией голова
 * переставала быть предком ветки, и слияние интеграции давало конфликт тех же строк на каждом круге.
 */

export interface ComposeInput {
  commits: readonly UnitCommit[];
  /** Сообщение из журнала (заголовок задачи, требования) — для схлопывания. */
  unitMessage: string;
  sieve(text: string): TextVerdict;
  convention: CommitConvention | null;
}

type Row = { tree: string; message: string; author: UnitCommit['author'] };

export type ComposePlan =
  | { shape: 'kept' }
  /** `keep` первых коммитов остаются как есть; `rows` — пересборка хвоста поверх них. */
  | { shape: 're-messaged'; keep: number; rows: Row[] }
  | { shape: 'squashed'; message: string };

export function decideShape(input: ComposeInput): ComposePlan {
  if (input.commits.length === 0) return { shape: 'kept' };
  const rows: Row[] = [];
  // Первый коммит, чьё сообщение сито изменило; до него цепочка остаётся теми же объектами.
  let keep = -1;
  for (const c of input.commits) {
    const verdict = input.sieve(c.message);
    if (verdict.kind === 'refused') return { shape: 'squashed', message: input.unitMessage };
    if (input.convention && !matchesConvention(verdict.text, input.convention)) {
      return { shape: 'squashed', message: input.unitMessage };
    }
    if (verdict.kind === 'stripped' && keep < 0) keep = rows.length;
    rows.push({ tree: c.tree, message: verdict.text, author: c.author });
  }
  return keep < 0 ? { shape: 'kept' } : { shape: 're-messaged', keep, rows: rows.slice(keep) };
}

export interface ComposeResult {
  shape: CommitShape;
  commits: string[];
  head: string;
}

/**
 * Собрать ветку единицы к публикации: несохранённое — коммитом из журнала, затем форма. Дерево
 * последнего коммита после сборки = дерево, которое проверяла финальная проверка.
 *
 * `settled` — голова прошлой сборки этой единицы (`publish.composed`): её уже могли слить преемник
 * и интеграция или отправить в MR, поэтому она и всё под ней не переписываются никогда; форма
 * решается только по коммитам после неё. Не предок HEAD (ветку перебазировали) — не в счёт.
 *
 * Слияние базы в ветке (05 §Base sync) в хвосте пересборки создаётся заново с теми же прочими
 * родителями, деревом и автором: иначе решение конфликта с базой теряло бы родство с ней,
 * синхронизация с базой видела бы тот же конфликт и шаг правки шёл бы лишним кругом. Сообщение
 * слияния судит то же сито (`mergeMessages`), и слияние с изменённым сообщением само начинает
 * хвост пересборки. Схлопывание сводит в один коммит каждый отрезок между слияниями.
 */
export async function composeUnit(
  repo: string,
  branch: string,
  base: string,
  input: Omit<ComposeInput, 'commits'> & { settled?: string | null },
  options: GitOptions = {},
): Promise<ComposeResult> {
  await commitWorktree(repo, input.unitMessage, options);
  // Своя линия ветки: слияние базы не делает коммиты базы коммитами единицы.
  const line = await lineCommits(repo, base, 'HEAD', options);
  const all = line.filter((c) => !isMerge(c));
  const head = await revParse(repo, 'HEAD', options);
  const own = line.slice(input.settled ? line.findIndex((c) => c.sha === input.settled) + 1 : 0);
  const commits = own.filter((c) => !isMerge(c));
  const plan = decideShape({ ...input, commits });
  const merges = mergeMessages(own, input);
  const firstUnit =
    plan.shape === 'kept' ? -1 : own.indexOf(commits[plan.shape === 'squashed' ? 0 : plan.keep]!);
  const starts = [firstUnit, own.findIndex((c) => merges.has(c))].filter((i) => i >= 0);
  if (starts.length === 0) return { shape: 'kept', commits: all.map((c) => c.sha), head };
  const tail = own.slice(Math.min(...starts));
  // Настоящий первый родитель первого переписываемого коммита: голова прошлой сборки и всё под
  // ней остаются теми же объектами.
  const parent = tail[0]!.parents[0] ?? base;
  const mergeRow = (c: LineCommit): ChainRow => ({
    tree: c.tree,
    message: merges.get(c) ?? c.message,
    author: c.author,
    merged: c.parents.slice(1),
  });
  const rows =
    plan.shape === 'squashed'
      ? squashRows(tail, plan.message, mergeRow)
      : tail.map((c) => (isMerge(c) ? mergeRow(c) : unitRow(c, commits, plan)));
  const next = await rewriteChain(repo, branch, parent, head, rows, options);
  const after = await unitCommits(repo, base, next, options, true);
  // Изменилось только сообщение слияния — это тоже пересборка с новыми сообщениями.
  const shape = plan.shape === 'kept' ? 're-messaged' : plan.shape;
  return { shape, commits: after.map((c) => c.sha), head: next };
}

type ChainRow = { tree: string; message: string; author?: Row['author']; merged?: string[] };

const isMerge = (c: LineCommit): boolean => c.parents.length > 1;

/**
 * Сообщение слияния — исходящий текст, как и сообщение коммита: слияние базы в шаге решения
 * конфликта пишет сама сессия, и подпись авторства в нём ушла бы в публикацию. Снятая подпись —
 * сообщение без неё; отказ — сообщение из журнала, как у схлопывания. В карте только изменённые.
 */
function mergeMessages(
  own: readonly LineCommit[],
  input: Pick<ComposeInput, 'sieve' | 'unitMessage'>,
): Map<LineCommit, string> {
  const out = new Map<LineCommit, string>();
  for (const c of own) {
    if (!isMerge(c)) continue;
    const verdict = input.sieve(c.message);
    if (verdict.kind === 'stripped') out.set(c, verdict.text);
    else if (verdict.kind === 'refused') out.set(c, input.unitMessage);
  }
  return out;
}

/** Коммит единицы в хвосте: строка плана с позиции `keep`, до неё — своё сообщение как было. */
function unitRow(c: LineCommit, commits: readonly LineCommit[], plan: ComposePlan): ChainRow {
  const i = commits.indexOf(c);
  if (plan.shape === 're-messaged' && i >= plan.keep) return plan.rows[i - plan.keep]!;
  return { tree: c.tree, message: c.message, author: c.author };
}

/** Схлопнутый хвост: отрезок коммитов единицы до слияния — один коммит с его последним деревом. */
function squashRows(
  tail: readonly LineCommit[],
  message: string,
  mergeRow: (c: LineCommit) => ChainRow,
): ChainRow[] {
  const out: ChainRow[] = [];
  let run: LineCommit | null = null;
  const flush = () => {
    // Схлопнутый коммит — коммит ядра с сообщением из журнала, без автора отрезка (как и был).
    if (run) out.push({ tree: run.tree, message });
    run = null;
  };
  for (const c of tail) {
    if (isMerge(c)) {
      flush();
      out.push(mergeRow(c));
    } else run = c;
  }
  flush();
  return out;
}
