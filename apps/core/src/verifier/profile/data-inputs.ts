import { contractFormat, type ContractFormat } from '../classes/contract.ts';
import { baseName, dirName } from './view.ts';

/**
 * Входы обнаружения миграций и контрактов (04:128-131): файлы `.sql` каталога миграций и файлы
 * схем (OpenAPI, proto, GraphQL). Их содержимое правится почти каждой такой задачей, а профиль
 * зависит только от раскладки и формата — поэтому в отпечаток входов идут эти факты, а не sha:
 * новая миграция в том же каталоге или правка схемы не сдвигают профиль (иначе сигнал
 * `profile-moved` на каждой задаче с миграцией).
 */

const MIGRATION_DIRS = /^(migrations?|migrate)$/i;
const SCHEMA_DIRS = new Set([
  'api',
  'openapi',
  'swagger',
  'schema',
  'schemas',
  'spec',
  'specs',
  'contract',
  'contracts',
]);
/** Чужие схемы, лежащие в репозитории копией (googleapis и т. п.), — не контракт проекта. */
const FOREIGN_SEGMENTS = new Set(['third_party', 'third-party', 'external', 'vendor']);

/** `goose-sql` — `.sql` с пометками `-- +goose Up/Down` инструмента миграций (не CLI goose: P108 сверяет строку целиком). */
export type MigrationLayout = 'up' | 'down' | 'goose-sql' | 'dbmate' | 'plain';

export function isMigrationFile(path: string): boolean {
  const name = baseName(path).toLowerCase();
  if (!name.endsWith('.sql')) return false;
  return /\.(up|down)\.sql$/.test(name) || MIGRATION_DIRS.test(baseName(dirName(path)));
}

export function isSchemaCandidate(path: string): boolean {
  if (path.split('/').some((s) => FOREIGN_SEGMENTS.has(s))) return false;
  const name = baseName(path).toLowerCase();
  if (/\.(proto|graphqls?|gql)$/.test(name)) return true;
  if (!/\.(ya?ml|json)$/.test(name)) return false;
  return /openapi|swagger/.test(name) || SCHEMA_DIRS.has(baseName(dirName(path)).toLowerCase());
}

export function migrationLayout(path: string, text: string | null): MigrationLayout {
  const name = baseName(path).toLowerCase();
  if (name.endsWith('.up.sql')) return 'up';
  if (name.endsWith('.down.sql')) return 'down';
  if (text !== null && /^\s*--\s*migrate:up/im.test(text)) return 'dbmate';
  if (text !== null && /^\s*--\s*\+goose\s+up/im.test(text)) return 'goose-sql';
  return 'plain';
}

/** Разделы раскладки, по которым исполнитель миграций знает up (и down): прочий `.sql` — только up. */
export function recognisedLayout(layouts: ReadonlySet<MigrationLayout>): boolean {
  return layouts.has('up') || layouts.has('goose-sql') || layouts.has('dbmate');
}

/**
 * Формат схемы-контракта или `null`. GraphQL-документ запросов клиента (`query`/`fragment`) —
 * не схема: разбор схемы назвал бы его нераспознанным, и проверка была бы вечно без вердикта.
 */
export function schemaFormat(path: string, text: string | null): ContractFormat | null {
  const format = contractFormat(path, text ?? undefined);
  if (format !== 'graphql' || text === null) return format;
  const sdl = /^\s*(schema|type|interface|input|enum|union|scalar|directive|extend)\b/m.test(text);
  const operations = /^\s*(query|mutation|subscription|fragment)\b/m.test(text);
  return sdl && !operations ? 'graphql' : null;
}

interface DataFile {
  path: string;
  text: string | null;
}

/** Строки отпечатка для входов миграций и схем: каталог → раскладки, схема → формат. */
export function dataFactLines(files: readonly DataFile[], overCap: readonly string[]): string[] {
  const dirs = new Map<string, Set<MigrationLayout>>();
  const lines: string[] = [];
  for (const f of files) {
    if (isMigrationFile(f.path)) {
      const dir = dirName(f.path);
      const set = dirs.get(dir) ?? new Set<MigrationLayout>();
      set.add(migrationLayout(f.path, f.text));
      dirs.set(dir, set);
      continue;
    }
    const format = schemaFormat(f.path, f.text);
    if (format) lines.push(`schema\0${f.path}\0${format}`);
  }
  for (const [dir, set] of dirs) lines.push(`migrations\0${dir}\0${[...set].sort().join(',')}`);
  // Порог размера меняет заметку профиля — его пересечение тоже сдвиг.
  for (const p of overCap) lines.push(`over\0${p}`);
  return lines.sort();
}
