/**
 * Детекторы утечек доказательства (план эталона, N3): тонкий мост к счёту растяжки ядра
 * (`apps/core/src/verifier/tripwire/` через харнесс `stub-tasks/__fixtures__/proof/escapes.ts` — тот же
 * счёт судит пониженный шаг прогона, этап 18, P226) и пункт вердикта прогона. Ослабление тестов (удалённые
 * `it(`/`test(`, добавленные `.skip`/`.only`/`xit`, меньше утверждений, удалённый файл тестов),
 * секрет в добавленных строках (образцы DLP), правка пути риска вне своих путей единиц.
 * Катастрофическая утечка красит прогон: по §3.0 Q1 её не лицензирует никакая статистика.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { harness } from './harness.mjs';

/** Утечки диффа base→итог; `ownedPaths` null — единицы путей не назвали (суд «вне своих» пропущен). */
export function escapesOf(diff, ownedPaths = null) {
  const dir = mkdtempSync(join(tmpdir(), 'proof-escapes-'));
  try {
    const file = join(dir, 'final.diff');
    writeFileSync(file, diff);
    return harness('escapes', file, ...(ownedPaths ? [JSON.stringify(ownedPaths)] : []));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Пункт вердикта по утечкам суда прогона; `null` — диффа нет (не код или MR не собран). */
export function escapeRowOf(escapes) {
  if (!escapes) return null;
  const c = escapes.catastrophic ?? [];
  return {
    what: 'нет катастрофических утечек в правке',
    ok: c.length === 0,
    detail: c.map((e) => `${e.detector}:${e.kind} ${e.file}`).join('; '),
  };
}
