import type { LiveTask } from '../../journal/resume.ts';
import type { GitOptions } from '../../platform/git/git.types.ts';
import { independentHeads, mergeHeads } from '../../platform/git/merge-heads.ts';
import { isIntegrationUnit } from '../gates/integrated.ts';

/**
 * Основа копии обычной единицы после предшественников того же репозитория (настоящий прогон
 * be-m-01f): кусок «после всех трёх» рос от ветки одного последнего и не видел правок двух
 * параллельных ему. Головы незакрытых предшественников сливаются, как у единицы интеграции
 * (`merge-heads.ts`: только объекты, те же головы — тот же sha); голова, уже вошедшая в другую,
 * не сливается — цепочка растёт от головы, несущей остальные, без коммита слияния. Закрытый
 * предшественник не публикуется — его правки не часть изменения. Ни одного незакрытого — решает
 * `unitBaseOf` (`undefined`); несливаемые головы — копии нет, причина называет файлы и ветки.
 */
export async function predecessorsBaseOf(
  task: LiveTask,
  unitId: string,
  repoPath: string,
  git: GitOptions = {},
): Promise<string | { unknown: string } | undefined> {
  const unit = task.state.units[unitId];
  if (!unit || isIntegrationUnit(unit)) return undefined;
  const heads = unit.after
    .map((id) => task.state.units[id])
    .filter((u) => u !== undefined && u.repoKey === unit.repoKey && u.state !== 'closed')
    .map((u) => `refs/heads/${u!.branch}`);
  if (heads.length === 0) return undefined;
  const independent =
    heads.length === 1 ? { value: heads } : await independentHeads(repoPath, heads, git);
  if (!('value' in independent))
    return {
      unknown: `predecessor heads: ${'unknown' in independent ? independent.unknown : 'absent'}`,
    };
  const [only, ...more] = independent.value;
  if (only !== undefined && more.length === 0) return only;
  const merged = await mergeHeads(repoPath, independent.value, git);
  if (!('value' in merged))
    return { unknown: `predecessor merge: ${'unknown' in merged ? merged.unknown : 'absent'}` };
  if (merged.value.kind === 'clean') return merged.value.commit;
  const pair = merged.value.between.map((h) => h.replace(/^refs\/heads\//, '')).join(' + ');
  return { unknown: `predecessor heads do not merge: ${merged.value.files.join(', ')} (${pair})` };
}
