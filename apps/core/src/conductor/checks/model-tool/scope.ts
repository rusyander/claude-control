import { existsInside } from '../../../platform/path-exists.ts';
import type { ModelCheckContext, ModelCheckReply, ModelCheckUnit } from './types.ts';

/**
 * `scope` модели: имена единиц реестра — какие единицы гнать; остальное — узкая выборка тестов
 * (имена, не пути). Путь раннер получил бы как `-t <путь>`: выбор 0 тестов, красный без падений
 * (rr-l-01) — поэтому отказ до запуска, а не расширение до всей единицы вслепую (14 минут).
 */

export type ScopeKind = 'unit' | 'path' | 'unknown-unit' | 'test';

/** Форма имени пакета (`@scope/pkg`), которого в реестре нет: имя теста так не пишут. */
const SCOPED_NAME = /^@[\w.-]+\/[\w.-]+$/;
/** Расширение у последнего сегмента: `a.test.ts`, `x.mjs`. */
const FILE_EXTENSION = /\.[A-Za-z0-9]{1,8}$/;
/** Явный признак пути: `./x`, `../x`, `/x`, `\x`, `C:\x`. */
const PATH_MARK = /^(?:\.{1,2}[\\/]|[\\/]|[A-Za-z]:)/;

const normal = (path: string): string => path.replaceAll('\\', '/').replace(/^\.\//, '');

/**
 * Единица реестра, в чьём каталоге лежит путь (самый глубокий каталог); у единицы без записанных
 * `paths` каталогом считается её имя (реестр без пакетных имён). Корень (`.`, пусто) не в счёт:
 * он содержит всё и ничего не подсказал бы.
 */
export function unitOfPath(path: string, ctx: ModelCheckContext): string | undefined {
  const norm = normal(path);
  let best: { name: string; depth: number } | undefined;
  for (const name of ctx.registryUnits) {
    const dirs = ctx.registryUnitPaths?.[name] ?? [name];
    for (const raw of dirs) {
      const dir = normal(raw).replace(/\/$/, '');
      if (dir === '' || dir === '.') continue;
      if ((norm === dir || norm.startsWith(`${dir}/`)) && (!best || dir.length > best.depth))
        best = { name, depth: dir.length };
    }
  }
  return best?.name;
}

/**
 * Что это за запись `scope`. Путь — без пробелов, с косой чертой и одним из признаков: явная форма
 * пути, расширение файла, каталог внутри единицы реестра или то, что есть в копии на диске. Просто
 * косая черта (`encode/decode`) — имя теста, не путь: его выборка законна.
 */
export function kindOfScope(s: string, ctx: ModelCheckContext): ScopeKind {
  if (ctx.registryUnits.includes(s)) return 'unit';
  if (/\s/.test(s)) return 'test';
  if (SCOPED_NAME.test(s)) return 'unknown-unit';
  if (!/[\\/]/.test(s)) return 'test';
  const last = normal(s).split('/').pop() ?? '';
  if (
    PATH_MARK.test(s) ||
    FILE_EXTENSION.test(last) ||
    unitOfPath(s, ctx) !== undefined ||
    existsInside(ctx.copyDir, s)
  )
    return 'path';
  return 'test';
}

/** Отказ до запуска: ни одного запроса к входу; одна негодная запись отклоняет весь вызов. */
export function scopeRefusal(
  entry: string,
  kind: 'path' | 'unknown-unit',
  ctx: ModelCheckContext,
): ModelCheckReply {
  const list = ctx.registryUnits.join(', ') || 'none';
  let reason: string;
  if (kind === 'unknown-unit') {
    reason = `scope "${entry}" is not a registry unit; units: ${list}; pass one of them, or test names (never file paths)`;
  } else {
    const own = unitOfPath(entry, ctx);
    const hint =
      own === undefined ? '' : `; the path is inside unit "${own}": pass scope ["${own}"]`;
    reason =
      `scope "${entry}" looks like a file or directory path, not a registry unit or a test name; ` +
      `units: ${list}${hint}; pass a unit, or test names (never file paths)`;
  }
  const unit: ModelCheckUnit = {
    unit: '',
    verdict: 'refused',
    reason,
    recordId: null,
    failing: [],
    logTail: null,
    tailFrom: null,
  };
  return { verdict: 'refused', reason, recordId: null, excerpt: reason, units: [unit] };
}
