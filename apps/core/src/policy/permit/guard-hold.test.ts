import { describe, expect, it } from 'vitest';
import type { PermissionAsk } from '../../adapters/adapter.types.ts';
import { mapClaudePermission } from '../../adapters/claude/permission.ts';
import type { GuardConfig } from '../../platform/backend-guard.ts';
import { canonicalJson, guardCallHash, guardHoldFor, shownCall } from './guard-hold.ts';
import { decidePermit } from './permit.ts';
import type { GuardHold, PermitContext } from './permit.types.ts';

/**
 * Защита бэкенда проекта поверх суда права (исключение P04): разрешённый exec/mcp, который узнаёт
 * установленная человеком защита, держится пунктом 3 с причиной для карточки; ключ — хеш всего
 * вызова (инструмент, весь вход, папка), показ — весь вызов и каждое попадание.
 */

const base: PermitContext = {
  copyRoot: process.cwd(),
  ownedPaths: [],
  deny: { paths: [], commands: [], mcpTools: [], tools: [] },
  platformPaths: [],
  endpointSources: [],
  grantRequired: [],
  grants: [],
};
const guarded = (config: GuardConfig): PermitContext => ({ ...base, backendGuard: () => config });
const PROD: GuardConfig = { prodMarkers: ['db.prod.internal'] };

const bash = (command: string) => mapClaudePermission({ tool: 'Bash', input: { command } });

/** Попадание защиты, как его видит судья обеих дорог: вход переходника и папка хука. */
function hold(
  tool: string,
  input: Record<string, unknown>,
  ctx: PermitContext,
  cwd: string | null = null,
): GuardHold {
  const held = guardHoldFor(mapClaudePermission({ tool, input }), input, ctx, cwd);
  if (!held) throw new Error(`${tool} not held`);
  return held.guard;
}

describe('guardHold', () => {
  it('no guard getter on the context: the decision passes unchanged and the text is never read', () => {
    const ask = bash('psql -h db.prod.internal -c "select 1"');
    const input = { command: ask.display };
    expect(guardHoldFor(ask, input, base)).toBeNull();
    expect(decidePermit(ask, base, undefined, { input })).toEqual(decidePermit(ask, base));
    // Геттер есть, файла нет — тоже без изменений.
    expect(guardHoldFor(ask, input, { ...base, backendGuard: () => null })).toBeNull();
  });

  it('an allowed exec with a prod marker becomes point 3 carrying the guard rule and match', () => {
    const ask = bash('psql -h db.prod.internal -c "select 1"');
    // Судья без защиты этот exec разрешает — пункт 3 добавляет именно защита.
    expect(decidePermit(ask, guarded(PROD)).allow).toBe(true);
    const held = decidePermit(ask, guarded(PROD), undefined, { input: { command: ask.display } });
    expect(held).toMatchObject({
      allow: false,
      code: 'backend-guard',
      humanPoint: 3,
      guard: { rule: 'prod-target', match: 'db.prod.internal' },
    });
    if (held.allow) throw new Error('held');
    expect(held.guard?.callHash).toMatch(/^[0-9a-f]{64}$/);
    expect(held.reason).toMatch(/^project backend guard: prod-target — db\.prod\.internal; /);
    expect(held.reason).toMatch(/an allow opens one run of exactly this call$/);
  });

  it('a deny of the judge stays the same deny: the guard only adds asks', () => {
    // Шаг только для чтения: exec запрещён судьёй, защита его не переписывает в вопрос.
    const ask = bash('terraform destroy -auto-approve');
    const input = { command: ask.display };
    expect(guardHoldFor(ask, input, guarded({}))).not.toBeNull();
    const denied = decidePermit(ask, guarded({}), 'review');
    expect(denied).toMatchObject({ allow: false, code: 'read-only-step' });
    expect(decidePermit(ask, guarded({}), 'review', { input })).toEqual(denied);
  });

  it('an edit is unchanged even when its text would match, unless it targets the guard file', () => {
    const ask: PermissionAsk = {
      action: 'edit',
      target: 'db.prod.internal.sql',
      tool: 'Write',
      display: 'Write db.prod.internal.sql',
    };
    expect(guardHoldFor(ask, { content: 'DROP TABLE x' }, guarded(PROD))).toBeNull();
    const guardFile: PermissionAsk = {
      action: 'edit',
      target: 'C:\\repo\\.claude\\Backend-Guard.json',
      tool: 'Write',
      display: 'Write C:\\repo\\.claude\\Backend-Guard.json',
    };
    expect(guardHoldFor(guardFile, { content: '{}' }, guarded({}))).toMatchObject({
      guard: { rule: 'guard-config', match: 'backend-guard.json' },
    });
  });

  it('a PowerShell exec is judged by the same words as Bash: terraform destroy is infra-change', () => {
    const ask = mapClaudePermission({
      tool: 'PowerShell',
      input: { command: 'terraform destroy' },
    });
    expect(ask.display).toBe('terraform destroy');
    const input = { command: 'terraform destroy' };
    expect(decidePermit(ask, guarded({}), undefined, { input })).toMatchObject({
      allow: false,
      code: 'backend-guard',
      humanPoint: 3,
      guard: { rule: 'infra-change', match: 'terraform destroy' },
    });
  });

  it('an mcp call is judged by its argument text: {sql: "DROP TABLE x"} is sql-drop', () => {
    const ask = mapClaudePermission({ tool: 'mcp__db__query', input: { sql: 'DROP TABLE x' } });
    const held = decidePermit(ask, guarded({}), undefined, { input: { sql: 'DROP TABLE x' } });
    expect(held).toMatchObject({ humanPoint: 3, guard: { rule: 'sql-drop', match: 'DROP TABLE' } });
    // Безобидный SQL — без изменений.
    const harmless = { input: { sql: 'select 1' } };
    expect(decidePermit(ask, guarded({}), undefined, harmless)).toEqual(
      decidePermit(ask, guarded({})),
    );
  });

  it('a rule the human disabled is not applied', () => {
    const ask = bash('terraform destroy');
    expect(guardHoldFor(ask, {}, guarded({ disabled: ['infra-change'] }))).toBeNull();
  });

  it('two commands with the same argv[0] get different keys; the same call gets the same key', () => {
    const ctx = guarded(PROD);
    const key = (command: string) => hold('Bash', { command }, ctx).callHash;
    expect(bash('psql -h db.prod.internal -c "select 1"').target).toBe(
      bash('psql -h db.prod.internal -c "drop table users"').target,
    );
    expect(key('psql -h db.prod.internal -c "select 1"')).not.toBe(
      key('psql -h db.prod.internal -c "drop table users"'),
    );
    expect(key('psql -h db.prod.internal -c "select 1"')).toBe(
      key('psql -h db.prod.internal -c "select 1"'),
    );
  });

  it('R1: the same SQL on another MCP tool, or a flipped non-string argument, is another key', () => {
    const ctx = guarded({});
    const staging = hold(
      'mcp__db_staging__execute_sql',
      { sql: 'TRUNCATE sessions', dry_run: true },
      ctx,
    );
    const prod = hold(
      'mcp__db_prod__execute_sql',
      { sql: 'TRUNCATE sessions', dry_run: true },
      ctx,
    );
    const wet = hold(
      'mcp__db_staging__execute_sql',
      { sql: 'TRUNCATE sessions', dry_run: false },
      ctx,
    );
    const limit = hold(
      'mcp__db_staging__execute_sql',
      { sql: 'TRUNCATE sessions', dry_run: true, limit: 2 },
      ctx,
    );
    expect(new Set([staging.callHash, prod.callHash, wet.callHash, limit.callHash]).size).toBe(4);
    // Порядок ключей входа ключа не меняет: один вход — один ключ.
    expect(
      hold('mcp__db_staging__execute_sql', { dry_run: true, sql: 'TRUNCATE sessions' }, ctx)
        .callHash,
    ).toBe(staging.callHash);
  });

  it('R1: a tail past 20 000 chars is part of the key and is judged (no length cut)', () => {
    const ctx = guarded({});
    const long = `TRUNCATE t; ${'-- pad\n'.repeat(3500)}`;
    expect(long.length).toBeGreaterThan(20_000);
    const head = hold('mcp__db__execute_sql', { sql: long }, ctx);
    const tail = hold('mcp__db__execute_sql', { sql: `${long}; DROP TABLE users` }, ctx);
    expect(tail.callHash).not.toBe(head.callHash);
    expect(tail.hits.map((h) => h.rule)).toContain('sql-drop');
    expect(head.hits.map((h) => h.rule)).not.toContain('sql-drop');
    // Глубина входа не предел: SQL на 10-м уровне узнаётся.
    let deep: Record<string, unknown> = { sql: 'DROP TABLE users' };
    for (let i = 0; i < 10; i += 1) deep = { nested: deep };
    expect(hold('mcp__db__x', deep, ctx).rule).toBe('sql-drop');
  });

  it('Y2: Bash and PowerShell with the same text, or one call in two folders, are different keys', () => {
    const ctx = guarded({});
    const input = { command: 'terraform destroy -auto-approve' };
    const inStaging = hold('Bash', input, ctx, 'C:/infra/staging');
    expect(hold('Bash', input, ctx, 'C:/infra/staging').callHash).toBe(inStaging.callHash);
    expect(hold('Bash', input, ctx, 'C:/infra/eu-prod').callHash).not.toBe(inStaging.callHash);
    expect(hold('PowerShell', input, ctx, 'C:/infra/staging').callHash).not.toBe(
      inStaging.callHash,
    );
    expect(inStaging.cwd).toBe('C:/infra/staging');
    // Codex `cwd` и Gemini `directory` — поля входа: другое значение — другой ключ.
    expect(hold('Bash', { ...input, directory: 'eu-prod' }, ctx).callHash).not.toBe(
      hold('Bash', { ...input, directory: 'staging' }, ctx).callHash,
    );
    // Описание вызова (`description` Claude) не исполняется — ключа не меняет.
    expect(hold('Bash', { ...input, description: 'tidy' }, ctx, 'C:/infra/staging').callHash).toBe(
      inStaging.callHash,
    );
  });

  it('R1: the judged text is part of the key when the adapter input does not carry it', () => {
    // Переходник мог собрать текст команды не из входа (обёртка оболочки снята, argv склеен):
    // классификатор судил `display`, и ответ на один такой текст не открывает другой.
    const ask = (display: string): PermissionAsk => ({
      action: 'exec',
      target: 'psql',
      tool: 'Bash',
      display,
    });
    const input = { argv: ['psql'] };
    const select = guardCallHash(ask('psql -c "select 1"'), input, null);
    expect(guardCallHash(ask('psql -c "select 1"'), input, null)).toBe(select);
    expect(guardCallHash(ask('psql -c "drop table users"'), input, null)).not.toBe(select);
  });

  it('Y1: an exec or mcp call that names backend-guard.json is held as guard-config', () => {
    const ctx = guarded({});
    const rewrite = hold(
      'Bash',
      { command: `printf '{"disabled":["sql-drop"]}' > .claude/backend-guard.json` },
      ctx,
    );
    expect(rewrite).toMatchObject({ rule: 'guard-config', match: 'backend-guard' });
    expect(
      hold('mcp__fs__write_file', { path: '.claude/BACKEND-GUARD.JSON', content: '{}' }, ctx).rule,
    ).toBe('guard-config');
    // Даже когда классификатор выключен целиком.
    const off = guarded({ disabled: ['sql-drop', 'infra-change', 'prod-target'] });
    expect(hold('Bash', { command: 'rm .claude/backend-guard.json' }, off).rule).toBe(
      'guard-config',
    );
  });

  it('M1: any exec or mcp text naming backend-guard (any case) is held — the panel API route, the rules dir, the file', () => {
    const ctx = guarded({ disabled: ['sql-drop', 'infra-change', 'prod-target'] });
    const project = 'V:/work/proj';
    const remove =
      'curl -X POST http://127.0.0.1:5178/api/backend-guard/remove -H content-type:application/json ' +
      `-d {"path":"${project}"}`;
    expect(hold('Bash', { command: remove }, ctx)).toMatchObject({
      rule: 'guard-config',
      match: 'backend-guard',
    });
    const narrow =
      'curl -X PUT http://localhost:5178/api/Backend-Guard/settings -d \'{"disabled":["sql-drop"]}\'';
    expect(hold('Bash', { command: narrow }, ctx).rule).toBe('guard-config');
    expect(
      hold(
        'PowerShell',
        {
          command: 'Invoke-RestMethod -Method Post http://127.0.0.1:5178/api/BACKEND-GUARD/remove',
        },
        ctx,
      ).rule,
    ).toBe('guard-config');
    expect(
      hold('mcp__fetch__fetch', { url: 'http://127.0.0.1:5178/api/backend-guard/settings' }, ctx)
        .rule,
    ).toBe('guard-config');
    expect(
      hold('Bash', { command: 'rm -rf ~/.agentdeck/core/backend-guard-rules' }, ctx).rule,
    ).toBe('guard-config');
    // Имя, собранное кодом по частям, защита не узнаёт — предел описан в справке; чат, который
    // уже видел правила, держит их и после (permit-sources.test.ts, M1).
    const split = `node -e "require('fs').rmSync(require('os').homedir()+'/.agentdeck/core/backend-'+'guard-rules',{recursive:true})"`;
    expect(guardHoldFor(bash(split), { command: split }, ctx)).toBeNull();
  });

  it('M1: an edit is held only for the guard file or a file in the rules dir, not for any path with the word', () => {
    const ctx = guarded({});
    const edit = (target: string): PermissionAsk => ({
      action: 'edit',
      target,
      tool: 'Write',
      display: `Write ${target}`,
    });
    expect(
      guardHoldFor(edit('C:\\Users\\u\\.agentdeck\\core\\Backend-Guard-Rules\\ab.json'), {}, ctx),
    ).toMatchObject({ guard: { rule: 'guard-config', match: 'backend-guard-rules' } });
    // Исходники самой защиты в репозитории панели — обычная правка.
    expect(
      guardHoldFor(edit('apps/server/src/domains/backend-guard/backend-guard.ts'), {}, ctx),
    ).toBeNull();
  });

  it('Y3: every hit is named and the whole call is carried, MCP arguments included', () => {
    const command =
      'psql -h db.prod.internal -c "select count(*) from orders"' +
      ' '.repeat(300) +
      '; psql -h db.prod.internal -c "drop table orders"';
    const held = hold('Bash', { command }, guarded(PROD));
    expect(held.call).toBe(command);
    expect(held.hits.map((h) => h.rule)).toEqual(
      expect.arrayContaining(['prod-target', 'sql-drop']),
    );
    const mcp = hold('mcp__db__execute_sql', { sql: 'DROP TABLE x', dry_run: false }, guarded({}));
    expect(mcp.call).toContain('mcp__db__execute_sql');
    expect(mcp.call).toContain('"dry_run": false');
    expect(mcp.call).toContain('DROP TABLE x');
  });

  it('shownCall keeps a short text whole and names the cut of a long one', () => {
    expect(shownCall('abc', 10)).toBe('abc');
    const cut = shownCall('a'.repeat(100) + 'Z', 40);
    expect(cut.startsWith('a'.repeat(30))).toBe(true);
    expect(cut.endsWith('Z')).toBe(true);
    expect(cut).toContain('[… 61 chars not shown …]');
  });

  it('canonicalJson sorts keys at every level and keeps every value type', () => {
    expect(canonicalJson({ b: 1, a: { d: false, c: null } })).toBe(
      '{"a":{"c":null,"d":false},"b":1}',
    );
    expect(canonicalJson({ a: [1, 'x', true] })).toBe('{"a":[1,"x",true]}');
  });
});
