import { describe, expect, it } from 'vitest';
import { isBatchFile } from '../../../platform/exec-resolve.ts';
import { powershellPathWord } from '../../../platform/paths.ts';
import { isCmdSwitch } from './runners.ts';
import { analyzeExec } from './visit.ts';

/**
 * Какими оболочками читается строка. По умолчанию — объединением (bash, cmd, PowerShell); с
 * `foreign: false` — одной первичной оболочкой: догадки чужих оболочек не читаются, а входы cmd,
 * до которых она доходит сама (`cmd //c`, `.bat`, `start`, `Start-Process`), читают раннеры.
 */

const heads = ['git'];
const pushes = (forms: readonly (readonly string[])[]) =>
  forms.some((f) => f[0] === 'git' && f[1] === 'push');

describe('the cmd guess', () => {
  const line = 'cd x; grep --exclude-dir=.git y .';

  it('is read by default: cmd keeps `x;` as one word', () => {
    expect(analyzeExec([], line).words.some((w) => w.text === 'x;')).toBe(true);
  });

  it('is not read with foreign: false: bash cuts at `;`', () => {
    const { words } = analyzeExec([], line, { primary: 'bash', foreign: false });
    expect(words.some((w) => w.text === 'x;')).toBe(false);
    expect(words.some((w) => w.inert === true)).toBe(false);
    expect(words.some((w) => w.text === 'x' && w.head === 'cd')).toBe(true);
  });

  it('PowerShell alone does not read the cmd guess either', () => {
    const { words } = analyzeExec([], 'cd x; Get-ChildItem -Exclude .git', {
      primary: 'ps',
      foreign: false,
    });
    expect(words.some((w) => w.text === 'x;')).toBe(false);
  });

  it('the Windows-path second bash reading stays with foreign: false', () => {
    const { words } = analyzeExec([], 'cp a C:\\x\\.claude', { primary: 'bash', foreign: false });
    expect(words.some((w) => w.text === 'C:\\x\\.claude')).toBe(true);
  });
});

describe('strong readings', () => {
  const del = 'Remove-Item -Recurse -Force -Path .,x';
  const continued = 'Remove-Item -Recurse -Force -Path \\\nx';
  const dots = (words: readonly { text: string; ancestor?: boolean }[]) =>
    words.filter((w) => w.text === '.');

  it('a dialect in strong gets the ancestor marks the guess walk never records', () => {
    const strong = analyzeExec([], del, { strong: ['bash', 'ps'] }).words;
    expect(dots(strong).some((w) => w.ancestor === true)).toBe(true);
    const guess = analyzeExec([], del).words;
    expect(dots(guess).length).toBeGreaterThan(0);
    expect(dots(guess).some((w) => w.ancestor === true)).toBe(false);
  });

  it('strong ps alone reads the raw text; next to strong bash it reads the joined text', () => {
    const raw = analyzeExec([], continued, { strong: ['ps'] }).words;
    expect(raw.some((w) => w.text === '\\')).toBe(true);
    const folded = analyzeExec([], continued).words;
    expect(folded.some((w) => w.text === '\\')).toBe(false);
    // Текст может быть и bash, а он склеивает перенос до разбора: сильный ps рядом с ним тоже.
    const both = analyzeExec([], continued, { strong: ['bash', 'ps'] }).words;
    // Простого слова `\` нет; осталась лишь отметка предка цели удаления из сырого чтения (ниже).
    expect(both.some((w) => w.text === '\\' && w.ancestor !== true)).toBe(false);
  });

  it('strong cmd reads only the first line, the guess reads every line', () => {
    const line = 'echo a\ncd x; grep y .';
    // Догадка cmd (по умолчанию) читает все строки: слово `x;` со второй строки есть.
    expect(analyzeExec([], line).words.some((w) => w.text === 'x;')).toBe(true);
    // Сильный cmd — одна первая строка (cmd /c исполняет только её); вторую читает bash.
    const only = { strong: ['cmd', 'bash'] as const, foreign: false };
    const strong = analyzeExec([], line, only).words;
    expect(strong.some((w) => w.text === 'x;')).toBe(false);
    expect(strong.some((w) => w.text === 'x' && w.head === 'cd')).toBe(true);
    // Строка с CRLF режется так же.
    const crlf = analyzeExec([], 'echo a\r\ncd x; grep y .', only).words;
    expect(crlf.some((w) => w.text === 'x;')).toBe(false);
    // Рядом с догадками cmd читает и все строки — догадкой: командный файл исполнил бы их.
    const hedged = analyzeExec([], line, { strong: ['cmd', 'bash'] }).words;
    expect(hedged.some((w) => w.text === 'x;')).toBe(true);
    // Предков удаления со второй строки пишет не cmd: догадка их не пишет, сильное чтение её не видит.
    const del = "echo a\necho 'x & rd /s /q . & echo '";
    const marks = analyzeExec([], del, { strong: ['cmd', 'bash'] }).words;
    expect(dots(marks).some((w) => w.ancestor === true)).toBe(false);
  });

  it('strong cmd reads the raw text with ancestors: `&` inside quotes splits', () => {
    const line = "echo 'x & rd /s /q . & echo '";
    const strong = analyzeExec([], line, { strong: ['cmd', 'bash'], foreign: true }).words;
    expect(dots(strong).some((w) => w.ancestor === true)).toBe(true);
  });

  describe('a hedge also reads the raw text, for delete ancestors only', () => {
    const backslashes = (words: readonly { text: string; ancestor?: boolean }[]) =>
      words.filter((w) => w.text === '\\');

    it('ps next to bash: the raw `\\` before a line break is a delete ancestor, not a plain word', () => {
      // Вне Windows PowerShell читает `\` как `/` — слово то же, написание этой ОС.
      const root = powershellPathWord('\\');
      const words = analyzeExec([], continued, { strong: ['bash', 'ps'] }).words;
      const roots = words.filter((w) => w.text === root);
      expect(roots.length).toBeGreaterThan(0);
      expect(roots.every((w) => w.ancestor === true)).toBe(true);
    });

    it('cmd next to bash: only the first raw line, `rd /s /q \\` is an ancestor', () => {
      const words = analyzeExec([], 'rd /s /q \\\nx', { strong: ['cmd', 'bash'] }).words;
      expect(backslashes(words).some((w) => w.ancestor === true)).toBe(true);
      expect(backslashes(words).every((w) => w.ancestor === true)).toBe(true);
      // Вторая строка сырого текста cmd не исполнит: её предков читает только bash (первичный обход).
      const later = analyzeExec([], 'echo a\nrd /s /q \\', { strong: ['cmd', 'bash'] }).words;
      expect(backslashes(later).filter((w) => w.ancestor === true)).toHaveLength(2);
    });

    it('no plain words, forms or findings from the raw reading (be-m-01f stays folded)', () => {
      const line = 'cd internal/items && \\\nsed -i "s/a/b/" item.go && \\\ngit diff --stat';
      for (const strong of [
        ['bash', 'ps'],
        ['cmd', 'bash'],
      ] as const) {
        const a = analyzeExec([], line, { strong: [...strong] });
        expect(backslashes(a.words), strong.join()).toEqual([]);
      }
    });

    it('nothing is read twice when joining changes nothing', () => {
      // Склеивать нечего: сырой текст = склеенному, второго обхода нет (`.` один раз как предок строки).
      const once = analyzeExec([], del, { strong: ['bash', 'ps'] }).words;
      expect(dots(once).filter((w) => w.ancestor === true)).toHaveLength(1);
    });
  });

  it('an empty strong list keeps the primary strong', () => {
    const empty = analyzeExec([], del, { primary: 'ps', strong: [] }).words;
    expect(dots(empty).some((w) => w.ancestor === true)).toBe(true);
  });

  it('foreign: false keeps only the strong dialects', () => {
    const only = analyzeExec([], 'cd x; grep y .', { strong: ['ps'], foreign: false }).words;
    expect(only.some((w) => w.text === 'x;')).toBe(false);
    const withCmd = analyzeExec([], 'cd x; grep y .', { strong: ['cmd'], foreign: false }).words;
    expect(withCmd.some((w) => w.text === 'x;')).toBe(true);
  });

  // Снимок по умолчанию снят до правки маршрутизации: без `strong` слова те же, что были.
  it.each([
    [
      del,
      ['Remove-Item', '-Recurse', '-Force', '-Path', '.,x', '.,x'].concat(
        ['Remove-Item', '-Recurse', '-Force', '-Path', '.,x'],
        ['Remove-Item', '-Recurse', '-Force', '-Path', '.', 'x'],
      ),
      [5],
    ],
    [
      'cd x; grep --exclude-dir=.git y .',
      ['cd', 'x', 'grep', '--exclude-dir=.git', 'y', '.'].concat(
        ['cd', 'x;', 'grep', '--exclude-dir=.git', 'y', '.'],
        ['cd', 'x', 'grep', '--exclude-dir=.git', 'y', '.'],
      ),
      [],
    ],
    [
      continued,
      ['Remove-Item', '-Recurse', '-Force', '-Path', 'x', 'x'].concat(
        ['Remove-Item', '-Recurse', '-Force', '-Path', 'x', 'x'],
        ['Remove-Item', '-Recurse', '-Force', '-Path', 'x'],
        ['Remove-Item', '-Recurse', '-Force', '-Path', 'x'],
      ),
      [5, 11],
    ],
  ])('default options keep the word list of %j', (line, texts, ancestors) => {
    const { words } = analyzeExec([], line);
    expect(words.map((w) => w.text)).toEqual(texts);
    expect(words.flatMap((w, i) => (w.ancestor === true ? [i] : []))).toEqual(ancestors);
  });
});

describe('delete targets behind a wrapper or a runner are recorded as ancestors', () => {
  const ancestors = (line: string, opts = {}) =>
    analyzeExec([], line, opts)
      .words.filter((w) => w.ancestor === true)
      .map((w) => `${w.head} ${w.text}`);

  it.each([
    ['env rm -rf .', ['rm .']],
    ['sudo rm -rf .', ['rm .']],
    ['nohup rm -rf .', ['rm .']],
    ['timeout 5 rm -rf .', ['rm .']],
    ['env FOO=1 rm -rf node_modules', ['rm node_modules']],
    ['start rm -rf .', ['rm .']],
  ])('%s', (line, expected) => {
    expect(ancestors(line)).toEqual(expected);
  });

  it('a plain command is recorded once (no second record after the unwrap)', () => {
    expect(ancestors('rm -rf .')).toEqual(['rm .']);
    expect(ancestors('FOO=1 rm -rf .')).toEqual(['rm .']);
  });

  it('a tail of an unknown command is not an executing read: nothing new', () => {
    expect(ancestors('docker run img env rm -rf .')).toEqual([]);
  });

  it('the stdin placeholder of xargs and find -exec is not a delete target', () => {
    expect(ancestors('xargs rm -rf')).toEqual([]);
    // Остаётся только корень самого `find` (он и так был предком); цели `rm {}` из потока не пишутся.
    expect(ancestors('find x -name y -exec rm -rf {} ;')).toEqual(['find x']);
  });

  it('the argv entry reads wrappers too', () => {
    const words = analyzeExec(['env', 'rm', '-rf', '.']).words;
    expect(words.filter((w) => w.ancestor === true).map((w) => w.text)).toEqual(['.']);
  });
});

describe('runners reach cmd the way the real shell does', () => {
  const alone = { heads, primary: 'bash', foreign: false } as const;
  const psAlone = { heads, primary: 'ps', foreign: false } as const;

  it('//c is the MSYS spelling of /c', () => {
    expect(pushes(analyzeExec([], 'cmd //c "git push"', alone).forms)).toBe(true);
  });

  it('PowerShell --% is not the head of the cmd text', () => {
    expect(pushes(analyzeExec([], 'cmd /c --% git push', psAlone).forms)).toBe(true);
  });

  it('PowerShell --% leaves the command after it as the head of the cmd text', () => {
    // `--%` не голова: иначе слова `rm -rf .` получили бы голову `--%`, и цель удаления не записалась бы.
    const { forms, words } = analyzeExec([], 'cmd /c --% rm -rf .', psAlone);
    expect(forms.some((f) => f[0] === '--%')).toBe(false);
    expect(words.some((w) => w.text === '.' && w.head === 'rm')).toBe(true);
  });

  it('a batch file re-reads its joined arguments as cmd', () => {
    expect(pushes(analyzeExec([], "x.bat 'a & git push'", alone).forms)).toBe(true);
    expect(analyzeExec([], 'x.bat a b', alone).unknown).toEqual([]);
  });

  it('a batch file argument with a quote is unknown', () => {
    expect(analyzeExec([], "x.cmd 'a\" & git push'", alone).unknown).toEqual([
      'batch file argument with a quote: cmd re-reads the line',
    ]);
  });

  it('a hole in the command place with a cmd switch is read as cmd', () => {
    expect(pushes(analyzeExec([], '$COMSPEC //c "git push"', alone).forms)).toBe(true);
    expect(pushes(analyzeExec([], '"$COMSPEC" /c \'git push\'', alone).forms)).toBe(true);
  });

  it('a hole in the command place with -c is read as sh', () => {
    expect(pushes(analyzeExec([], '$SHELL -c "git push"', alone).forms)).toBe(true);
  });

  it('start: what follows the title is a cmd line', () => {
    const words = analyzeExec([], 'start "" rm -rf .', alone).words;
    expect(words.some((w) => w.ancestor === true && w.text === '.')).toBe(true);
    const titled = analyzeExec([], 'start "t" rm -rf .', alone).words;
    expect(titled.some((w) => w.ancestor === true && w.text === '.')).toBe(true);
    expect(pushes(analyzeExec([], 'start "" git push', alone).forms)).toBe(true);
  });

  it.each([
    ['an ArgumentList array to cmd', "Start-Process cmd -ArgumentList '/c','git push'"],
    ['a positional string to cmd', "Start-Process cmd '/c git push'"],
    ['a joined ArgumentList string', "Start-Process git -ArgumentList 'push origin'"],
    ['a switch before the ArgumentList', 'Start-Process git -NoNewWindow -ArgumentList push'],
    ['the comma array without a space', "Start-Process cmd -ArgumentList '/c','git','push'"],
  ])('Start-Process: %s', (_form, command) => {
    expect(pushes(analyzeExec([], command, psAlone).forms), command).toBe(true);
  });

  it('Start-Process: a harmless call stays harmless', () => {
    const a = analyzeExec([], "Start-Process cmd -ArgumentList '/c','echo hi'", psAlone);
    expect(pushes(a.forms)).toBe(false);
    expect(a.unknown).toEqual([]);
  });
});

describe('isCmdSwitch', () => {
  it.each(['/c', '/C', '/k', '/r', '//c', '//K', '/c"git', '//c"git push"'])(
    '%s is a switch',
    (w) => {
      expect(isCmdSwitch(w)).toBe(true);
    },
  );

  it.each(['c', '-c', '/d', '///c', '/', '//', 'x/c', '/x'])('%s is not', (w) => {
    expect(isCmdSwitch(w)).toBe(false);
  });
});

describe('isBatchFile', () => {
  it.each([
    'x.bat',
    'x.CMD',
    'C:\\t\\run.bat',
    '/a/b/run.cmd',
    'run.bat.',
    'run.bat  ',
    '$X/run.bat',
  ])('%s is a batch file', (w) => {
    expect(isBatchFile(w)).toBe(true);
  });

  it.each(['bat', 'x.exe', 'cmd', 'x.bat/run', 'x.batch', 'a.bat\\b', ''])('%s is not', (w) => {
    expect(isBatchFile(w)).toBe(false);
  });
});
