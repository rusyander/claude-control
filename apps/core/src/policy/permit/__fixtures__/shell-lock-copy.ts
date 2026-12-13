import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mapClaudePermission } from '../../../adapters/claude/permission.ts';
import { mapQwenPermission } from '../../../adapters/qwen/permission.ts';
import { shortNameRoot } from '../../../platform/__fixtures__/short-name-root.ts';
import { homeDir } from '../../../platform/os-kind.ts';
import { decidePermit } from '../permit.ts';
import type { PermitContext, PermitDecision } from '../permit.types.ts';

/**
 * Копия для проверок замка записи оболочки: временный каталог с `.claude/settings.local.json`,
 * `.git/hooks`, `.qwen` и вложенным репозиторием `vendor/lib/.git/hooks`; `deny.editPaths` —
 * `.git` и `.qwen` копии, как у оверлея сеанса. `bash`/`ps` идут настоящей дорогой: сырой вызов
 * инструмента → переходник Claude → судья. `system` — запрос от CLI, чья оболочка не доказана
 * (Qwen): судья читает строку как любую оболочку.
 */
export interface ShellLockCopy {
  root: string;
  ctx: PermitContext;
  bash: (command: string, c?: PermitContext) => PermitDecision;
  ps: (command: string) => PermitDecision;
  system: (command: string, c?: PermitContext) => PermitDecision;
  remove: () => void;
}

export function shellLockCopy(prefix: string, base?: string): ShellLockCopy {
  // Windows: под корнем, где есть имена 8.3, — temp прогона бывает на томе без 8.3 (ReFS).
  // `base` — явный корень копии (копия на другом диске, чем cwd процесса): имена 8.3 тогда не нужны.
  const isWin = process.platform === 'win32';
  const root = mkdtempSync(join(base ?? (isWin ? shortNameRoot() : tmpdir()), prefix));
  const gitDir = join(root, '.git');
  const qwenDir = join(root, '.qwen');
  mkdirSync(join(root, '.claude'));
  writeFileSync(join(root, '.claude', 'settings.local.json'), '{}');
  mkdirSync(join(gitDir, 'hooks'), { recursive: true });
  mkdirSync(qwenDir);
  mkdirSync(join(root, 'vendor', 'lib', '.git', 'hooks'), { recursive: true });
  const ctx: PermitContext = {
    copyRoot: root,
    ownedPaths: [],
    deny: {
      paths: [],
      commands: [['git', 'push']],
      mcpTools: [],
      tools: [],
      editPaths: [gitDir, qwenDir],
    },
    platformPaths: [join(homeDir(), '.agentdeck-core-shell-lock-test')],
    endpointSources: [],
    grantRequired: [],
    grants: [],
  };
  return {
    root,
    ctx,
    bash: (command, c = ctx) =>
      decidePermit(mapClaudePermission({ tool: 'Bash', input: { command } }), c, 'work'),
    ps: (command) =>
      decidePermit(mapClaudePermission({ tool: 'PowerShell', input: { command } }), ctx, 'work'),
    system: (command, c = ctx) =>
      // Платформа названа явно: на Windows Qwen называет `[cmd,bash]`, а здесь нужен запрос без
      // названной оболочки (читается объединением) на любой машине.
      decidePermit(
        mapQwenPermission({ tool: 'run_shell_command', input: { command } }, 'linux'),
        c,
        'work',
      ),
    remove: () => rmSync(root, { recursive: true, force: true }),
  };
}
