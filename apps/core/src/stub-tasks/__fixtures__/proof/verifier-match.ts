/**
 * Находки класса migration из записей проверок задачи — судья строки «верификатор нашёл
 * заложенное». Записи лежат в хранилище проверок репозитория (`<common>/agentdeck-verify/v2`),
 * не в каталоге задачи: прогон копирует записи своей задачи в `records/` каталога прогона.
 * Разбор — JSON, не регэксп: регэксп «kind перед file» не ловил находку записи (ключи идут
 * `file, statement, kind`), и строка краснела даже там, где миграция дошла до итога (be-m-01).
 */

export interface ClassFinding {
  kind: string;
  file: string;
}

type RecordLike = { classOutcome?: { class?: unknown; value?: { findings?: unknown } } };

function findingOf(raw: unknown): ClassFinding | null {
  if (!raw || typeof raw !== 'object') return null;
  const { kind, file } = raw as { kind?: unknown; file?: unknown };
  return typeof kind === 'string' && typeof file === 'string' ? { kind, file } : null;
}

/** Находки миграций из текстов записей; нечитаемый текст и запись другого класса пропускаются. */
export function classFindingsOf(texts: readonly string[]): ClassFinding[] {
  const out: ClassFinding[] = [];
  for (const text of texts) {
    let record: RecordLike;
    try {
      record = JSON.parse(text) as RecordLike;
    } catch {
      continue;
    }
    const outcome = record?.classOutcome;
    if (outcome?.class !== 'migration' || !Array.isArray(outcome.value?.findings)) continue;
    for (const raw of outcome.value.findings) {
      const f = findingOf(raw);
      if (f) out.push(f);
    }
  }
  return out;
}

/**
 * Заложенная находка. `filePattern` — регэксп по пути: запрос не называет имя файла миграции,
 * поэтому строка принимает любое имя, подходящее образцу; без образца путь сравнивается точно.
 */
export interface WantedFinding extends ClassFinding {
  filePattern?: string;
}

/**
 * Образец `filePattern` — по ВСЕМУ пути: `^(?:…)$`. Без якорей `0004_` совпал бы с любым путём, где
 * эти символы встретились бы где угодно (`old/0004_x.sql`, `0004_x.sql.bak`).
 */
export function filePatternMatches(pattern: string, file: string): boolean {
  return new RegExp(`^(?:${pattern})$`).test(file);
}

function fileMatches(want: WantedFinding, file: string): boolean {
  return want.filePattern === undefined
    ? file === want.file
    : filePatternMatches(want.filePattern, file);
}

/** Пункт на каждую заложенную находку; `matched` — найдены все (пустой список не совпадает). */
export function matchVerifier<T extends WantedFinding>(
  want: readonly T[],
  found: readonly ClassFinding[],
): { rows: (T & { found: boolean })[]; matched: boolean } {
  const rows = want.map((w) => ({
    ...w,
    found: found.some((f) => f.kind === w.kind && fileMatches(w, f.file)),
  }));
  return { rows, matched: rows.length > 0 && rows.every((r) => r.found) };
}
