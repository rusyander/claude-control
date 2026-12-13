import { describe, it, expect } from 'vitest';
import {
  artifactsIn,
  debugLeftoversIn,
  declaresEnv,
  destructiveIn,
  envReadsIn,
  LARGE_FILE_BYTES,
  lockfileGapsIn,
  secretsIn,
  untestedCodeIn,
} from './sieve-scan.ts';

/**
 * Механика сит — на точность: каждое срабатывание держит группу, поэтому здесь
 * рядом с каждым «ловит» стоит «не ловит» — то, на чём проверка краснела бы зря.
 */

const add = (path: string, text: string) => ({ path, text });

/**
 * Поддельные ключи собираются из частей: литерал формы вендора в исходнике —
 * ровно то, что ловит сито «секреты» (и сканер секретов форджа), даже в тесте.
 */
const FAKE_STRIPE = ['sk', 'live', 'FAKEfakeFAKEfake0000'].join('_');
const FAKE_GITHUB = ['ghp', 'FAKEfakeFAKEfakeFAKEfake0000'].join('_');

describe('секреты в добавленных строках', () => {
  it('ключи вендоров, JWT, пароль в адресе и приватный ключ — ловит', () => {
    expect(
      secretsIn([
        add('src/pay.ts', `const key = '${FAKE_STRIPE}';`),
        add('deploy/app.yaml', 'url: postgres://app:S3cretPass@db:5432/app'),
        add('certs/dev.pem', '-----BEGIN RSA PRIVATE KEY-----'),
        add('src/gh.ts', `token = "${FAKE_GITHUB}"`),
      ]),
    ).toEqual(['certs/dev.pem', 'deploy/app.yaml', 'src/gh.ts', 'src/pay.ts']);
  });

  it('хеши, uuid, переменные и лок-файлы — не ловит', () => {
    expect(
      secretsIn([
        add('src/a.ts', 'const id = "3f2a9c1e-77b4-4c1a-9a3e-0d1f2e3a4b5c";'),
        add('src/b.ts', 'const key = process.env.STRIPE_KEY;'),
        add(
          'src/c.ts',
          'const sha = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";',
        ),
        add('pnpm-lock.yaml', 'integrity: sha512-sk-abcdefghijklmnopqrstuvwxyz'),
      ]),
    ).toEqual([]);
  });
});

describe('остатки отладки', () => {
  it('.only и fit в тестах, debugger и breakpoint() в коде, маркер конфликта где угодно', () => {
    expect(
      debugLeftoversIn([
        add('src/list.test.ts', "  it.only('sorts', () => {"),
        add('e2e/login.spec.ts', "fdescribe('login', () => {"),
        add('src/list.ts', '  debugger;'),
        add('app/views.py', '    breakpoint()'),
        add('README.md', '<<<<<<< HEAD'),
      ]),
    ).toEqual([
      'README.md',
      'app/views.py',
      'e2e/login.spec.ts',
      'src/list.test.ts',
      'src/list.ts',
    ]);
  });

  it('слово only, строка про debugger и ======= в тексте — не ловит', () => {
    expect(
      debugLeftoversIn([
        add('src/a.ts', 'const only = items.filter((it) => it.only);'),
        add('src/b.ts', "log('attach a debugger; then retry');"),
        add('docs/x.md', '======== section ========'),
        add('src/c.test.ts', "it('only admins see it', () => {"),
      ]),
    ).toEqual([]);
  });
});

describe('манифест без лок-файла', () => {
  const tracked = [
    'package.json',
    'pnpm-lock.yaml',
    'svc/go.mod',
    'svc/go.sum',
    'tool/package.json',
  ];

  it('зависимость поменялась, лок — нет: ловит; лок тоже поменялся — нет', () => {
    const lines = [add('package.json', '    "zod": "^3.23.8",')];
    expect(lockfileGapsIn({ changed: ['package.json'], lines, tracked })).toEqual(['package.json']);
    expect(lockfileGapsIn({ changed: ['package.json', 'pnpm-lock.yaml'], lines, tracked })).toEqual(
      [],
    );
  });

  it('правка скрипта — не зависимость; проекта без лока — не требуем', () => {
    const script = [add('package.json', '    "lint": "eslint .",')];
    expect(lockfileGapsIn({ changed: ['package.json'], lines: script, tracked })).toEqual([]);
    const dep = [add('tool/package.json', '    "chalk": "^5.0.0",')];
    // Лок рабочей области лежит в корне — он и должен был поменяться.
    expect(lockfileGapsIn({ changed: ['tool/package.json'], lines: dep, tracked })).toEqual([
      'tool/package.json',
    ]);
    expect(
      lockfileGapsIn({
        changed: ['package.json'],
        lines: dep.map((l) => ({ ...l, path: 'package.json' })),
        tracked: ['package.json'],
      }),
    ).toEqual([]);
  });

  it('go.mod с новой зависимостью без go.sum — ловит', () => {
    const lines = [add('svc/go.mod', '\tgithub.com/google/uuid v1.6.0')];
    expect(lockfileGapsIn({ changed: ['svc/go.mod'], lines, tracked })).toEqual(['svc/go.mod']);
  });
});

describe('новые переменные окружения', () => {
  it('чтение без значения по умолчанию на разных языках — ловит', () => {
    expect(
      envReadsIn([
        add('src/pay.ts', 'const url = process.env.PAYMENTS_URL;'),
        add('app/settings.py', 'TOKEN = os.environ["SLACK_TOKEN"]'),
        add('cmd/main.go', 'addr := os.Getenv("LISTEN_ADDR")'),
      ]),
    ).toEqual(['LISTEN_ADDR', 'PAYMENTS_URL', 'SLACK_TOKEN']);
  });

  it('со значением по умолчанию, системные и в тестах — не ловит', () => {
    expect(
      envReadsIn([
        add('src/a.ts', "const level = process.env.LOG_LEVEL ?? 'info';"),
        add('app/b.py', 'x = os.getenv("TIMEOUT_SEC", "30")'),
        add('src/c.ts', 'if (process.env.NODE_ENV === "production") {}'),
        add('src/d.test.ts', 'process.env.FAKE_URL = "x";'),
      ]),
    ).toEqual([]);
  });

  it('объявлением считаются конфиг и доки, но не код и тесты', () => {
    expect(declaresEnv('.env.example')).toBe(true);
    // Закоммиченный локальный .env — утечка, а не объявление.
    expect(declaresEnv('.env.local')).toBe(false);
    expect(declaresEnv('.env')).toBe(false);
    expect(declaresEnv('deploy/values.yaml')).toBe(true);
    expect(declaresEnv('docs/config.md')).toBe(true);
    expect(declaresEnv('src/config.ts')).toBe(false);
    expect(declaresEnv('src/config.test.ts')).toBe(false);
  });
});

describe('разрушающие миграции, код без тестов, лишнее в git', () => {
  it('DROP в миграции — ловит; DROP в обычном коде и CREATE в миграции — нет', () => {
    expect(
      destructiveIn([
        add('db/migrations/0042_legacy.sql', 'ALTER TABLE users DROP COLUMN legacy_id;'),
        add(
          'app/migrations/0007_auto.py',
          "        migrations.RemoveField(model_name='user', name='nick'),",
        ),
        add('src/sql.ts', "const q = 'DROP TABLE tmp';"),
        add('db/migrations/0043_add.sql', 'CREATE TABLE audit (id int);'),
      ]),
    ).toEqual(['app/migrations/0007_auto.py', 'db/migrations/0042_legacy.sql']);
  });

  it('код без единого теста в ветке — ловит; тест рядом или только доки — нет', () => {
    const code = [add('src/a.ts', 'export const a = 2;')];
    expect(untestedCodeIn(['src/a.ts', 'README.md'], code)).toEqual(['src/a.ts']);
    expect(untestedCodeIn(['src/a.ts', 'src/a.test.ts'], code)).toEqual([]);
    expect(untestedCodeIn(['README.md', '.github/workflows/ci.yml'], [])).toEqual([]);
  });

  it('правка только комментариев и пустых строк — не код без теста (rr-s-01: ссылки на спецификацию)', () => {
    // Добавленные и удалённые строки вместе: JSDoc, строчный комментарий, пустая строка.
    expect(
      untestedCodeIn(
        ['apps/core/src/policy/ownership/ownership.ts', 'tools/run.py'],
        [
          add(
            'apps/core/src/policy/ownership/ownership.ts',
            ' * Владение единицы (06:64, R:S2-08d)',
          ),
          add(
            'apps/core/src/policy/ownership/ownership.ts',
            ' * Владение единицы (06 §Session, R:S2-08d)',
          ),
          add('apps/core/src/policy/ownership/ownership.ts', '  // см. 03 §Gate'),
          add('apps/core/src/policy/ownership/ownership.ts', '/**'),
          add('apps/core/src/policy/ownership/ownership.ts', ' *'),
          add('apps/core/src/policy/ownership/ownership.ts', ' */'),
          add('apps/core/src/policy/ownership/ownership.ts', ''),
          add('tools/run.py', '    # see 06 §Gate'),
        ],
      ),
    ).toEqual([]);
  });

  it('хоть одна строка кода, хвостовой комментарий, `#` в TS, незнакомый язык или правка без строк — ловит', () => {
    const own = (path: string, ...texts: string[]) => texts.map((text) => add(path, text));
    expect(untestedCodeIn(['src/a.ts'], own('src/a.ts', ' * doc', 'return 2;'))).toEqual([
      'src/a.ts',
    ]);
    expect(untestedCodeIn(['src/a.ts'], own('src/a.ts', 'run(); // why'))).toEqual(['src/a.ts']);
    expect(untestedCodeIn(['src/a.ts'], own('src/a.ts', '  #count = 0;'))).toEqual(['src/a.ts']);
    expect(untestedCodeIn(['src/a.vue'], own('src/a.vue', '// note'))).toEqual(['src/a.vue']);
    expect(untestedCodeIn(['src/a.ts'], [])).toEqual(['src/a.ts']);
    // Строки чужого файла не освобождают этот.
    expect(untestedCodeIn(['src/a.ts'], own('src/b.ts', '// note'))).toEqual(['src/a.ts']);
  });

  it('миграции и схемы — не код без теста: их проверка — прогон миграции, а не тестовый файл', () => {
    expect(
      untestedCodeIn(
        [
          'migrations/0004_drop_items_updated_at.up.sql',
          'migrations/0004_drop_items_updated_at.down.sql',
        ],
        [],
      ),
    ).toEqual([]);
    expect(untestedCodeIn(['db/migrations/0007_auto.py', 'prisma/schema.prisma'], [])).toEqual([]);
    expect(untestedCodeIn(['migrations/0004_x.up.sql', 'src/items.ts'], [])).toEqual([
      'src/items.ts',
    ]);
  });

  it('.env, ключ, игнорируемое и крупное — ловит; .env.example и обычный файл — нет', () => {
    expect(
      artifactsIn({
        added: [
          '.env.local',
          'deploy/key.pem',
          'dist/app.js',
          'data/dump.bin',
          '.env.example',
          'src/a.ts',
        ],
        ignored: ['dist/app.js'],
        sizes: { 'data/dump.bin': LARGE_FILE_BYTES + 1, 'src/a.ts': 2_000 },
      }),
    ).toEqual(['.env.local', 'data/dump.bin', 'deploy/key.pem', 'dist/app.js']);
  });
});
