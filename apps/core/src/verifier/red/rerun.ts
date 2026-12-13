import type { CheckRecord } from '@agentdeck/contracts/core/records';
import type { RedInput, RedOutcome } from './red.types.ts';

/**
 * Перепрогон неразобранного красного вне изменения при зелёной базе (real6, e192c730). Красный без
 * имён тестов нечем повторить по имени (`afterRecord`), а база на чистом дереве зелёная: так красит и
 * дефект, и окружение (гонка двух прогонов в одной копии, нехватка памяти, падение раннера). Один
 * перепрогон финального дерева различает их, не отдавая весь круг исправления модели:
 *  - перепрогона ещё не было — просим его (`rerun-final`), ровно один;
 *  - перепрогон зелёный — красный не повторился, нестабилен (`flaky`);
 *  - перепрогон красный снова (запись и есть он: до неё красная запись того же ключа) или без вердикта
 *    по окружению — решает он, дальше правило «дефект» как было: второго перепрогона нет, круга нет.
 * Прерванный перепрогон (`aborted`, `stand`) не считается — просим снова: он ничего не доказал.
 * Поля `rerun` нет (вызов вне итога) — правило не действует.
 */
export function unnamedRerun(input: RedInput): RedOutcome | null {
  const { rerun } = input;
  if (!rerun) return null;
  const decided = rerun.after.filter(
    (r) =>
      r.verdict.kind !== 'no-verdict' ||
      (r.verdict.reason !== 'aborted' && r.verdict.reason !== 'stand'),
  );
  if (decided.some(isGreen))
    return {
      kind: 'class',
      red: 'flaky',
      why: `красный без имён тестов не повторился на перепрогоне того же дерева (${decided.find(isGreen)?.id ?? ''}), вне изменения, база зелёная — нестабилен`,
    };
  if (decided.length > 0 || rerun.before.length > 0) return null;
  return {
    kind: 'rerun-final',
    why: `красный ${input.final.id} без имён тестов вне изменения, база зелёная — один перепрогон того же дерева решит, дефект это или сбой окружения`,
  };
}

const isGreen = (r: CheckRecord): boolean =>
  r.verdict.kind === 'pass' || r.verdict.kind === 'pass-flaky';
