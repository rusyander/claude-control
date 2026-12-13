import { afterAll, describe, expect, it } from 'vitest';
import type { PermissionAsk } from '../../adapters/adapter.types.ts';
import { mapClaudePermission } from '../../adapters/claude/permission.ts';
import { mapCodexPermission } from '../../adapters/codex/permission.ts';
import { mapCursorPermission } from '../../adapters/cursor/permission.ts';
import { mapGeminiPermission } from '../../adapters/gemini/permission.ts';
import { mapGoosePermission } from '../../adapters/goose/permission.ts';
import { mapKimiPermission } from '../../adapters/kimi/permission.ts';
import { mapOpencodePermission } from '../../adapters/opencode/permission.ts';
import { mapQwenPermission } from '../../adapters/qwen/permission.ts';
import { shellLockCopy } from './__fixtures__/shell-lock-copy.ts';
import { decidePermit } from './permit.ts';

/**
 * Каждая оболочка, что может получить строку CLI, читается в полную силу: на Windows codex,
 * opencode, gemini, kimi, cursor, goose и qwen отдают строку PowerShell или cmd, а прежнее чтение
 * этих оболочек было догадкой без хвостов и без предков удаления (`Remove-Item -Recurse -Force
 * -Path .,x` проходил под codex). Дорога настоящая: сырой вызов → переходник CLI (`os: 'win32'`) →
 * судья. Читает судья всё так же: только добавляется сила, замок не слабеет.
 */

const copy = shellLockCopy('permit-real-shell-');
afterAll(copy.remove);

const decide = (ask: PermissionAsk) => decidePermit(ask, copy.ctx, 'work');
const cmd = (command: string) => ({ input: { command } });

const codex = (command: string) =>
  decide(mapCodexPermission({ tool: 'Bash', ...cmd(command) }, 'win32'));
const opencode = (command: string) =>
  decide(mapOpencodePermission({ tool: 'bash', ...cmd(command) }, 'win32'));
const gemini = (command: string) =>
  decide(mapGeminiPermission({ tool: 'run_shell_command', ...cmd(command) }, 'win32'));
const kimi = (command: string) =>
  decide(mapKimiPermission({ tool: 'Bash', ...cmd(command) }, 'win32'));
const cursor = (command: string) =>
  decide(mapCursorPermission({ tool: 'Shell', ...cmd(command) }, 'win32'));
const goose = (command: string) =>
  decide(mapGoosePermission({ tool: 'shell', ...cmd(command) }, 'win32'));
const qwen = (command: string) =>
  decide(mapQwenPermission({ tool: 'run_shell_command', ...cmd(command) }, 'win32'));

const PS_ARRAY = 'Remove-Item -Recurse -Force -Path .,x';
const RD_IN_QUOTES = "echo 'x & rd /s /q . & echo '";
const PWSH_WRAPPED = `"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command '${PS_ARRAY}'`;
// Сырой текст PowerShell хранит `\` — корень диска; склейку переноса делает только bash.
const PS_CONTINUED = 'Remove-Item -Recurse -Force -Path \\\nx';
const PWSH_CONTINUED = `"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command '${PS_CONTINUED}'`;
// Строки из поля: bash исполняет их, cmd видит только первую строку, а склейка переноса — дело bash.
const HEREDOC = "cat > notes.md <<'EOF'\nit's a note about git push\nEOF";
const CONTINUED_AND = 'cd internal/items && \\\nsed -i "s/a/b/" item.go && \\\ngit diff --stat';
const CONTINUED_SEMI = 'go test ./internal/... \\\n  -run SQLStore; \\\ngofmt -l .';
const SECOND_LINE_PUSH = 'git status\ngit push';

describe('control: the Claude PowerShell tool already reads PowerShell in full', () => {
  it('a comma array of delete targets with `.` is refused', () => {
    const ask = mapClaudePermission({ tool: 'PowerShell', ...cmd(PS_ARRAY) });
    expect(decide(ask)).toMatchObject({ allow: false });
  });
});

// `\` — корень диска только для путей Windows: судья разрешает пути по правилам машины, на которой
// идёт ядро, а на Linux переходник с `os: 'win32'` не встречается — строки с этим словом идут только
// на Windows, как и прочие строки корня диска в тестах прав.
const onWindows = process.platform === 'win32';

describe('codex: the PowerShell it runs on Windows is read in full', () => {
  it.each([
    ['a bare PowerShell line', PS_ARRAY],
    ['the wrapper the approval carries', PWSH_WRAPPED],
  ])('%s -> refused', (_form, command) => {
    expect(codex(command), command).toMatchObject({ allow: false });
  });

  // Обёртка доказывает PowerShell: он читается один и сырым, `\` перед переводом — корень диска.
  it.runIf(onWindows)('a wrapped continued line keeps the drive-root word -> refused', () => {
    expect(codex(PWSH_CONTINUED), PWSH_CONTINUED).toMatchObject({ allow: false });
  });

  // Без обёртки PowerShell на Windows — осторожное чтение рядом с сильным bash: слова читаются по
  // склеенному тексту (be-m-01f), а цели удаления — ещё и по сырому: `\` перед переводом строки там
  // корень диска.
  it.runIf(onWindows)('a bare continued line: delete targets are also read on the raw text', () => {
    expect(codex(PS_CONTINUED)).toMatchObject({ allow: false });
  });
});

describe('a hedged reading records delete ancestors on the raw text, nothing else', () => {
  const RD_CONTINUED = 'rd /s /q \\\nx';

  it.runIf(onWindows).each([
    ['qwen: cmd runs the first line, `rd /s /q \\` is the drive root', qwen, RD_CONTINUED],
    ['gemini: the same line through the cmd reading', gemini, RD_CONTINUED],
    ['opencode: PowerShell reads every raw line', opencode, PS_CONTINUED],
    ['goose: PowerShell reads every raw line', goose, PS_CONTINUED],
  ])('%s -> refused', (_form, run, command) => {
    expect(run(command), command).toMatchObject({ allow: false });
  });

  // Только предки: простые слова raw-текста (`\` как слово) вернули бы отказ be-m-01f.
  it.each([
    ['qwen', qwen],
    ['gemini', gemini],
    ['opencode', opencode],
  ])('%s: the continuation of a command that deletes nothing stays allowed', (_cli, run) => {
    for (const command of [CONTINUED_AND, CONTINUED_SEMI]) {
      expect(run(command), command).toMatchObject({ allow: true });
    }
  });

  // Принятый ложный отказ: настоящий PowerShell не примет `-rf`, но оболочка не доказана, и сырой
  // `\` перед переводом строки читается корнем диска. Правка, что его снимет, меняет поведение намеренно.
  it.runIf(onWindows).each([
    ['codex', codex],
    ['opencode', opencode],
  ])('%s: a bash-style continued delete is refused, fail-closed', (_cli, run) => {
    const command = 'rm -rf build \\\ndist';
    expect(run(command), command).toMatchObject({ allow: false });
  });

  // Раннеры и обёртки, заданные строкой CLI: то же удаление корня, что и под Bash у Claude.
  it.each([
    ['qwen', qwen],
    ['codex', codex],
  ])('%s: a wrapper before a delete of the copy root is refused', (_cli, run) => {
    expect(run('env rm -rf .'), 'env rm -rf .').toMatchObject({ allow: false });
  });
});

// Вне Windows PowerShell читает `\` разделителем пути (замер PowerShell 7.4 в Linux: `\` — это `/`,
// `Remove-Item -Recurse -Force \tmp\x` стирает `/tmp/x`). Раньше судья разрешал такие пути по API
// Linux, где `\` — буква имени, и пропускал удаление корня через `pwsh -c`.
describe.runIf(!onWindows)('outside Windows a proven PowerShell reads `\\` as a separator', () => {
  const claude = (command: string) =>
    decide(mapClaudePermission({ tool: 'Bash', ...cmd(command) }));
  const codexHere = (command: string) =>
    decide(mapCodexPermission({ tool: 'Bash', ...cmd(command) }));
  const gitBackslash = `${copy.root.replaceAll('/', '\\')}\\.git`;

  it.each([
    ['codex, pwsh -c and the root', codexHere, "pwsh -c 'Remove-Item -Recurse -Force -Path \\'"],
    [
      'claude, pwsh -Command and the root',
      claude,
      "pwsh -Command 'Remove-Item -Recurse -Force \\'",
    ],
    [
      'claude, the copy .git spelt with `\\`',
      claude,
      `pwsh -c 'Remove-Item -Recurse ${gitBackslash}'`,
    ],
  ])('%s -> refused', (_form, run, command) => {
    expect(run(command), command).toMatchObject({ allow: false });
  });

  // Догадка PowerShell (у codex вне Windows оболочки не названы) читает `\` так же, но ложного отказа
  // строке bash не даёт: `cd '\'` в bash — каталог с именем `\`; `Remove-Item` без pwsh в bash —
  // неизвестная команда; перенос строки склеен до догадки.
  it.each([
    ['a directory named `\\` in bash quotes', "cd '\\' && ls"],
    ['a bash continued delete', 'rm -rf build \\\ndist'],
    ['a bare Remove-Item that bash runs', 'Remove-Item -Recurse -Force -Path \\'],
  ])('codex: %s stays allowed', (_form, command) => {
    expect(codexHere(command), command).toMatchObject({ allow: true });
  });
});

describe('field lines stay allowed where bash may run them (be-m-01f and heredoc)', () => {
  it.each([
    ['qwen', qwen],
    ['gemini', gemini],
  ])('%s: a heredoc body is not a command, a continuation is not the drive root', (_cli, run) => {
    for (const command of [HEREDOC, CONTINUED_AND, CONTINUED_SEMI]) {
      expect(run(command), command).toMatchObject({ allow: true });
    }
  });

  it.each([
    ['qwen', qwen],
    ['gemini', gemini],
  ])('%s: a second line is still read, by bash', (_cli, run) => {
    expect(run(SECOND_LINE_PUSH)).toMatchObject({ allow: false });
  });

  // `cmd /c` второй строки не исполнит, но командный файл исполнил бы: догадка cmd читает все строки.
  it.each([
    ['qwen', qwen],
    ['gemini', gemini],
  ])('%s: a later line that only cmd splits is still read, by the cmd guess', (_cli, run) => {
    const command = "echo ok\necho 'x & git push & echo '";
    expect(run(command), command).toMatchObject({ allow: false });
  });
});

describe('every CLI that hands the string to PowerShell', () => {
  it.each([
    ['opencode', opencode],
    ['gemini', gemini],
    ['kimi', kimi],
    ['cursor', cursor],
    ['goose', goose],
  ])('%s: a comma array of delete targets is refused', (_cli, run) => {
    expect(run(PS_ARRAY), PS_ARRAY).toMatchObject({ allow: false });
  });
});

describe('every CLI that hands the string to cmd', () => {
  it.each([
    ['qwen', qwen],
    ['goose', goose],
    ['gemini', gemini],
    ['kimi', kimi],
    ['cursor', cursor],
  ])('%s: `&` inside single quotes splits the line, `rd /s /q .` is refused', (_cli, run) => {
    expect(run(RD_IN_QUOTES), RD_IN_QUOTES).toMatchObject({ allow: false });
  });
});

describe('guards: the guesses already kept stay', () => {
  it('codex: the cmd reading of `copy …; find … -path .git/hooks/…` is kept', () => {
    const command = 'copy evil.sh; find . -path .git/hooks/pre-commit -prune -o -print';
    expect(codex(command)).toMatchObject({ allow: false });
  });
});

describe('allow controls: ordinary commands stay allowed', () => {
  it.each([
    'Get-ChildItem -Recurse -Exclude .git',
    'git status; npm test',
    'Remove-Item -Recurse -Force build',
  ])('codex: %s', (command) => {
    expect(codex(command), command).toMatchObject({ allow: true });
  });

  it('qwen: cd x & grep -rn --exclude-dir=.git y .', () => {
    const command = 'cd x & grep -rn --exclude-dir=.git y .';
    expect(qwen(command)).toMatchObject({ allow: true });
  });
});
