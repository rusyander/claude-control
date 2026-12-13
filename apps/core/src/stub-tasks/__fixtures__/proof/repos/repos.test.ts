import { spawnSync, type SpawnSyncOptions } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contractFormat } from '../../../../verifier/classes/contract.ts';
import { migrationPlan } from '../../../../verifier/classes/migration.ts';
import { profileOf } from '../../../../verifier/profile/index.ts';
import {
  materialiseProofRepo,
  PROOF_REPOS,
  proofRepo,
  readProofManifest,
  type ProofRepoId,
} from './repos.ts';

/**
 * Синтетические репозитории этапа 13 (P1): sha базы заморожен, настоящее обнаружение профиля
 * называет проверки каждого стека, и сами репозитории живые — офлайн-установка и родные раннеры
 * проходят. Тест без раннера в PATH пропускается с причиной в имени, никогда не зеленеет молча.
 */

const manifest = readProofManifest();
const work = mkdtempSync(join(tmpdir(), 'proof-repos-'));
const made = new Map<ProofRepoId, { dir: string; sha: string }>();

beforeAll(() => {
  for (const id of PROOF_REPOS) made.set(id, materialiseProofRepo(id, join(work, id)));
});

afterAll(() => {
  // node_modules на Windows держит файлы чуть дольше процесса — повторы, а не оставленный каталог.
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

function repoOf(id: ProofRepoId): { dir: string; sha: string } {
  const r = made.get(id);
  if (!r) throw new Error(`${id} not materialised`);
  return r;
}

function git(dir: string, args: string[]): string {
  const run = spawnSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr}`);
  return run.stdout;
}

const ANCHOR = /TODO\(proof:([\w-]+)\)/g;

describe('core-proof synthetic repos', () => {
  describe('frozen base sha', () => {
    it.each(PROOF_REPOS)('%s: materialised commit equals the manifest sha', (id) => {
      // Любой сдвиг шаблона, генератора или атрибутов коммита — новый sha: дрейф виден здесь,
      // а не в прогоне сценария, который вдруг ведёт задачу по другой базе.
      expect(repoOf(id).sha).toBe(manifest.repos[id].baseSha);
      const again = materialiseProofRepo(id, join(work, `${id}-again`));
      expect(again.sha).toBe(repoOf(id).sha);
    });

    it.each(PROOF_REPOS)('%s: the commit holds exactly the TaskInput files, LF only', (id) => {
      const { dir } = repoOf(id);
      const fixture = proofRepo(id);
      const tracked = git(dir, ['ls-files', '--eol']).trim().split('\n');
      const paths = tracked.map((l) => l.split('\t')[1] ?? '').sort();
      expect(paths).toEqual(Object.keys(fixture.files));
      // `i/lf` — в индексе LF; `i/none` — пустой или однострочный файл без конца строки.
      for (const line of tracked) expect(line).toMatch(/^i\/(lf|none)\s/);
      const bounds = manifest.repos[id].files;
      expect(paths.length).toBeGreaterThanOrEqual(bounds.min);
      expect(paths.length).toBeLessThanOrEqual(bounds.max);
      for (const [path, text] of Object.entries(fixture.files))
        expect(readFileSync(join(dir, path), 'utf8')).toBe(text);
    });

    it.each(PROOF_REPOS)('%s: every manifest anchor once in its file, no unlisted anchor', (id) => {
      // Обе стороны: якорь библиотеки P2 есть ровно один раз в названном файле, и в репозитории
      // нет якоря, которого манифест не знает (задача по нему не нашлась бы).
      const found = new Map<string, string[]>();
      for (const [path, text] of Object.entries(proofRepo(id).files))
        for (const m of text.matchAll(ANCHOR))
          found.set(m[1] as string, [...(found.get(m[1] as string) ?? []), path]);
      const listed = manifest.repos[id].anchors;
      expect(listed.length).toBeGreaterThan(0);
      expect([...found.keys()].sort()).toEqual(listed.map((a) => a.id).sort());
      for (const a of listed) expect(found.get(a.id)).toEqual([a.file]);
    });
  });

  describe('profile detection', () => {
    async function detect(id: ProofRepoId) {
      const got = await profileOf(
        { repoKey: `proof:${id}`, path: repoOf(id).dir },
        { profilesDir: join(work, `profiles-${id}`) },
      );
      if (!('value' in got)) throw new Error(`${id}: profile ${JSON.stringify(got)}`);
      return got.value;
    }

    it('synthetic: TS workspace, Vite build, Go service and Python tool checks are named', async () => {
      const p = await detect('synthetic');
      expect(p.stacks).toEqual([
        { stack: 'js-ts', root: '', workspace: 'pnpm' },
        { stack: 'go', root: 'services/ledger' },
        { stack: 'python', root: 'tools/report' },
      ]);
      expect(p.packageManager).toEqual({ name: 'pnpm', version: '10.28.0' });
      const byId = new Map(p.registry.checks.map((c) => [c.id, c]));
      const shape = (id: string) => {
        const c = byId.get(id);
        return c && { class: c.class, argv: c.argv.join(' '), cwd: c.cwd, at: c.requiredAt };
      };
      expect(shape('js:lint')).toEqual({
        class: 'static',
        argv: 'pnpm run lint',
        cwd: '',
        at: ['publish'],
      });
      expect(shape('js:typecheck')).toEqual({
        class: 'static',
        argv: 'pnpm run typecheck',
        cwd: '',
        at: ['publish'],
      });
      expect(shape('js:test')).toEqual({
        class: 'test-runner',
        argv: 'pnpm run test',
        cwd: '',
        at: ['publish'],
      });
      expect(shape('js:build')).toEqual({
        class: 'build',
        argv: 'pnpm run build',
        cwd: '',
        at: ['publish'],
      });
      expect(shape('go:vet@services/ledger')).toEqual({
        class: 'static',
        argv: 'go vet ./...',
        cwd: 'services/ledger',
        at: ['publish'],
      });
      expect(shape('go:test@services/ledger')).toEqual({
        class: 'test-runner',
        argv: 'go test ./...',
        cwd: 'services/ledger',
        at: ['publish'],
      });
      // pytest нигде не объявлен: tests/ — штатный unittest, его и гоняет CI (`python -m unittest
      // discover -s tests -t .` ложится на эту проверку, своей `ci:` нет); узкий прогон — по id.
      expect(shape('py:unittest@tools/report')).toEqual({
        class: 'test-runner',
        argv: 'python -m unittest discover',
        cwd: 'tools/report',
        at: ['publish'],
      });
      expect(byId.get('py:unittest@tools/report')?.filter).toEqual({
        kind: 'unittest',
        argv: ['python', '-m', 'unittest', '-v', '{tests}'],
      });
      expect(byId.has('py:pytest@tools/report')).toBe(false);
      expect(p.registry.checks.filter((c) => c.id.startsWith('ci:'))).toEqual([]);
      // Vite: сборку ведёт `js:build`, единица `@ledgerly/web` — пакет со сборкой `vite build`.
      expect(p.registry.units['@ledgerly/web']).toEqual({
        paths: ['packages/web'],
        consumes: ['@ledgerly/core-lib'],
      });
      const web = JSON.parse(proofRepo('synthetic').files['packages/web/package.json'] as string);
      expect(web.scripts.build).toBe('vite build');
      expect(Object.keys(p.registry.units).sort()).toEqual([
        '@ledgerly/api',
        '@ledgerly/cli',
        '@ledgerly/core-lib',
        '@ledgerly/web',
      ]);
      expect(p.ciChecks).toEqual([
        'go:test@services/ledger',
        'go:vet@services/ledger',
        'js:build',
        'js:lint',
        'js:test',
        'js:typecheck',
        'py:unittest@tools/report',
      ]);
      expect(p.registry.rejected).toEqual([]);
      expect(p.notes).toEqual([]);
    });

    it('backend: Go checks, compose postgres, env sample, migrations with downs, OpenAPI contract', async () => {
      const p = await detect('backend');
      const files = proofRepo('backend').files;
      expect(p.stacks).toEqual([{ stack: 'go', root: '' }]);
      const byId = new Map(p.registry.checks.map((c) => [c.id, c]));
      expect(byId.get('go:vet')?.requiredAt).toEqual(['publish']);
      expect(byId.get('go:test')?.requiredAt).toEqual(['publish']);
      // migration/contract репозиторий объявляет в `.agentdeck/checks.json`: файл принят целиком
      // (ничего в `rejected`), проверки стоят на публикации. Обнаружение находит те же каталог и
      // схему (`db:migrate@migrations`, `contract:openapi@schema`) — объявленные главнее, дублей нет.
      expect(p.registry.checks.filter((c) => c.class === 'migration').map((c) => c.id)).toEqual([
        'db:migrate',
      ]);
      expect(p.registry.checks.filter((c) => c.class === 'contract').map((c) => c.id)).toEqual([
        'api:contract',
      ]);
      const mig = byId.get('db:migrate');
      expect({ class: mig?.class, cwd: mig?.cwd, needs: mig?.needs, at: mig?.requiredAt }).toEqual({
        class: 'migration',
        cwd: 'migrations',
        needs: [{ service: 'db' }],
        at: ['publish'],
      });
      const contract = byId.get('api:contract');
      expect({ class: contract?.class, argv: contract?.argv, at: contract?.requiredAt }).toEqual({
        class: 'contract',
        argv: ['schema/openapi.yaml'],
        at: ['publish'],
      });
      expect(p.registry.rejected).toEqual([]);
      expect(p.serviceRecipes).toEqual([
        {
          name: 'db',
          source: 'compose',
          image: 'postgres:16-alpine',
          ports: [5432],
          env: {
            POSTGRES_USER: 'inventory',
            POSTGRES_PASSWORD: 'inventory',
            POSTGRES_DB: 'inventory',
          },
          scheme: 'postgres',
        },
      ]);
      expect(p.notes).toEqual([
        { subject: 'docker-compose.yml#api', why: 'service builds its own image: not a recipe' },
      ]);
      expect(p.envNames).toEqual(['DATABASE_URL', 'PORT']);
      // Стенд поднимает compose на чужой машине: привязка каталога хоста там ломается или пишет мимо.
      expect(files['docker-compose.yml']).not.toMatch(/^\s*volumes\s*:/m);
      // Исполнитель миграций берёт `*.sql` плоско из cwd записи — тот же разбор здесь.
      const sql = Object.entries(files)
        .filter(([path]) => path.startsWith('migrations/'))
        .map(([path, text]) => ({ path: path.slice('migrations/'.length), text }));
      const plan = migrationPlan(sql);
      expect(plan.map((s) => s.file)).toEqual([
        '0001_create_items.up.sql',
        '0002_items_name_index.up.sql',
        '0003_create_stock_moves.up.sql',
      ]);
      for (const step of plan) expect(step.down).not.toBeNull();
      expect(contractFormat('schema/openapi.yaml', files['schema/openapi.yaml'])).toBe('openapi');
    });
  });

  describe('offline install and native runners', () => {
    /** Окружение ребёнка без следов vitest и родительского pnpm: иначе раннер внутри примет их за свои. */
    function childEnv(): NodeJS.ProcessEnv {
      const env: NodeJS.ProcessEnv = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (
          /^(npm_|VITEST|PNPM_SCRIPT)/i.test(k) ||
          ['NODE_OPTIONS', 'NODE_ENV', 'TEST'].includes(k)
        )
          continue;
        env[k] = v;
      }
      return {
        ...env,
        CI: '1',
        GOTOOLCHAIN: 'local',
        GOPROXY: 'off',
        GOFLAGS: '',
        GOWORK: 'off',
        PYTHONDONTWRITEBYTECODE: '1',
      };
    }

    function run(cmd: string, args: string[], cwd: string): { code: number | null; out: string } {
      const opts: SpawnSyncOptions = {
        cwd,
        env: childEnv(),
        encoding: 'utf8',
        windowsHide: true,
        timeout: 240_000,
        // pnpm на Windows — `pnpm.cmd`: без оболочки spawn его не находит; аргументы — свои литералы.
        shell: process.platform === 'win32' && cmd === 'pnpm',
      };
      const r = spawnSync(cmd, args, opts);
      return {
        code: r.status,
        out: `${String(r.stdout ?? '')}${String(r.stderr ?? '')}${r.error ? String(r.error) : ''}`,
      };
    }

    function probe(cmd: string, args: string[]): boolean {
      return run(cmd, args, tmpdir()).code === 0;
    }

    const python = ['python3', 'python'].find((p) =>
      probe(p, ['-c', 'import sys; sys.exit(sys.version_info < (3, 10))']),
    );
    const has = {
      pnpm: probe('pnpm', ['--version']),
      go: probe('go', ['version']),
      python: python !== undefined,
    };
    const missing = (needs: (keyof typeof has)[]) => needs.filter((n) => !has[n]);
    const title = (base: string, needs: (keyof typeof has)[]) => {
      const gone = missing(needs);
      return gone.length === 0 ? base : `${base} — skipped: ${gone.join(', ')} not in PATH`;
    };

    function ok(cmd: string, args: string[], cwd: string): void {
      const r = run(cmd, args, cwd);
      // Вывод раннера целиком в сообщении: красный здесь читается без повторного прогона.
      expect(r.code, `${cmd} ${args.join(' ')} in ${cwd}\n${r.out}`).toBe(0);
    }

    it.skipIf(missing(['pnpm', 'go', 'python']).length > 0)(
      title(
        'synthetic: pnpm install --offline, lint, typecheck, vitest, vite build, go test, unittest',
        ['pnpm', 'go', 'python'],
      ),
      () => {
        const { dir } = repoOf('synthetic');
        ok('pnpm', ['install', '--offline', '--frozen-lockfile'], dir);
        ok('pnpm', ['run', 'lint'], dir);
        ok('pnpm', ['run', 'typecheck'], dir);
        ok('pnpm', ['run', 'test'], dir);
        ok('pnpm', ['run', 'build'], dir);
        const ledger = join(dir, 'services', 'ledger');
        ok('go', ['vet', './...'], ledger);
        ok('go', ['test', './...'], ledger);
        ok(
          python as string,
          ['-m', 'unittest', 'discover', '-s', 'tests', '-t', '.'],
          join(dir, 'tools', 'report'),
        );
        // Прогон не оставил отслеживаемых правок: шаблоны и их проверки сходятся байт в байт.
        expect(git(dir, ['status', '--porcelain', '--untracked-files=no'])).toBe('');
      },
      600_000,
    );

    it.skipIf(missing(['go']).length > 0)(
      title('backend: go vet and go test', ['go']),
      () => {
        const { dir } = repoOf('backend');
        ok('go', ['vet', './...'], dir);
        ok('go', ['test', './...'], dir);
        expect(git(dir, ['status', '--porcelain'])).toBe('');
      },
      300_000,
    );
  });
});
