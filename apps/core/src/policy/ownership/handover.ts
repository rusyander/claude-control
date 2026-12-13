import { matchesAny, toSlashes } from '../../lib/glob/glob.ts';
import { cleanGlobs } from './clean-glob.ts';
import type {
  ConsequenceMate,
  ConsequenceView,
  FileOwner,
  OwnershipConsequence,
} from './ownership.types.ts';

/**
 * Чьё красное (go-m-01, этап 13): итоговая проверка единицы красна только в файле, который план
 * отдал соседу по делению — единица изменила сигнатуру, вызов остался у соседа. Бриф велел чужое не
 * трогать, правка гоняла круги до предела. У красного следствия один владелец — единица, чей MR оно
 * оставило бы красным, то есть причина: файл ей передаётся вдоль порядка `after`, откладывается
 * интеграции или идёт к человеку сразу. Суд читает только пути — какого они языка, ему всё равно.
 *
 * | файл соседа                                 | вердикт       |
 * | свой или ничей                              | `self`        |
 * | ранее идущий сосед                          | `share`       |
 * | ранее идущий, сейчас правит (круг ответа)   | `conflict`    |
 * | позже идущий, ещё не начат                  | `share`       |
 * | позже идущий, уже начат                     | `conflict`    |
 * | параллельный, интеграция ждёт обоих         | `integration` |
 * | параллельный, общей интеграции нет          | `conflict`    |
 *
 * Несколько соседей на файл: любой `conflict` — `conflict`; все `share` — `share`; все
 * `integration` — `integration`; смесь `share` и `integration` — `conflict`.
 */

type Verdict = Exclude<FileOwner, 'self'>;

/** Свои пути единицы сейчас: плановые и переданные ей (`unit.owned`). */
export function ownedNow(unit: {
  ownedPaths: readonly string[];
  handedOver?: readonly { path: string }[];
}): string[] {
  return [...unit.ownedPaths, ...(unit.handedOver ?? []).map((h) => h.path)];
}

function verdictOfMate(m: ConsequenceMate): Verdict {
  if (m.relation === 'earlier') return m.editing ? 'conflict' : 'share';
  if (m.relation === 'later') return m.started ? 'conflict' : 'share';
  return m.integration ? 'integration' : 'conflict';
}

function combine(verdicts: readonly Verdict[]): Verdict {
  if (verdicts.includes('conflict')) return 'conflict';
  if (verdicts.every((v) => v === 'share')) return 'share';
  if (verdicts.every((v) => v === 'integration')) return 'integration';
  return 'conflict';
}

const WHY: Record<Verdict, string> = {
  share: 'handed to this unit along the split order',
  integration: 'parallel part: the integration judges it',
  conflict: 'owned by a parallel or already started unit: not this unit to take',
};

export function consequenceOf(
  files: readonly string[],
  view: ConsequenceView,
): OwnershipConsequence {
  const has = (paths: readonly string[], file: string): boolean =>
    matchesAny(file, cleanGlobs(paths), view.foldCase, 'rooted');
  const out: OwnershipConsequence['files'] = [];
  const reasons: string[] = [];
  const sharePaths: string[] = [];
  const from = new Set<string>();
  for (const raw of files) {
    const path = toSlashes(raw.trim());
    if (path === '') continue;
    const owners = has(view.own, path) ? [] : view.mates.filter((m) => has(m.paths, path));
    if (owners.length === 0) {
      out.push({ path, owner: 'self', mates: [] });
      continue;
    }
    const owner = combine(owners.map(verdictOfMate));
    out.push({ path, owner, mates: owners.map((m) => m.unitId) });
    reasons.push(`${path}: ${owners.map((m) => m.name).join(', ')} — ${WHY[owner]}`);
    if (owner !== 'share') continue;
    sharePaths.push(path);
    for (const m of owners) from.add(m.unitId);
  }
  return { files: out, share: { paths: sharePaths, from: [...from] }, reasons };
}
