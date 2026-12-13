import {
  existsSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { builtinKitDir } from './service.ts';

/**
 * Уборка `.agent/` набора при старте сессии. Две защиты, пришедшие из глобального двойника:
 * запись tmp/, которую ещё называют PROGRESS.md или TASKS.md, — живая работа (план, отчёт
 * приостановленного агента), её семидневная чистка не трогает; ссылка (на Windows — junction)
 * считается сама собой: её цель не обходится и не стареет — песочница со ссылкой на node_modules
 * целого репозитория иначе заставляла каждый старт сессии обходить сотни тысяч записей.
 *
 * @covers assets/kit/agentdeck-kit/hooks/lib/doc-hygiene-autoclean.mjs
 */

const root = mkdtempSync(join(tmpdir(), 'kit-autoclean-'));
// Хранилище политики и ежедневная ревизия — мимо настоящего состояния пользователя.
process.env.AGENTDECK_KIT_DOC_POLICY_STORE = join(root, 'policy.json');
process.env.AGENTDECK_KIT_DOC_REVIEW = '0';
afterAll(() => {
  delete process.env.AGENTDECK_KIT_DOC_POLICY_STORE;
  delete process.env.AGENTDECK_KIT_DOC_REVIEW;
  rmSync(root, { recursive: true, force: true });
});

const clean = (
  (await import(
    pathToFileURL(join(builtinKitDir(), 'hooks', 'lib', 'doc-hygiene-autoclean.mjs')).href
  )) as { default: (input: Record<string, unknown>) => string | null }
).default;

const old = new Date(Date.now() - 30 * 864e5);
const project = (name: string, files: Record<string, string>): string => {
  const dir = join(root, name);
  mkdirSync(join(dir, '.agent', 'tmp'), { recursive: true });
  for (const [rel, text] of Object.entries(files)) writeFileSync(join(dir, rel), text, 'utf8');
  return dir;
};

describe('doc-hygiene-autoclean: чистка tmp/', () => {
  it('запись, названная в PROGRESS.md или TASKS.md, переживает срок; безымянная того же возраста уходит', () => {
    const dir = project('pinned', {
      '.agent/PROGRESS.md': '- план `.agent/tmp/plan-x.md`; отчёты .agent/tmp/runs/ §PAUSED\n',
      'TASKS.md': '- [ ] задача — план `.agent/tmp/ledger-only.md`\n',
    });
    const tmp = join(dir, '.agent', 'tmp');
    mkdirSync(join(tmp, 'runs'));
    for (const rel of ['plan-x.md', 'ledger-only.md', 'plan-x.md.bak', 'stray.md', 'runs/r.md']) {
      writeFileSync(join(tmp, rel), 'x', 'utf8');
      utimesSync(join(tmp, rel), old, old);
    }
    utimesSync(join(tmp, 'runs'), old, old);

    clean({ cwd: dir });

    expect(existsSync(join(tmp, 'plan-x.md'))).toBe(true);
    expect(existsSync(join(tmp, 'runs', 'r.md'))).toBe(true);
    expect(existsSync(join(tmp, 'ledger-only.md'))).toBe(true);
    expect(existsSync(join(tmp, 'stray.md'))).toBe(false);
    // Имя, которое лишь продолжает названное, не защищено (без совпадения по префиксу).
    expect(existsSync(join(tmp, 'plan-x.md.bak'))).toBe(false);
  });

  it('старая запись со старой ссылкой на свежее содержимое уходит; цель ссылки цела', () => {
    const dir = project('linked', {});
    const target = join(root, 'link-target');
    mkdirSync(join(target, 'deep'), { recursive: true });
    writeFileSync(join(target, 'deep', 'fresh.txt'), 'fresh', 'utf8');
    // Цель весит мегабайты: учёт освобождённого через ссылку назвал бы чужие байты своими.
    writeFileSync(join(target, 'deep', 'big.bin'), Buffer.alloc(3 * 1048576));
    const sandbox = join(dir, '.agent', 'tmp', 'review-sandbox');
    mkdirSync(sandbox);
    const link = join(sandbox, 'node_modules');
    symlinkSync(target, link, 'junction');
    lutimesSync(link, old, old);
    utimesSync(sandbox, old, old);

    const out = clean({ cwd: dir });

    expect(existsSync(sandbox)).toBe(false);
    expect(existsSync(join(target, 'deep', 'fresh.txt'))).toBe(true);
    expect(out ?? '').not.toMatch(/freed/);
  });
});
