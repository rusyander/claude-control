import { own } from '../../../lib/own.ts';
import { isBatchFile } from '../../../platform/exec-resolve.ts';
import { powershellPathWord } from '../../../platform/paths.ts';
import { parseBash } from './bash.ts';
import type {
  AnalyzeOptions,
  Dialect,
  Env,
  ExecAnalysis,
  ParsedCommand,
  ParsedScript,
  Stdin,
  Visitor,
} from './exec-argv.types.ts';
import { parseCmd, parsePowerShell } from './foreign.ts';
import { visitGit } from './git.ts';
import {
  commandName,
  expandWord,
  hole,
  isOpaque,
  isProcessSubstitution,
  onlyHoles,
} from './marks.ts';
import { cmdInertHead } from './cmd-chain.ts';
import { cmdCompoundBodies } from './cmd-compound.ts';
import { landingWords } from './copy-landing.ts';
import { deleteTargets } from './delete-targets.ts';
import { patternOperands } from './pattern-operands.ts';
import { isCmdSwitch, RUNNERS } from './runners.ts';

/**
 * Обход строки так, как её исполнит оболочка (P28, core-s2 F-01…F-03). Глубина растёт на каждый
 * вложенный скрипт (подстановка, `sh -c`, `eval`…), не на команду; предел глубины, число форм и
 * предохранитель снятия обёрток — запись в `unknown`: судья такое не разрешает (fail-closed).
 */

const MAX_DEPTH = 16;
const MAX_FORMS = 8192;
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;

/** Обёртки: имя → опции, которым значение идёт отдельным словом; `skip` — позиционных до команды. */
const WRAPPERS: Record<string, { valued: readonly string[]; skip?: number }> = {
  env: { valued: ['-u', '--unset', '-C', '--chdir', '-S', '--split-string'] },
  command: { valued: [] },
  builtin: { valued: [] },
  exec: { valued: ['-a'] },
  nohup: { valued: [] },
  setsid: { valued: [] },
  nice: { valued: ['-n', '--adjustment'] },
  time: { valued: ['-f', '--format', '-o', '--output'] },
  timeout: { valued: ['-k', '--kill-after', '-s', '--signal'], skip: 1 },
  stdbuf: { valued: ['-i', '-o', '-e', '--input', '--output', '--error'] },
  ionice: { valued: ['-c', '--class', '-n', '--classdata', '-p', '--pid', '-P', '-u'] },
  chrt: { valued: [], skip: 1 },
  taskset: { valued: [], skip: 1 },
  numactl: {
    valued: [
      '-N',
      '-m',
      '-C',
      '-p',
      '-i',
      '-l',
      '--cpunodebind',
      '--membind',
      '--physcpubind',
      '--interleave',
      '--preferred',
    ],
  },
  prlimit: { valued: ['-p', '--pid'] },
  strace: {
    valued: ['-o', '-e', '-p', '-s', '-u', '-a', '-b', '-E', '-I', '-O', '-S', '-X', '-P'],
  },
  ltrace: { valued: ['-o', '-e', '-p', '-s', '-u', '-a', '-n', '-l', '-x', '-L', '-A', '-D'] },
  valgrind: { valued: [] },
  firejail: { valued: [] },
  bwrap: { valued: [] },
  proot: { valued: ['-r', '-b', '-w', '-q', '-k'] },
  fakeroot: { valued: ['-l', '--lib', '--faked', '-s', '-i'] },
  'xvfb-run': {
    valued: [
      '-n',
      '--server-num',
      '-s',
      '--server-args',
      '-f',
      '--auth-file',
      '-e',
      '--error-file',
      '-p',
      '--xauth-protocol',
      '-w',
      '--wait',
      '-l',
    ],
  },
  'dbus-run-session': { valued: ['--config-file', '--dbus-daemon'] },
  winpty: { valued: [] },
  caffeinate: { valued: ['-t', '-w'] },
  chroot: { valued: ['--userspec', '--groups'], skip: 1 },
  unshare: { valued: ['-S', '--setuid', '-G', '--setgid', '-R', '--root', '-w', '--wd'] },
  nsenter: { valued: ['-t', '--target', '-S', '--setuid', '-G', '--setgid', '-r', '-w'] },
  'systemd-run': {
    valued: [
      '-u',
      '--unit',
      '-p',
      '--property',
      '-E',
      '--setenv',
      '-M',
      '--machine',
      '--description',
      '--slice',
      '--uid',
      '--gid',
      '--working-directory',
    ],
  },
  busybox: { valued: [] },
  toybox: { valued: [] },
  coproc: { valued: [] },
  call: { valued: [] },
  noglob: { valued: [] },
  nocorrect: { valued: [] },
};

/** Слова оболочки перед командой, которые сами ничего не запускают. */
const RESERVED = new Set([
  '!',
  '{',
  '}',
  'if',
  'then',
  'else',
  'elif',
  'do',
  'while',
  'until',
  'time',
]);

const SHELLS = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'ash',
  'mksh',
  'yash',
  'fish',
  'tcsh',
  'csh',
]);

/**
 * Печать и данные: аргументы этих команд не исполняются, поиск команды в словах не нужен.
 * Чего нет здесь и в обёртках, судится и по хвостам: `mywrap --x git push` → `git push`.
 */
const PRINT = new Set([
  'echo',
  'printf',
  'print',
  'grep',
  'egrep',
  'fgrep',
  'findstr',
  'cat',
  'head',
  'tail',
  'wc',
  'ls',
  'dir',
  'test',
  '[',
  '[[',
  'cd',
  'pushd',
  'popd',
  'mkdir',
  'rmdir',
  'rm',
  'cp',
  'mv',
  'touch',
  'ln',
  'chmod',
  'chown',
  'sort',
  'uniq',
  'cut',
  'tr',
  'diff',
  'cmp',
  'stat',
  'du',
  'df',
  'basename',
  'dirname',
  'realpath',
  'readlink',
  'which',
  'whereis',
  'type',
  'file',
  'date',
  'sleep',
  'true',
  'false',
  ':',
  'export',
  'set',
  'unset',
  'local',
  'declare',
  'readonly',
  'typeset',
  'tee',
  'alias',
  'write-host',
  'write-output',
  'get-childitem',
  'get-content',
  'select-string',
  'set-content',
  'add-content',
  'out-file',
  'new-item',
  'remove-item',
  'copy-item',
  'move-item',
  'test-path',
  'set-location',
  'get-location',
  'set-alias',
  'new-alias',
  'sal',
  'git',
  'function',
]);

const CD = new Set(['cd', 'pushd', 'chdir', 'set-location', 'sl']);

type Aliases = ReadonlyMap<string, string>;

function parse(text: string, dialect: Dialect): ParsedScript {
  if (dialect === 'cmd') return parseCmd(text);
  if (dialect === 'ps') return parsePowerShell(text);
  return parseBash(text, dialect);
}

/** Строка оболочки после `-c` или имя файла; без того и другого — скрипт со stdin. */
function shellCall(args: readonly string[]): { script?: string; file?: string; stdin: boolean } {
  let hasC = false;
  let readsStdin = false;
  let i = 0;
  for (; i < args.length; i++) {
    const word = args[i] as string;
    if (word === '--' || word === '-') {
      i++;
      break;
    }
    if (!/^[-+]/.test(word)) break;
    if (word.startsWith('--')) {
      if (word === '--rcfile' || word === '--init-file') i++;
      continue;
    }
    const letters = word.slice(1);
    if (letters.includes('c')) hasC = true;
    if (letters.includes('s')) readsStdin = true;
    if (/[oO]/.test(letters)) i++;
  }
  if (hasC) return { script: args[i] ?? '', stdin: false };
  if (readsStdin || i >= args.length) return { stdin: true };
  return { file: args[i] as string, stdin: false };
}

/** Цель перенаправления, которая файлом не является: копия дескриптора, `/dev/null`. */
const NOT_A_FILE = /^(?:\d+|-|\/dev\/null|nul)$/i;

/** Слово закрывает группу, чьи перенаправления относятся ко всем командам внутри. */
const GROUP_END = new Set(['}', 'done', 'fi', 'esac']);

/**
 * Вывод команды `at` строки читает другая программа: труба после неё (в том числе из группы
 * `{ …; } |`, `( … ) |`), её перенаправление в файл, перенаправление группы, которая её
 * закрывает. Позднюю трубу без группы разбор от трубы группы не отличает — fail-closed.
 */
function outputRead(commands: readonly ParsedCommand[], at: number): boolean {
  const own = commands[at] as ParsedCommand;
  if (own.redirects.some((t) => !NOT_A_FILE.test(t))) return true;
  for (let j = at; j < commands.length; j++) {
    const c = commands[j] as ParsedCommand;
    if (c.pipeOut) return true;
    const closes = c.words.length === 0 || GROUP_END.has(c.words[0] as string);
    if (j > at && closes && c.redirects.some((t) => !NOT_A_FILE.test(t))) return true;
  }
  return false;
}

/**
 * Как чтение судит цели рекурсивного удаления (`ancestor`). `off` — чтение чужой оболочки: cmd и
 * PowerShell не знают heredoc bash и приняли бы его тело (`rm -rf /` как текст файла) за команду —
 * отказ по тексту, которого P04 не допускает. `as-parsed` — чтение bash: маску уже пометил разбор,
 * `'*'` в кавычках — имя файла. `own-globs` — чтение PowerShell или cmd: `*` и `?` раскрывает сама
 * команда (`Remove-Item -Path`, `del`), и в кавычках тоже, поэтому они судятся маской.
 */
type AncestorMode = 'off' | 'as-parsed' | 'own-globs';

function ancestorMode(executing: boolean, dialect: Dialect): AncestorMode {
  if (!executing) return 'off';
  return dialect === 'ps' || dialect === 'cmd' ? 'own-globs' : 'as-parsed';
}

/** Слова команды и цели её перенаправлений — в находки для сверки с путями (`exec-paths.ts`). */
function recordWords(
  acc: ExecAnalysis,
  words: readonly string[],
  redirects: readonly string[],
  read: boolean,
  ancestors: AncestorMode,
  inert: boolean,
): void {
  let i = 0;
  while (i < words.length && ASSIGNMENT.test(words[i] as string)) i++;
  const head = commandName(words[i] ?? '');
  const patterns = patternOperands(head, words, read);
  words.forEach((text, k) =>
    acc.words.push({
      text,
      head,
      prev: words[k - 1] ?? '',
      redirect: false,
      ...(patterns.has(k) ? { pattern: true as const } : {}),
      ...(inert && k >= 1 ? { inert: true as const } : {}),
    }),
  );
  for (const text of redirects) acc.words.push({ text, head, prev: '', redirect: true });
  for (const text of landingWords(head, words, i, patterns)) {
    acc.words.push({ text, head, prev: '', redirect: false, landing: true });
  }
  recordDeleteTargets(acc, head, words, i, ancestors);
}

/** Только цели рекурсивного удаления (`ancestor`): без простых слов, форм и хвостов. */
function recordDeleteTargets(
  acc: ExecAnalysis,
  head: string,
  words: readonly string[],
  at: number,
  ancestors: AncestorMode,
  skip?: string,
): void {
  if (ancestors === 'off') return;
  for (const target of deleteTargets(head, words, at)) {
    if (target === skip) continue;
    const text = ancestors === 'own-globs' ? target.replace(/[*?]+/g, hole()) : target;
    acc.words.push({ text, head, prev: '', redirect: false, ancestor: true });
  }
}

/**
 * Откуда пришёл argv: `words` — слова простой команды, их `recordWords` уже записал под головой до
 * снятия обёрток; `tail` — хвост аргументов неизвестной команды (не исполняется нами, предков не пишет).
 * Без метки (раннер, дыра на месте команды) слова нигде не записаны: цели удаления пишет сам `argv`.
 */
type ArgvOrigin = 'words' | 'tail';

class Walk implements Visitor {
  private capped = false;
  /** Глубина вложения, чей вывод читает другая программа (подстановка, труба, файл). */
  private readers = 0;
  readonly acc: ExecAnalysis;
  private readonly opts: AnalyzeOptions;
  /** Поиск команды в хвостах слов — только в чтении той оболочки, что исполнит строку. */
  private readonly scan: boolean;

  constructor(acc: ExecAnalysis, opts: AnalyzeOptions, scan: boolean) {
    this.acc = acc;
    this.opts = opts;
    this.scan = scan;
  }

  private over(depth: number): boolean {
    if (depth > MAX_DEPTH) {
      this.acc.unknown.push(`nesting deeper than ${MAX_DEPTH}`);
      return true;
    }
    if (this.acc.forms.length > MAX_FORMS) {
      if (!this.capped) this.acc.unknown.push(`more than ${MAX_FORMS} command forms`);
      this.capped = true;
      return true;
    }
    return false;
  }

  stdin(
    stdin: Stdin | undefined,
    dialect: Dialect,
    env: Env,
    aliases: Aliases,
    depth: number,
    who: string,
  ): void {
    if (stdin?.kind === 'text') this.script(stdin.text, dialect, env, aliases, depth + 1);
    else if (stdin?.kind === 'pipe') this.acc.unknown.push(`${who} runs a script from a pipe`);
  }

  script(text: string, dialect: Dialect, env: Env, aliases: Aliases, depth: number): void {
    if (this.over(depth)) return;
    // Строка bash с `\` читается и вторым чтением: путь Windows (`C:\Git\git.exe`) — не escape.
    if (dialect === 'bash' && text.includes('\\'))
      this.script(text, 'lenient', env, aliases, depth);
    const parsed = parse(text, dialect);
    this.acc.unknown.push(...parsed.unknown);
    // Вывод подстановки читает команда, в чьё слово она встала.
    for (const s of parsed.substitutions) {
      this.readers++;
      try {
        this.script(s, dialect, env, aliases, depth + 1);
      } finally {
        this.readers--;
      }
    }
    // Окружение и псевдонимы строки переходят к следующим её командам.
    const scriptEnv = new Map(env);
    const shellAliases = new Map<string, string>();
    parsed.commands.forEach((command, at) => {
      // Вывод читают — и всё, что эта команда исполнит внутри (`sh -c "find …" | xargs rm`).
      const read = this.readers > 0 || outputRead(parsed.commands, at);
      if (read) this.readers++;
      try {
        this.command(command, read, dialect, scriptEnv, shellAliases, aliases, depth);
      } finally {
        if (read) this.readers--;
      }
    });
  }

  /** Одна простая команда строки; `read` — её вывод читает другая программа. */
  private command(
    command: ParsedCommand,
    read: boolean,
    dialect: Dialect,
    scriptEnv: Env,
    shellAliases: Map<string, string>,
    aliases: Aliases,
    depth: number,
  ): void {
    let words = command.words.flatMap((w) => expandWord(w, scriptEnv, this.opts.home));
    let redirects = command.redirects.flatMap((w) => expandWord(w, scriptEnv, this.opts.home));
    // Чтение PowerShell читает как PowerShell: вне Windows `\` у него разделитель пути, и
    // `Remove-Item -Recurse -Force \` стирает `/`. Перенос `\`⏎ из строки bash сюда не доходит —
    // догадки рядом с сильным bash читают склеенный текст (be-m-01f).
    if (dialect === 'ps') {
      words = words.map((w) => powershellPathWord(w));
      redirects = redirects.map((w) => powershellPathWord(w));
    }
    recordWords(
      this.acc,
      words,
      redirects,
      read,
      ancestorMode(this.scan, dialect),
      dialect === 'cmd' && cmdInertHead(words),
    );
    if (words[0] === 'function') words = words.slice(2);
    const first = commandName(words[0] ?? '');
    if (
      first === 'export' ||
      first === 'declare' ||
      first === 'local' ||
      first === 'readonly' ||
      words.every((w) => ASSIGNMENT.test(w))
    ) {
      for (const w of words) {
        const m = ASSIGNMENT.exec(w);
        if (m) scriptEnv.set(m[1] as string, m[2] as string);
      }
      if (words.every((w) => ASSIGNMENT.test(w))) return;
    }
    // Тело `if`/`for` cmd — своя команда: без этого цель `rd /s /q .` за условием не видна.
    if (dialect === 'cmd') {
      for (const body of cmdCompoundBodies(words)) {
        this.script(body, 'cmd', scriptEnv, aliases, depth + 1);
      }
    }
    if (dialect === 'cmd' && first === 'set') {
      const m = ASSIGNMENT.exec(words.slice(1).join(' '));
      if (m) scriptEnv.set((m[1] as string).toUpperCase(), m[2] as string);
      return;
    }
    if (first === 'alias') {
      for (const w of words.slice(1)) {
        const m = /^([^=]+)=(.*)$/s.exec(w);
        if (m) shellAliases.set(m[1] as string, m[2] as string);
      }
      return;
    }
    if (['set-alias', 'new-alias', 'sal', 'nal'].includes(first)) {
      const [name, value] = words.slice(1).filter((w) => !w.startsWith('-'));
      if (name && value) shellAliases.set(name.toLowerCase(), value);
      return;
    }
    if (CD.has(first)) this.cd(words.slice(1));
    const alias = shellAliases.get(dialect === 'ps' ? first : (words[0] ?? ''));
    if (alias !== undefined) {
      const rest = words.slice(1).map((w) => `'${w.replace(/'/g, `'\\''`)}'`);
      this.script(
        [alias, ...rest].join(' '),
        dialect === 'ps' ? 'ps' : 'bash',
        scriptEnv,
        aliases,
        depth + 1,
      );
      return;
    }
    this.argv(words, scriptEnv, aliases, depth, command.stdin, 'words');
  }

  /** Цель `cd`: видимая — в `cwds`, с дырой или `cd -` — каталог не виден. */
  private cd(args: readonly string[]): void {
    const target = args.find((w) => !/^-[LPe@]$/.test(w) && !/^-path$/i.test(w));
    if (target === undefined) {
      if (this.opts.home) this.acc.cwds.push(this.opts.home);
      return;
    }
    if (target === '-' || isOpaque(target)) this.acc.cwdUnknown = true;
    else this.acc.cwds.push(target);
  }

  argv(
    argv: readonly string[],
    inherited: Env,
    aliases: Aliases,
    depth: number,
    stdin?: Stdin,
    origin?: ArgvOrigin,
  ): void {
    if (this.over(depth)) return;
    const unwrapped = this.unwrap(argv, inherited, aliases, depth);
    if (!unwrapped) return;
    const { env } = unwrapped;
    const [head, ...args] = unwrapped.argv as [string, ...string[]];
    const name = commandName(head);
    this.recordUnwrapped(argv, unwrapped.argv, origin);
    if (name === 'git') return visitGit(args, env, aliases, depth, this);
    const dashed = /^git-(.+)$/.exec(name);
    if (dashed) return visitGit([dashed[1] as string, ...args], env, aliases, depth, this);
    this.acc.forms.push([isOpaque(head) ? head : name, ...args]);
    if (SHELLS.has(name)) return this.shell(name, args, env, aliases, depth, stdin);
    if (name === 'eval') return this.script(args.join(' '), 'bash', env, aliases, depth + 1);
    if (name === 'source' || name === '.') {
      if (args[0] !== undefined && (isProcessSubstitution(args[0]) || args[0] === '/dev/stdin')) {
        this.stdin({ kind: 'pipe' }, 'bash', env, aliases, depth, name);
      }
      return;
    }
    if (isBatchFile(head)) this.batch(args, env, aliases, depth);
    const runner = own(RUNNERS, name);
    if (runner) runner(args, env, aliases, depth, stdin, this);
    if (this.scan && !PRINT.has(name)) this.tails(args, env, aliases, depth);
  }

  /**
   * Цели удаления команды, что осталась после снятия обёрток (`env|sudo|nohup|timeout rm -rf .`) или
   * пришла из раннера (`start rm -rf .`, `xargs rm -rf`): `recordWords` видел слова под головой
   * обёртки, и `deleteTargets` их не находил. Пишутся только предки, тем же режимом, что у argv
   * верхнего уровня, и только исполняющим обходом.
   */
  private recordUnwrapped(
    original: readonly string[],
    unwrapped: readonly string[],
    origin?: ArgvOrigin,
  ): void {
    if (!this.scan || origin === 'tail') return;
    if (origin === 'words') {
      // Слова записаны под головой как есть (присваивания в начале `recordWords` пропускает сам):
      // если после снятия осталось столько же слов, обёрток не было и нового нечего писать.
      let skip = 0;
      while (skip < original.length && ASSIGNMENT.test(original[skip] as string)) skip++;
      if (unwrapped.length === original.length - skip) return;
    }
    recordDeleteTargets(
      this.acc,
      commandName(unwrapped[0] ?? ''),
      unwrapped,
      0,
      ancestorMode(true, this.opts.primary === 'ps' ? 'ps' : 'bash'),
      // Слова из stdin (`xargs rm -rf`, `parallel`, `find -exec`) раннер подставляет дырой без метки:
      // судья не видит их так же, как `rm -rf $X`, и ответ у них тот же — иначе обычный конвейер
      // `find … | xargs rm -rf` отказался бы глобом, которого в строке нет.
      hole(),
    );
  }

  /**
   * Командный файл: cmd заново читает строку его аргументов (`x.bat a "&" git push` — `&` в
   * `.bat` разделитель команд). Склейка слов — простая и намеренная, fail-closed: перекодировку
   * кавычек MSYS не моделируем, а слово с `"` cmd разберёт иначе, чем мы склеили, — неизвестно.
   * Только аргументы: сам файл не перечитывается, самовызова нет.
   */
  private batch(args: readonly string[], env: Env, aliases: Aliases, depth: number): void {
    if (args.some((w) => w.includes('"'))) {
      this.acc.unknown.push('batch file argument with a quote: cmd re-reads the line');
      return;
    }
    this.script(args.join(' '), 'cmd', env, aliases, depth + 1);
  }

  private shell(
    name: string,
    args: string[],
    env: Env,
    aliases: Aliases,
    depth: number,
    stdin?: Stdin,
  ): void {
    const call = shellCall(args);
    const dialect: Dialect = 'bash';
    if (call.script !== undefined)
      return this.script(call.script, dialect, env, aliases, depth + 1);
    if (call.stdin) return this.stdin(stdin, dialect, env, aliases, depth, name);
    // Процесс-подстановка или `/dev/stdin` вместо файла — скрипт, которого не видно.
    if (
      call.file !== undefined &&
      (isProcessSubstitution(call.file) || call.file === '/dev/stdin')
    ) {
      this.stdin(
        call.file === '/dev/stdin' ? stdin : { kind: 'pipe' },
        dialect,
        env,
        aliases,
        depth,
        name,
      );
    }
  }

  /** Хвосты аргументов неизвестной команды, которые начинаются с команды: та может их исполнить. */
  private tails(args: readonly string[], env: Env, aliases: Aliases, depth: number): void {
    const heads = this.opts.heads ?? [];
    for (let j = 0; j < args.length; j++) {
      const n = commandName(args[j] as string);
      const runs =
        n === 'git' ||
        n.startsWith('git-') ||
        heads.includes(n) ||
        SHELLS.has(n) ||
        own(WRAPPERS, n) !== undefined ||
        (own(RUNNERS, n) !== undefined && !['find', 'rg', 'start'].includes(n)) ||
        n === 'eval';
      if (runs) this.argv(args.slice(j), env, aliases, depth, undefined, 'tail');
    }
  }

  /** Снимает присваивания (в окружение), зарезервированные слова и обёртки. */
  private unwrap(
    argv: readonly string[],
    inherited: Env,
    aliases: Aliases,
    depth: number,
  ): { argv: string[]; env: Env } | null {
    const env = new Map(inherited);
    let rest = [...argv];
    for (let guard = 0; guard < 64; guard++) {
      for (let m = ASSIGNMENT.exec(rest[0] ?? ''); m; m = ASSIGNMENT.exec(rest[0] ?? '')) {
        env.set(m[1] as string, m[2] as string);
        rest = rest.slice(1);
      }
      if (!rest.length) return null;
      // Слово из одних дыр на месте команды может оказаться пустым: команда — следующее слово.
      if (onlyHoles(rest[0] as string) && rest.length > 1) {
        const tail = rest.slice(1);
        this.argv(tail, env, aliases, depth);
        // Дыра на месте команды — `$COMSPEC`, `$SHELL`: ключ cmd или `-c` в хвосте значит, что
        // следом строка оболочки; читается как `cmd …` и `sh …` (всё, что неизвестно, — fail-closed).
        if (tail.some(isCmdSwitch)) this.argv(['cmd', ...tail], env, aliases, depth);
        if (tail.includes('-c')) this.argv(['sh', ...tail], env, aliases, depth);
      }
      const name = commandName(rest[0] as string);
      if (RESERVED.has(name)) {
        rest = rest.slice(1);
        continue;
      }
      const wrapper = own(WRAPPERS, name);
      if (!wrapper) return { argv: rest, env };
      // `command -v git push` только печатает путь — это не вызов git.
      if (name === 'command' && (rest[1] === '-v' || rest[1] === '-V')) return { argv: rest, env };
      let i = 1;
      while (i < rest.length) {
        const word = rest[i] as string;
        if (word === '--') {
          i++;
          break;
        }
        if (word === '-' && name === 'env') {
          i++;
          continue;
        }
        if (!word.startsWith('-') || word === '-') break;
        const [flag, inline] = word.startsWith('--') ? word.split(/=(.*)/s, 2) : [word, undefined];
        const takesValue = wrapper.valued.includes(flag as string);
        const value = takesValue && inline === undefined ? rest[i + 1] : inline;
        if (name === 'env' && (flag === '-S' || flag === '--split-string') && value !== undefined) {
          // `env -S "git push"` делит строку на слова сам.
          const after = rest.slice(i + (inline === undefined ? 2 : 1));
          const split = parseBash(value).chains[0] ?? [];
          rest = ['env', ...split, ...after];
          i = 1;
          continue;
        }
        i += takesValue && inline === undefined ? 2 : 1;
      }
      i += Math.min(wrapper.skip ?? 0, Math.max(0, rest.length - i - 1));
      rest = rest.slice(i);
    }
    this.acc.unknown.push('more than 64 wrappers');
    return null;
  }
}

/**
 * Разбор вызова: типизированный argv первой команды плюс вся строка оболочки (`display`
 * переходника). Строка читается так, как её прочтёт любая оболочка, которая могла её получить:
 * bash, bash с путями Windows (если в строке есть `\`), cmd и PowerShell — судья берёт объединение.
 * `strong` — оболочки, читаемые в полную силу (первичный обход: хвосты и предки удаления); остальные
 * читаются догадкой. `foreign: false` — догадок нет, только сильные (по умолчанию одна `primary`),
 * с тем же вторым чтением bash. Входы cmd, до которых оболочка доходит сама (`cmd //c`, `.bat`),
 * читают раннеры.
 */
export function analyzeExec(
  argv: readonly string[],
  script?: string,
  opts: AnalyzeOptions = {},
): ExecAnalysis {
  const acc: ExecAnalysis = {
    forms: argv.length ? [[...argv]] : [],
    hazards: [],
    unknown: [],
    words: [],
    cwds: [],
    cwdUnknown: false,
  };
  const primary = new Walk(acc, opts, true);
  if (argv.length) {
    // Труб и подстановок у argv нет: строку с ними судит её же разбор ниже.
    recordWords(
      acc,
      argv,
      [],
      false,
      ancestorMode(true, opts.primary === 'ps' ? 'ps' : 'bash'),
      false,
    );
    primary.argv(argv, new Map(), new Map(), 0, undefined, 'words');
  }
  if (!script) return acc;
  // Сильные чтения (`strong`): оболочки, что могли получить строку, читаются первичным обходом —
  // с хвостами и предками. Без поля сильна одна первичная оболочка (как и было).
  // Пустой `strong` — как его отсутствие: без сильного чтения не было бы ни хвостов, ни предков удаления.
  const strong = new Set<ReadingDialect>(
    opts.strong?.length ? opts.strong : [opts.primary === 'ps' ? 'ps' : 'bash'],
  );
  // Оболочку строки доказал переходник: чужие чтения только выдумали бы слова (`'a, b'` под cmd).
  // Второе чтение bash (путь Windows с `\`) идёт внутри самого скрипта и остаётся.
  const guess = opts.foreign === false ? null : new Walk(acc, opts, false);
  // Строку исполнит bash, а он склеивает перенос (`\` словом вплотную перед переводом строки) до
  // всякого разбора. Чтения cmd и PowerShell без склейки видели бы слово `\` — корень диска, предок
  // дома ядра: настоящий прогон be-m-01f, шаг остановлен отказом за `cd … && \` в две строки.
  // Текст, который может быть и bash, склеивается до всякого разбора: сильное чтение cmd или
  // PowerShell рядом с сильным bash видит склеенный текст (иначе `\` перед переводом строки —
  // корень диска, та же ошибка be-m-01f). Сырым оно читается, только когда bash строку получить не
  // мог. Сильное чтение bash склеивает само.
  const joined = strong.has('bash') ? script.replace(BASH_CONTINUATION, '$1') : script;
  for (const dialect of READING_ORDER) {
    const text = dialect === 'bash' ? script : joined;
    if (!strong.has(dialect)) {
      guess?.script(text, dialect, new Map(), new Map(), 0);
      continue;
    }
    // Измерено на Windows 11 (`cmd.exe /d /s /c`, LF и CRLF, дословные и взятые в кавычки аргументы,
    // `spawnSync(cmd, { shell: true })`): `cmd /c` исполняет только первую строку, остальные
    // отбрасывает. Сильное чтение cmd читает ту же первую строку; следующие строки читает сильный
    // bash (он есть в каждом списке, где назван cmd) и, как прежде, догадка cmd — на случай, если
    // CLI исполнит строку не через `/c`, а командным файлом, где идут все строки.
    if (dialect === 'cmd') guess?.script(text, dialect, new Map(), new Map(), 0);
    primary.script(dialect === 'cmd' ? firstLine(text) : text, dialect, new Map(), new Map(), 0);
    if (dialect !== 'bash' && strong.has('bash')) {
      // Осторожное чтение: PowerShell или cmd лишь могли получить строку, bash — тоже, поэтому слова
      // читаются по склеенному тексту (be-m-01f). Но если строку получил он, `\` перед переводом
      // строки — корень диска, и `rd /s /q \`⏎`x` стирает его: склейка bash этого не отменяет. Сырой
      // текст читается ещё раз, но пишет ТОЛЬКО предков целей удаления: простые слова вернули бы
      // be-m-01f, формы, хвосты и находки — лишние отказы. cmd читает первую строку (`cmd /c`).
      const read = dialect === 'cmd' ? firstLine(text) : text;
      const rawText = dialect === 'cmd' ? firstLine(script) : script;
      if (rawText !== read) {
        const raw = new Walk(emptyAnalysis(), opts, true);
        raw.script(rawText, dialect, new Map(), new Map(), 0);
        acc.words.push(...raw.acc.words.filter((w) => w.ancestor === true));
      }
    }
  }
  return acc;
}

function emptyAnalysis(): ExecAnalysis {
  return { forms: [], hazards: [], unknown: [], words: [], cwds: [], cwdUnknown: false };
}

/** Текст до первого перевода строки (CR или LF): всё, что исполнит cmd. */
function firstLine(text: string): string {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n' || text[i] === '\r') return text.slice(0, i);
  }
  return text;
}

type ReadingDialect = 'bash' | 'cmd' | 'ps';
const READING_ORDER: readonly ReadingDialect[] = ['bash', 'cmd', 'ps'];

const BASH_CONTINUATION = /(^|[ \t])\\\r?\n/g;
