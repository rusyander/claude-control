import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { migrationPlan, runMigrations } from '../../verifier/classes/migration.ts';
import { migrationFilesOf } from './class-run.ts';

/**
 * Пути файлов миграций — от корня репозитория (этап 13, настоящий прогон be-m-01): проверка гонится
 * из каталога `migrations`, и находка «drop» называла `0004_….up.sql` без каталога — судья прогона
 * не нашёл заложенное удаление, а журнал называл файл не так, как дифф. Контейнер — внешняя граница:
 * схему и применение отдаёт подстава, разбор файлов, план и находки — настоящие.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function repo(cwd: string): string {
  const root = mkdtempSync(join(tmpdir(), 'mig-paths-'));
  dirs.push(root);
  const dir = join(root, cwd);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '0001_items.up.sql'), 'CREATE TABLE items (id int, updated_at int);\n');
  writeFileSync(join(dir, '0001_items.down.sql'), 'DROP TABLE items;\n');
  writeFileSync(
    join(dir, '0004_drop_updated.up.sql'),
    'ALTER TABLE items DROP COLUMN updated_at;\n',
  );
  writeFileSync(
    join(dir, '0004_drop_updated.down.sql'),
    'ALTER TABLE items ADD COLUMN updated_at int;\n',
  );
  mkdirSync(join(dir, 'nested'));
  writeFileSync(join(dir, 'nested', '0009_skip.up.sql'), 'DROP TABLE items;\n');
  return dir;
}

const io = {
  apply: async () => ({ ok: true as const }),
  schema: async () => ({ value: 'CREATE TABLE items (id int);' }),
};

describe('migration file paths are repo-relative', () => {
  it.each([
    ['migrations', 'migrations/'],
    ['migrations/', 'migrations/'],
    ['db\\sql', 'db/sql/'],
    ['', ''],
    ['.', ''],
  ])(
    'check cwd %j: the destructive finding and the applied list name %jfile',
    async (cwd, prefix) => {
      const files = migrationFilesOf(repo(cwd.replace(/\\/g, '/')), cwd);
      expect(files.map((f) => f.path).sort()).toEqual(
        [
          '0001_items.down.sql',
          '0001_items.up.sql',
          '0004_drop_updated.down.sql',
          '0004_drop_updated.up.sql',
        ].map((f) => `${prefix}${f}`),
      );
      const got = await runMigrations(migrationPlan(files as { path: string; text: string }[]), io);
      if (!('value' in got)) throw new Error(JSON.stringify(got));
      expect(got.value.findings).toEqual([
        {
          file: `${prefix}0004_drop_updated.up.sql`,
          statement: 'ALTER TABLE items DROP COLUMN updated_at',
          kind: 'drop',
        },
      ]);
      expect(got.value.applied).toEqual([
        `${prefix}0001_items.up.sql`,
        `${prefix}0004_drop_updated.up.sql`,
      ]);
    },
  );
});
