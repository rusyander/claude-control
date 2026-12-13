import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { builtinKitDir } from './service.ts';

/**
 * Журнал задач набора (`hooks/lib/task-ledger.mjs` `ledgerOf`): корневой TASKS.md, который git
 * отслеживает, — документ из коммитов; незакоммиченные отметки в нём ломают `git pull` человека.
 * Поэтому журнал уходит в `.agent/TASKS.md`, а неотслеживаемый корневой файл остаётся журналом.
 */

const KIT = process.env.AGENTDECK_KIT_UNDER_TEST || builtinKitDir();
const lib = (await import(pathToFileURL(join(KIT, 'hooks', 'lib', 'task-ledger.mjs')).href)) as {
  ledgerOf: (dir: string) => { path: string; rootBanned: boolean };
};

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function repo(tracked: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-kit-'));
  dirs.push(dir);
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: dir, stdio: 'ignore', windowsHide: true });
  git('init', '-q');
  writeFileSync(join(dir, 'TASKS.md'), '## task\n- [ ] item\n');
  if (tracked) {
    git('add', 'TASKS.md');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'tasks');
  }
  return dir;
}

describe('kit task ledger: where the ledger lives', () => {
  it('a root TASKS.md tracked by git is banned, the ledger goes to .agent/TASKS.md', () => {
    const dir = repo(true);
    expect(lib.ledgerOf(dir)).toEqual({ path: join(dir, '.agent', 'TASKS.md'), rootBanned: true });
  });

  it('an untracked root TASKS.md stays the ledger', () => {
    const dir = repo(false);
    expect(lib.ledgerOf(dir)).toEqual({ path: join(dir, 'TASKS.md'), rootBanned: false });
  });

  it('a folder outside git with a root TASKS.md keeps it as the ledger', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ledger-kit-plain-'));
    dirs.push(dir);
    mkdirSync(join(dir, '.agent'));
    writeFileSync(join(dir, 'TASKS.md'), '- [ ] item\n');
    expect(lib.ledgerOf(dir)).toEqual({ path: join(dir, 'TASKS.md'), rootBanned: false });
  });
});
