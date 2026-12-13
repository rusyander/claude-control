import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { materialiseProofRepo } from '../../stub-tasks/__fixtures__/proof/repos/repos.ts';
import { contractFormat } from '../classes/contract.ts';
import { migrationPlan } from '../classes/migration.ts';
import { profileOf } from './index.ts';

/**
 * Проверки migration и contract без файла проекта (04:128-131), настоящим путём: каталог на
 * диске → обход → обнаружение → файл проекта. Репозиторий `backend` этапа 13 без
 * `.agentdeck/checks.json` даёт те же каталог миграций и схему, что объявлены в нём; объявленная
 * главнее найденной; правка миграции или схемы не сдвигает отпечаток профиля.
 */

const scratch = mkdtempSync(join(tmpdir(), 'agentdeck-core-data-checks-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

let n = 0;
function write(dir: string, files: Record<string, string>): void {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
}

function repo(files: Record<string, string>): string {
  const dir = join(scratch, `repo-${++n}`);
  write(dir, files);
  return dir;
}

async function profile(dir: string) {
  const got = await profileOf(
    { repoKey: `data:${dir}`, path: dir },
    { profilesDir: join(scratch, `profiles-${++n}`), os: 'linux' },
  );
  if (!('value' in got)) throw new Error(`profile: ${JSON.stringify(got)}`);
  return got.value;
}

const COMPOSE_PG =
  'services:\n  pg:\n    image: postgres:16\n    environment:\n      POSTGRES_USER: app\n';

describe('profile detection: migration and contract checks', () => {
  it('backend without checks.json: migrations dir with downs + compose postgres → migration check, OpenAPI → contract', async () => {
    const dir = join(scratch, 'backend');
    materialiseProofRepo('backend', dir);
    rmSync(join(dir, '.agentdeck'), { recursive: true, force: true });
    const p = await profile(dir);
    const byId = new Map(p.registry.checks.map((c) => [c.id, c]));
    const mig = byId.get('db:migrate@migrations');
    expect(mig && { ...mig }).toEqual({
      id: 'db:migrate@migrations',
      class: 'migration',
      argv: ['migrate'],
      cwd: 'migrations',
      unit: 'project',
      requiredAt: [],
      baseDependent: false,
      inputs: [],
      envAllow: [],
      tools: [],
      artifacts: [],
      needs: [{ service: 'db' }],
      source: 'detected',
    });
    // Исполнитель миграций берёт `*.sql` плоско из cwd записи: тот же план, каждый шаг с down.
    const cwd = join(dir, 'migrations');
    const plan = migrationPlan(
      readdirSync(cwd).map((f) => ({ path: f, text: readFileSync(join(cwd, f), 'utf8') })),
    );
    expect(plan.map((s) => s.file)).toEqual([
      '0001_create_items.up.sql',
      '0002_items_name_index.up.sql',
      '0003_create_stock_moves.up.sql',
    ]);
    expect(plan.every((s) => s.down !== null)).toBe(true);
    const contract = byId.get('contract:openapi@schema');
    expect(contract && { cls: contract.class, argv: contract.argv, cwd: contract.cwd }).toEqual({
      cls: 'contract',
      argv: ['openapi.yaml'],
      cwd: 'schema',
    });
    const schema = join(dir, 'schema', 'openapi.yaml');
    expect(contractFormat('openapi.yaml', readFileSync(schema, 'utf8'))).toBe('openapi');
    // Набор публикации — по-прежнему то, что гоняет CI: найденные классы туда сами не встают.
    expect(p.ciChecks).toEqual(['go:test', 'go:vet']);
    expect(p.registry.rejected).toEqual([]);
  });

  it('a declared check of the same dir / schema file wins: the detected one is dropped, no duplicate', async () => {
    const dir = join(scratch, 'backend-declared');
    materialiseProofRepo('backend', dir);
    const p = await profile(dir);
    const ids = p.registry.checks
      .filter((c) => c.class === 'migration' || c.class === 'contract')
      .map((c) => `${c.id}:${c.source}`);
    expect(ids).toEqual(['db:migrate:project-file', 'api:contract:project-file']);
  });

  it('goose and dbmate layouts, proto, GraphQL SDL and OpenAPI JSON are found; client queries and JSON Schema are not contracts', async () => {
    const dir = repo({
      'docker-compose.yml': COMPOSE_PG,
      'db/migrations/20240101_init.sql':
        '-- +goose Up\nCREATE TABLE a (id int);\n-- +goose Down\nDROP TABLE a;\n',
      'sql/migrations/20240102_b.sql':
        '-- migrate:up\nCREATE TABLE b (id int);\n-- migrate:down\nDROP TABLE b;\n',
      'seeds/data.sql': 'INSERT INTO a VALUES (1);\n',
      'proto/ledger.proto': 'syntax = "proto3";\nmessage Entry { string id = 1; }\n',
      'graph/schema.graphql': 'type Query {\n  entry(id: ID!): Entry\n}\ntype Entry { id: ID! }\n',
      'web/queries.graphql': 'query Entry($id: ID!) {\n  entry(id: $id) { id }\n}\n',
      'api/openapi.json': '{"openapi":"3.0.3","info":{"title":"x","version":"1"},"paths":{}}',
      'schemas/user.json': '{"$schema":"https://json-schema.org/draft/2020-12/schema"}',
      'third_party/googleapis/google/api/http.proto': 'syntax = "proto3";\n',
    });
    const p = await profile(dir);
    const shown = p.registry.checks.map((c) => ({
      id: c.id,
      cls: c.class,
      argv: c.argv,
      cwd: c.cwd,
      needs: c.needs,
    }));
    expect(shown).toEqual([
      {
        id: 'db:migrate@db/migrations',
        cls: 'migration',
        argv: ['migrate'],
        cwd: 'db/migrations',
        needs: [{ service: 'pg' }],
      },
      {
        id: 'db:migrate@sql/migrations',
        cls: 'migration',
        argv: ['migrate'],
        cwd: 'sql/migrations',
        needs: [{ service: 'pg' }],
      },
      {
        id: 'contract:openapi@api',
        cls: 'contract',
        argv: ['openapi.json'],
        cwd: 'api',
        needs: [],
      },
      {
        id: 'contract:graphql@graph',
        cls: 'contract',
        argv: ['schema.graphql'],
        cwd: 'graph',
        needs: [],
      },
      {
        id: 'contract:proto@proto',
        cls: 'contract',
        argv: ['ledger.proto'],
        cwd: 'proto',
        needs: [],
      },
    ]);
    // Без CI набор публикации — тесты и статика: миграция и контракт в него не встают сами.
    expect(p.registry.checks.every((c) => c.requiredAt.length === 0)).toBe(true);
  });

  it('migrations without a compose postgres service: no migration check, the reason is named', async () => {
    const p = await profile(
      repo({
        'migrations/0001_a.up.sql': 'CREATE TABLE a (id int);\n',
        'migrations/0001_a.down.sql': 'DROP TABLE a;\n',
        'plain/migrations/0001.sql': 'CREATE TABLE b (id int);\n',
      }),
    );
    expect(p.registry.checks.filter((c) => c.class === 'migration')).toEqual([]);
    expect(p.notes).toContainEqual({
      subject: 'migrations',
      why: 'migrations found but no postgres service in compose: no migration check',
    });
    // Каталог с одними «голыми» .sql — не узнанная раскладка: о нём не говорится вовсе.
    expect(p.notes.some((x) => x.subject === 'plain/migrations')).toBe(false);
  });

  it('a new migration in the same dir or an edited schema keeps the profile; a new schema file moves it', async () => {
    const dir = repo({
      'docker-compose.yml': COMPOSE_PG,
      'migrations/0001_a.up.sql': 'CREATE TABLE a (id int);\n',
      'migrations/0001_a.down.sql': 'DROP TABLE a;\n',
      'openapi.yaml': 'openapi: 3.1.0\ninfo:\n  title: x\n  version: "1"\npaths: {}\n',
    });
    const first = await profile(dir);
    write(dir, {
      'migrations/0002_b.up.sql': 'CREATE TABLE b (id int);\n',
      'migrations/0002_b.down.sql': 'DROP TABLE b;\n',
      'openapi.yaml': 'openapi: 3.1.0\ninfo:\n  title: y\n  version: "2"\npaths: {}\n',
    });
    const second = await profile(dir);
    expect(second.inputsFp).toBe(first.inputsFp);
    write(dir, { 'proto/x.proto': 'syntax = "proto3";\nmessage X { string id = 1; }\n' });
    const third = await profile(dir);
    expect(third.inputsFp).not.toBe(first.inputsFp);
    expect(third.registry.checks.map((c) => c.id)).toContain('contract:proto@proto');
  });
});
