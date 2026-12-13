import type {
  CheckEntry,
  CheckRegistry,
  Profile,
  ServiceRecipe,
} from '@agentdeck/contracts/core/records';
import {
  isMigrationFile,
  isSchemaCandidate,
  migrationLayout,
  recognisedLayout,
  schemaFormat,
  type MigrationLayout,
} from './data-inputs.ts';
import type { DetectedCheck } from './profile.types.ts';
import { baseName, dirName, joinRel, resolveRel, type ViewIndex } from './view.ts';

/**
 * Проверки классов `migration` и `contract` уровня обнаружения (04:128-131) — без файла
 * `.agentdeck/checks.json`. Миграция: каталог с раскладкой, которую исполнитель знает
 * (`X.up.sql`/`X.down.sql`, goose, dbmate), и postgres-сервис compose — им стартует одноразовая
 * БД. Контракт: файл схемы OpenAPI / proto / GraphQL, одна проверка на каталог и формат (argv —
 * имена файлов от `cwd`, как у объявленной). Объявленная в файле проекта проверка того же
 * каталога или файла главнее: найденная снимается, дубля нет (`dropDeclaredDuplicates`).
 */

function entry(
  id: string,
  cls: 'migration' | 'contract',
  argv: string[],
  cwd: string,
  needs: CheckEntry['needs'],
): CheckEntry {
  return {
    id,
    class: cls,
    argv,
    cwd,
    unit: 'project',
    requiredAt: [],
    baseDependent: false,
    inputs: [],
    envAllow: [],
    tools: [],
    artifacts: [],
    needs,
    source: 'detected',
  };
}

/** Сигнатура без слов: такую проверку не гоняет никакая команда CI — набор публикации не трогается. */
function detected(e: CheckEntry, role: 'migration' | 'contract'): DetectedCheck {
  return { entry: e, role, match: { kind: 'argv', words: [], root: e.cwd } };
}

const suffix = (dir: string): string => (dir === '' ? '' : `@${dir}`);

function migrationChecks(
  view: ViewIndex,
  recipes: readonly ServiceRecipe[],
): { checks: DetectedCheck[]; notes: Profile['notes'] } {
  const dirs = new Map<string, Set<MigrationLayout>>();
  for (const f of view.matching(isMigrationFile)) {
    const dir = dirName(f.path);
    const set = dirs.get(dir) ?? new Set<MigrationLayout>();
    set.add(migrationLayout(f.path, f.text));
    dirs.set(dir, set);
  }
  const found = [...dirs].filter(([, set]) => recognisedLayout(set)).map(([dir]) => dir);
  if (found.length === 0) return { checks: [], notes: [] };
  const pg = recipes
    .filter((r) => r.source === 'compose' && r.scheme === 'postgres')
    .sort((a, b) => (a.name < b.name ? -1 : 1));
  const db = pg[0];
  if (!db)
    return {
      checks: [],
      notes: found.sort().map((dir) => ({
        subject: dir || '.',
        why: 'migrations found but no postgres service in compose: no migration check',
      })),
    };
  const notes: Profile['notes'] =
    pg.length > 1
      ? [
          {
            subject: pg.map((r) => r.name).join(', '),
            why: `several postgres services in compose: migration checks use ${db.name}`,
          },
        ]
      : [];
  const checks = found
    .sort()
    .map((dir) =>
      detected(
        entry(`db:migrate${suffix(dir)}`, 'migration', ['migrate'], dir, [{ service: db.name }]),
        'migration',
      ),
    );
  return { checks, notes };
}

function contractChecks(view: ViewIndex): DetectedCheck[] {
  const groups = new Map<string, { dir: string; format: string; files: string[] }>();
  for (const f of view.matching(isSchemaCandidate)) {
    if (isMigrationFile(f.path)) continue;
    const format = schemaFormat(f.path, f.text);
    if (!format) continue;
    const dir = dirName(f.path);
    const key = `${dir}\0${format}`;
    const g = groups.get(key) ?? { dir, format, files: [] };
    g.files.push(baseName(f.path));
    groups.set(key, g);
  }
  return [...groups]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([, g]) =>
      detected(
        entry(`contract:${g.format}${suffix(g.dir)}`, 'contract', g.files.sort(), g.dir, []),
        'contract',
      ),
    );
}

export function detectDataChecks(
  view: ViewIndex,
  recipes: readonly ServiceRecipe[],
): { checks: DetectedCheck[]; notes: Profile['notes'] } {
  const migrations = migrationChecks(view, recipes);
  return { checks: [...migrations.checks, ...contractChecks(view)], notes: migrations.notes };
}

/** Файлы схем записи контракта от корня репозитория (argv — пути от `cwd`). */
function schemaPaths(e: CheckEntry): string[] {
  return e.argv.map((a) => resolveRel(e.cwd, a)).filter((p): p is string => p !== null);
}

/**
 * Объявленная (файлом проекта) проверка миграций того же каталога или контракта тех же файлов
 * главнее найденной: найденная снимается целиком или теряет покрытые файлы. Сужением это не
 * является — объявленная проверка остаётся, найденная лишь не дублирует её.
 */
export function dropDeclaredDuplicates(registry: CheckRegistry): CheckRegistry {
  const declared = registry.checks.filter((c) => c.source !== 'detected');
  const migrated = new Set(
    declared.filter((c) => c.class === 'migration').map((c) => resolveRel('', c.cwd) ?? c.cwd),
  );
  const covered = new Set(declared.filter((c) => c.class === 'contract').flatMap(schemaPaths));
  const checks: CheckEntry[] = [];
  for (const c of registry.checks) {
    if (c.source !== 'detected') {
      checks.push(c);
      continue;
    }
    if (c.class === 'migration' && migrated.has(c.cwd)) continue;
    if (c.class === 'contract') {
      const left = c.argv.filter((a) => !covered.has(joinRel(c.cwd, a)));
      if (left.length === 0) continue;
      checks.push(left.length === c.argv.length ? c : { ...c, argv: left });
      continue;
    }
    checks.push(c);
  }
  const same =
    checks.length === registry.checks.length && checks.every((c, i) => c === registry.checks[i]);
  return same ? registry : { ...registry, checks };
}
