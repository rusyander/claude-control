/**
 * Вывод `python -m unittest` (stderr): упавшие, прошедшие, итог. Формы сняты с Python 3.15
 * (3.11+ пишет в скобках полный id `pkg.mod.Cls.test`, до 3.11 — только `pkg.mod.Cls`).
 * Имя теста — полный точечный id: им же узкий прогон зовёт раннер (`python -m unittest <id>`),
 * файл — путь модуля от каталога раннера (для привязки к файлам фикса, `fixTests`).
 */

export interface UnittestHit {
  file: string;
  name: string;
}

// Ошибки уровня класса/модуля — не тест (как ошибка сбора у pytest).
const FIXTURES = new Set(['setUpClass', 'tearDownClass', 'setUpModule', 'tearDownModule']);
const ID = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+$/;

/** `test_x (pkg.mod.Cls.test_x)` или старое `test_x (pkg.mod.Cls)` → id и файл; иное — null. */
function hitOf(method: string, inParens: string): UnittestHit | null {
  if (FIXTURES.has(method) || !ID.test(inParens)) return null;
  // Сбой загрузчика (`unittest.loader._FailedTest` — модуль или атрибут не найден) — не тест.
  if (inParens.startsWith('unittest.')) return null;
  const id = inParens.endsWith(`.${method}`) ? inParens : `${inParens}.${method}`;
  const parts = id.split('.');
  // id = модуль.Класс.метод: два последних звена — класс и метод.
  if (parts.length < 3) return null;
  return { file: `${parts.slice(0, -2).join('/')}.py`, name: id };
}

/** `FAIL: test_x (id)` и `ERROR: test_x (id)`; хвост подтеста ` (i=1)` отбрасывается. */
export function unittestFailingLine(line: string): UnittestHit | null {
  const m = /^(?:FAIL|ERROR):\s+(\w+)\s+\(([^()\s]+)\)/.exec(line);
  return m ? hitOf(m[1]!, m[2]!) : null;
}

/**
 * `-v`: `test_x (id) ... ok`; у теста с докстрокой `... ok` стоит на следующей строке — заголовок
 * держится в `ctx.pending` до неё.
 */
export function unittestPassingLine(line: string, ctx: { pending?: string }): UnittestHit | null {
  const head = /^(\w+)\s+\(([^()\s]+)\)/.exec(line);
  if (head) ctx.pending = `${head[1]!} ${head[2]!}`;
  // Любой исход (`ok`, `FAIL`, `skipped …`) закрывает заголовок; прошёл — только `ok`.
  const outcome = /\s\.\.\.\s+(\S.*?)\s*$/.exec(line);
  if (!outcome) return null;
  const pending = ctx.pending;
  ctx.pending = undefined;
  if (!pending || outcome[1] !== 'ok') return null;
  const [method, inParens] = pending.split(' ') as [string, string];
  return hitOf(method, inParens);
}

/** Последний итог: `FAILED (failures=2, errors=1, skipped=1, unexpected successes=1)` / `OK`. */
function summary(log: string): { ok: boolean; counts: Map<string, number> } | null {
  if (!/^Ran \d+ tests? in /m.test(log)) return null;
  const all = [...log.matchAll(/^(OK|FAILED)(?: \(([^)]*)\))?\s*$/gm)];
  const last = all.at(-1);
  if (!last) return null;
  const counts = new Map<string, number>();
  for (const pair of (last[2] ?? '').split(',')) {
    const m = /^\s*([a-z ]+?)=(\d+)\s*$/.exec(pair);
    if (m) counts.set(m[1]!, Number(m[2]));
  }
  return { ok: last[1] === 'OK', counts };
}

/** Выполнено тестов: `Ran N tests` без пропущенных; `NO TESTS RAN` (3.12+) — ни одного. */
export function unittestRan(log: string): number | null {
  if (/^NO TESTS RAN\s*$/m.test(log)) return 0;
  const ran = [...log.matchAll(/^Ran (\d+) tests? in /gm)].at(-1);
  if (!ran) return null;
  return Number(ran[1]) - (summary(log)?.counts.get('skipped') ?? 0);
}

/**
 * Упавших по итогу: failures + errors + unexpected successes (раннер считает их неуспехом). Ошибки
 * загрузчика и setUpClass входят в errors, но не в разобранные имена — флаки тогда не повторяет.
 */
export function unittestFailed(log: string): number | null {
  const s = summary(log);
  if (!s) return null;
  const c = s.counts;
  return (c.get('failures') ?? 0) + (c.get('errors') ?? 0) + (c.get('unexpected successes') ?? 0);
}

/**
 * Выборка не совпала ни с чем: `NO TESTS RAN` (3.12+, код 5) или загрузчик не нашёл названный
 * атрибут (`_FailedTest` + `has no attribute` — тест или класс переименован). Модуль, который не
 * импортируется, — красный: причина может быть в самом коде.
 */
export function unittestSelectedNothing(log: string): boolean {
  if (/^NO TESTS RAN\s*$/m.test(log)) return true;
  return (
    /^ERROR: \w+ \(unittest\.loader\._FailedTest[.)]/m.test(log) &&
    /^AttributeError: .* has no attribute /m.test(log)
  );
}
