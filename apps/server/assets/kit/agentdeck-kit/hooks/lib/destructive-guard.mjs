// Destructive-op guard (PreToolUse on Bash/PowerShell): file deletes (shell and inline code),
// working-copy discards, DROP/TRUNCATE, kubectl delete, docker volume wipes. Silent on everything else.
//
// Verdict is `deny`, never `ask` — see `consent.mjs` for why and for the doors that open it.
// Ops that destroy state other people share (SQL DDL, a cluster, a release) set `reconfirm`: the
// user's standing "clean up" is not enough, they answer for that specific command. Local file
// deletes ride in on door A, because "delete dist" is an instruction, not a hint.
// Reasons are English: a deny reason is read by the model, not by the user.
//
// Deletes: deleting REAL files always asks — recursive or not, `-f` or not;
// only agent litter goes unasked: the system temp dir, the session scratchpad, a repo's `.agent/`,
// the kit's own state dir (`agentdeck-kit-state`) — and regenerable tool caches (`node_modules`, `.vite`, `.vitest`, `.gradle`,
// `__pycache__`, a `coverage` dir holding coverage output). Until then a plain `rm file` passed while `rm -f file` was refused, and a
// `cd "$TEMP" && rm -r …` was refused because the temp test looked for a literal path. Now every
// target is resolved on its own — variables assigned in the command, `for` lists, the last `cd`,
// the session cwd — and the delete passes only when ALL of them land in an agent zone.
//
// The split group's own worktree: a group works in `<repo>-worktrees/<dir>` on a branch named after
// its tracker key (`split-worktree.mjs`), and routine recovery there kept
// stopping on a card — `git checkout HEAD -- <file>` mid-rebase, deleting a probe it had written
// itself. Two narrow passes, both only inside that worktree: a discard of NAMED FILES (no `.`, no
// directory, no glob, no `-f`, no switch), and a delete of an untracked file that is the session's
// throwaway: created by THIS session (Write, redirect or cp anywhere in the transcript, compactions
// included), probe-named, or created earlier in the same command. A tracked file, a directory, any
// other untracked file, the main clone, a branch with no tracker key — the ordinary doors.
//
// A scratch clone or worktree the session made itself (`git worktree add`, `git clone` in the
// transcript, `scratch-zone.mjs`) is an agent zone like a temp dir: deletes, `git clean` and discards
// inside it need no yes. Never the cwd, its ancestors, the main repo, home or a drive root.
//
// Outside a split group: a named delete inside the session's own repository that loses nothing —
// tracked and clean against HEAD (files or whole dirs), written by this session, or git-ignored build
// output — passes; see `projectDelete`. Untracked hand-made data, dirty files, another repo and the
// CLI config homes still ask.
import { consentGate, ASK_THE_USER } from './consent.mjs';
import { commandText, executedText } from './shell-text.mjs';
import { shellWords, gitCall, ownSplitAt, slash } from './split-worktree.mjs';
import { inScratchZone } from './scratch-zone.mjs';
import path from 'node:path';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';

// A resolved target path inside one of these is agent litter.
// `agentdeck-live/<run>`: one named live-test run folder of the core. The root, a glob
// (`agentdeck-live/*`, `vl-*`) and a `*-keep` folder still ask.
const AGENT_ZONE =
  /(?:scratchpad|AppData[\\/]Local[\\/]Temp(?:[\\/]|$)|^\/tmp(?:\/|$)|[\\/]tmp[\\/]|^\$\{?(?:TEMP|TMP|TMPDIR)\b|^\$\{?LOCALAPPDATA\}?[\\/]Temp(?:[\\/]|$)|^%(?:TEMP|TMP)%|^\$env:(?:TEMP|TMP)\b|tmpdir\(\)|gettempdir\(\)|mkdtemp|mktemp|(?:^|[\\/])\.agent(?:[\\/]|$)|agentdeck-kit-state(?:[\\/]|$)|[\\/]agentdeck-live[\\/](?![^\\/\s]*(?:-keep(?![^\\/\s"'])|[*?[]))[^\\/\s*?"'])/i;
// Inline code and Remove-Item are judged on the whole command: their targets are expressions.
const TEMP_TEXT =
  /(scratchpad|AppData[\\/]Local[\\/]Temp|[\\/]tmp[\\/]|\$\{?(?:TEMP|TMP|TMPDIR)\b|\$\{?LOCALAPPDATA\}?[\\/]Temp|%(?:TEMP|TMP)%|\$env:(?:TEMP|TMP)\b|process\.env\.(?:TEMP|TMP|TMPDIR)\b|tmpdir\(\)|gettempdir\(\)|tempfile\.|mkdtemp|[\\/]\.agent[\\/]tmp[\\/])/i;

const DELETE_INTENT =
  /(?<![а-яё])(?:удал(?!ённ|енн)|снес|снос|сотр|почист|подчист|вычист|убер|прибей|прун)[а-яё]*|\b(?:rm|delete|remove|clean|wipe|nuke|prune|purge)\b/i;
// Discarding the working copy. Narrower than DELETE_INTENT on purpose: "clean up the code" is a refactor,
// never a licence to throw uncommitted edits away. "cancel" stays out — it is also how the user says
// "stop what you are doing", and that must not open a discard.
const DISCARD_INTENT =
  /(?<![а-яё])(?:откат|сброс|сбрось|выкин|верни|вернуть|удали\s+(?:изменени|правк))[а-яё]*|\b(?:discard|revert|restore|reset|undo)\b/i;
// Inline code is a shell by another name: `Bash(node -e *)` / `python -c` are allow-listed, so a
// delete written as a one-liner would skip every text rule above. Flags may sit in between
// (`node --input-type=module -e`), and a here-doc feeds code the same way.
const INLINE_CODE =
  /\b(?:node|bun|deno)\b[^\n;&|]*?\s(?:-e|--eval|-p|--print)\b|\b(?:node|bun|deno|python[\d.]*|py)\b[^\n;&|]*?<<|\bpython[\d.]*\b[^\n;&|]*?\s-c\b/i;

// `rm`, `unlink`, `git rm` in COMMAND position — so not `docker rm` (a container), not `--rm`, not a
// variable called `rm` inside `node -e` code.
const RM =
  /(?<=(?:^|[;&|(){}\n`"']|\b(?:then|do|else|sudo|xargs|exec|time|nohup|command|-exec|-execdir))\s*)(?:git\s+(?:-C\s+\S+\s+)?)?(?:rm|unlink)(?=\s)/g;
const FIND_DELETE = /(?<![\w./-])find(?=\s)(?=[^\n;&|]*\s-delete\b)/g;
const REMOVE_ITEM = String.raw`(?:Remove-Item|ri|rd|del|erase|rmdir(?=[^\n;&|]*\s(?:\/s|-r)))`;

// `git` and its global options up to the subcommand: `git -C web clean -fd`, `git -c k=v restore .`
// walked past `\bgit\s+restore` until 25.09.2026 (T5, the same gap as `git -C . push`).
const GIT = String.raw`\bgit\s+(?:(?:-C|-c|--git-dir|--work-tree|--namespace)\s+[^\s;&|]+\s+|--?[A-Za-z][\w-]*(?:=[^\s;&|]+)?\s+)*`;

// Reconfirm ops have no door-A intent; `asked` is what my question must name for doors B′/D.
const RULES = [
  {
    id: 'rm',
    find: RM,
    targets: rmTargets,
    unless: /^git\b[^\n;&|]*\s--cached\b/, // untracks, the file stays on disk
    why: 'deletes files outside the agent zones',
    intent: DELETE_INTENT,
  },
  {
    id: 'rm',
    find: FIND_DELETE,
    targets: findTargets,
    why: 'find -delete removes every file it matches',
    intent: DELETE_INTENT,
  },
  {
    // PowerShell Remove-Item and its aliases (ri/rd/del/erase/rmdir), cmd rd/del/erase/`rmdir /s`, in
    // COMMAND position only: a bare `\bri\b` fired on `grep -ri` and `ls -rd`, while `cmd /c del`,
    // `… | ri` and a PowerShell `del` passed. Bash `rmdir` without a recursive flag only drops an
    // empty directory. Right after a quote it needs arguments: `'del'` in code is a literal.
    id: 'remove-item',
    re: new RegExp(
      String.raw`(?<=(?:^|[;&|(){}\n])\s*|(?:\s\/[ck]|\s-c(?:ommand)?|\b(?:then|do|else|sudo|xargs|exec|time|nohup|command))\s+)${REMOVE_ITEM}(?=[\s;&|"'\x60]|$)|(?<=["'\x60]\s*)${REMOVE_ITEM}(?=\s)`,
      'i',
    ),
    why: 'Remove-Item / del / rd deletes files',
    intent: DELETE_INTENT,
    tempText: true,
  },
  {
    id: 'git-clean',
    re: new RegExp(String.raw`${GIT}clean\b[^\n]*-[a-z]*f`, 'i'),
    why: 'git clean -f wipes untracked files, including ones never committed anywhere',
    intent: DELETE_INTENT,
  },
  {
    // Uncommitted edits exist nowhere else — CLAUDE.md leaves them for the user to commit, so a
    // discard is the one git op with no undo. `reset --hard` / `stash drop` sit in git-guard; these
    // are the forms it never saw: a pathspec after `--`, `.`/`./x`, `-f`, and `restore` unless it
    // only unstages (`--staged` without `--worktree`).
    id: 'git-discard',
    re: new RegExp(
      String.raw`${GIT}(checkout\b[^\n|;&]*(\s--(\s|$)|\s(-f|--force)\b|\s\.(?=[\s\\/]|$))|switch\b[^\n|;&]*\s(-f|--force|--discard-changes)\b|restore\b)`,
      'i',
    ),
    unlessCmd: new RegExp(
      String.raw`${GIT}restore\b(?=[^\n|;&]*\s(--staged|-S)\b)(?![^\n|;&]*\s(--worktree|-W)\b)`,
      'i',
    ),
    why: 'discards uncommitted working-copy changes — they exist nowhere else and cannot be recovered',
    intent: DISCARD_INTENT,
  },
  {
    id: 'inline-rm',
    when: INLINE_CODE,
    re: /\b(rmSync|rmdirSync|unlinkSync|fs\.rm|fs\.unlink|fs\.promises\.(?:rm|unlink))\s*\(|\bshutil\.rmtree\s*\(|\bos\.(?:remove|unlink|rmdir)\s*\(|\.unlink\s*\(|\bRemove-Item\b/i,
    why: 'file delete inside inline code (node -e / python -c) — same effect as rm',
    intent: DELETE_INTENT,
    tempText: true,
  },
  {
    id: 'sql-ddl',
    re: /\b(DROP\s+(TABLE|DATABASE|SCHEMA|INDEX)|TRUNCATE\s+TABLE|TRUNCATE\s+\w+)/i,
    why: 'destructive SQL (DROP/TRUNCATE) — the kit safety rule allows SELECT/EXPLAIN/schema only',
    reconfirm: true,
    asked: /\b(?:DROP|TRUNCATE)\b|(?<![а-яё])(?:дроп|удал(?!ённ|енн)|очист|снес)[а-яё]*/i,
  },
  {
    id: 'sql-delete',
    re: /\bDELETE\s+FROM\b(?![^;]*\bWHERE\b)/i,
    why: 'DELETE without WHERE empties the table',
    reconfirm: true,
    asked: /\bDELETE\b|(?<![а-яё])(?:удал(?!ённ|енн)|очист)[а-яё]*/i,
  },
  {
    id: 'kubectl-delete',
    re: /\bkubectl\s+delete\b/i,
    why: 'kubectl delete',
    reconfirm: true,
    asked: /kubectl\s+delete|\bdelete\b|(?<![а-яё])удал(?!ённ|енн)[а-яё]*/i,
  },
  {
    id: 'helm-uninstall',
    re: /\bhelm\s+(uninstall|delete)\b/i,
    why: 'helm uninstall',
    reconfirm: true,
    asked:
      /\bhelm\s+(?:uninstall|delete)\b|\buninstall\b|(?<![а-яё])(?:удал(?!ённ|енн)|снес)[а-яё]*/i,
  },
  {
    id: 'docker-prune',
    re: /\bdocker\s+(volume\s+rm|volume\s+prune|system\s+prune)\b/i,
    why: 'removes docker volumes/caches',
    intent: DELETE_INTENT,
  },
  {
    id: 'compose-down-v',
    re: /\bdocker[\s-]compose\s+down\b[^\n]*(-v|--volumes)/i,
    why: 'compose down with volume removal — the database volume goes with it',
    intent: DELETE_INTENT,
  },
];

export default function destructiveGuard(input) {
  const raw = input?.tool_input?.command;
  // Only what executes is judged — a here-doc written to a file, a quoted string no shell or SQL
  // client runs (a commit message, an `echo`, a `sed` expression) is text. See `shell-text.mjs`.
  const command = executedText(raw);
  if (!command) return null;
  const original = commandText(raw); // same length — indexes carry over
  for (const rule of RULES) {
    const {
      id,
      re,
      find,
      targets,
      when,
      unless,
      unlessCmd,
      why,
      intent,
      asked,
      reconfirm,
      tempText,
    } = rule;
    if (when && !when.test(command)) continue;
    if (unlessCmd?.test(command)) continue;
    if (find) {
      const hit = [...command.matchAll(find)].find((m) => {
        const rest = simpleCommand(command, m.index);
        if (unless?.test(original.slice(m.index, m.index + rest.length))) return false;
        const before = original.slice(0, m.index);
        const call = original.slice(m.index, m.index + rest.length);
        return !targets(original, m, rest.length, input).every(
          (t) =>
            inAgentZone(t) ||
            ownScratch(t, input, before) ||
            inScratchZone(t, input) ||
            (targets === rmTargets &&
              (cleanTracked(t, input, call) || projectDelete(t, input, before))),
        );
      });
      if (!hit) continue;
    } else {
      if (!re.test(command)) continue;
      if (tempText && TEMP_TEXT.test(original)) continue;
      if (id === 'git-discard' && ownWorktreeDiscard(command, original, re, input)) continue;
      if (
        (id === 'git-discard' || id === 'git-clean') &&
        inScratchClone(command, original, re, input)
      )
        continue;
    }
    return consentGate(input, {
      marker: `destructive-guard(${id})`,
      intent,
      asked,
      reconfirm,
      reason: `${why}. The user has not authorised it in this turn. ${ASK_THE_USER}${id === 'rm' ? ' Probes and scratch files belong in the session scratchpad or <repo>/.agent/tmp/ — deletes there need no answer.' + (ownSplitAt(input?.cwd, input?.cwd) ? '' : " Inside the session's own repo `rm`/`git rm` of NAMED paths pass when nothing is lost: tracked files or dirs clean against HEAD with nothing untracked under them, files this session wrote, git-ignored build output (no glob, no variable).") + (ownSplitAt(input?.cwd, input?.cwd) ? ' Split group (no human watching): untracked probe-named or self-made files pass, and so do NAMED tracked files clean against HEAD (no -r; HEAD keeps them); a dirty tracked file or anything else — leave it and name it in the stage report.' : '') : ''}`,
    });
  }
  return null;
}

// --- Target resolution ----------------------------------------------------------------------------

/** The simple command starting at `at` (up to the next separator), from the executed text. */
function simpleCommand(text, at) {
  return text.slice(at).match(/^[^\n;&|)]*/)[0];
}

const ASSIGN =
  /(?:^|[\s;&|(])(?:export\s+|local\s+|declare\s+)?([A-Za-z_]\w*)=((?:"(?:[^"\\]|\\.)*"|'[^']*'|\$\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)|[^\s;&|()"'])+)/g;
const FOR_LIST = /\bfor\s+([A-Za-z_]\w*)\s+in\s+([^;\n]*)/g;
const CD = /(?:^|[\s;&|(])(?:cd|pushd)\s+((?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s;&|()"'])+)/g;
const TEMP_VAR = /^(?:TEMP|TMP|TMPDIR)$/;
const PWD = /\$\(pwd\)|\$\{?PWD\}?(?!\w)/g;

// `cd` with no directory (home), `cd -` (the previous one), `popd` (the stacked one): the shell
// lands somewhere the text does not name.
const CD_LOST = /(?:^|[\s;&|(])(?:(?:cd|pushd)(?=[ \t]*(?:$|[\n;&|)]))|popd\b)/g;

/** Variables the command itself defines before `at`: name → possible values. */
export function variables(text, at) {
  const vars = new Map();
  const before = text.slice(0, at);
  for (const m of before.matchAll(ASSIGN)) {
    if (TEMP_VAR.test(m[1])) continue;
    vars.set(m[1], [m[2].startsWith('$(') ? m[2] : shellWords(m[2]).join(' ')]);
  }
  for (const m of before.matchAll(FOR_LIST)) vars.set(m[1], shellWords(m[2]));
  return vars;
}

/**
 * `variables` as the shell at `at` sees them: an assignment inside a closed subshell
 * (`(C=x); rm -rf "$C"`) never reaches the rest, so it stays an unknown `$C`.
 */
function liveVariables(text, at) {
  const closed = closedSubshells(text.slice(0, at));
  const gone = new Set();
  for (const m of text.slice(0, at).matchAll(ASSIGN)) {
    if (closed.some(([a, b]) => m.index >= a && m.index < b)) gone.add(m[1]);
    else gone.delete(m[1]);
  }
  const vars = variables(text, at);
  for (const name of gone) vars.delete(name);
  return vars;
}

/** Every concrete value a word can take; an unknown variable stays as `$NAME`. */
export function expand(word, vars, depth = 0) {
  const m = word.match(/\$\{?([A-Za-z_]\w*)\}?/);
  if (!m || depth > 4 || TEMP_VAR.test(m[1]) || !vars.has(m[1])) return [word];
  return vars
    .get(m[1])
    .flatMap((v) =>
      expand(word.slice(0, m.index) + v + word.slice(m.index + m[0].length), vars, depth + 1),
    );
}

const ANCHORED =
  /^(?:[\\/~]|[A-Za-z]:|\$\{?(?:TEMP|TMP|TMPDIR|HOME|USERPROFILE|LOCALAPPDATA)\b|%|\$env:)/i;

/** Absolute-ish form of a target: relative ones hang off the last `cd`, else the session cwd. */
function place(target, base) {
  const t = target.replace(/\\/g, '/');
  const full = ANCHORED.test(t) || !base ? t : `${base.replace(/\\/g, '/')}/${t}`;
  return path.posix.normalize(full);
}

/**
 * The shell's directory at `at`: the last `cd` outside closed subshells, its variables as assigned
 * BEFORE that `cd` (`cd "$C"; C=/tmp/x` went to the old `$C`). A move the text does not name leaves
 * `$CD` — never a literal path, so no zone test passes on it.
 */
function baseDir(text, at, input) {
  let base = String(input?.cwd ?? '');
  const head = text.slice(0, at);
  const closed = closedSubshells(head);
  const moves = [
    ...[...head.matchAll(CD)].map((m) => ({ m, lost: false })),
    ...[...head.matchAll(CD_LOST)].map((m) => ({ m, lost: true })),
  ].sort((a, b) => a.m.index - b.m.index);
  for (const { m, lost } of moves) {
    // CD's prefix group may consume the `(` itself, hence >=.
    if (closed.some(([a, b]) => m.index >= a && m.index < b)) continue;
    const word = lost ? '' : shellWords(m[1]).join(' ');
    if (lost || word === '-') {
      base = '$CD';
      continue;
    }
    const dir = expand(word, liveVariables(text, m.index))[0].replace(PWD, base);
    const next = ANCHORED.test(dir.replace(/\\/g, '/')) ? dir : place(dir, base);
    // Not surely there: either directory is possible, so neither is named.
    if (next !== base) base = cdLands(head, closed, m, next) ? next : '$CD';
  }
  return base;
}

/** Quoted text and closed subshells blanked, same length: only the shell's own operators remain. */
function operatorsOnly(text, closed) {
  let out = '';
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\' && quote === '"') {
        out += '__';
        i++;
        continue;
      }
      if (ch === quote) quote = '';
      out += '_';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      out += '_';
    } else out += ch;
  }
  for (const [a, b] of closed) out = out.slice(0, a) + '_'.repeat(b - a + 1) + out.slice(b + 1);
  return out;
}

// Keywords that open a branch the shell may skip: a `cd` in their body may never run.
const BODY_KEYWORD = /(?:^|[;\n&|(){}])\s*(then|do|else|elif|fi|done)(?=[\s;]|$)/g;
// Anything that ends an `&&` chain: `;`, a line break, `||`, a pipe, a background `&`.
const CHAIN_BREAK = /[;\n|&]/;

/**
 * The `cd` at `m` surely took the shell to `dir` by `at` (end of `head`). A failed `cd X; rm -rf *`
 * deletes in the OLD directory, so X counts only when the delete runs after the cd succeeded (the
 * same `&&` chain), or X exists now and the cd itself surely ran: not in an `||` branch, not after
 * an `&&` whose chain ended, not in an `if`/loop body.
 */
function cdLands(head, closed, m, dir) {
  const flat = operatorsOnly(head, closed);
  const start = m.index + m[0].search(/cd|pushd/);
  const lead = flat.slice(0, start).replace(/(?:\s|[{(!]|\b(?:if|while|until)\b)+$/, '');
  if (/(?:\|\||\b(?:then|do|else|elif))$/.test(lead)) return false;
  let depth = 0;
  for (const k of lead.matchAll(BODY_KEYWORD)) {
    if (/^(?:then|do)$/.test(k[1])) depth++;
    else if (/^(?:fi|done)$/.test(k[1])) depth--;
  }
  if (depth > 0) return false;
  const mid = flat.slice(m.index + m[0].length).replace(/&&|[<>]&|&>/g, '  ');
  if (!CHAIN_BREAK.test(mid)) return true;
  return !lead.endsWith('&&') && isDir(dir);
}

const ENV_DIR = /^\$\{?(TEMP|TMP|TMPDIR|HOME|USERPROFILE|LOCALAPPDATA)\}?(?=[\\/]|$)/i;

/** `dir` is an existing directory now; an unknown variable never is. */
function isDir(dir) {
  const named = dir.replace(
    ENV_DIR,
    (_s, name) => process.env[name.toUpperCase()] ?? (/^T/i.test(name) ? tmpdir() : ''),
  );
  if (!named || /[$`%]/.test(named)) return false;
  try {
    return statSync(nativePath(named)).isDirectory();
  } catch {
    return false;
  }
}

/** `( … )` / `$( … )` spans that close before the delete: a `cd` inside one never reaches it. */
function closedSubshells(text) {
  const open = [];
  const spans = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '(') open.push(i);
    else if (text[i] === ')' && open.length) spans.push([open.pop(), i]);
  }
  return spans;
}

function resolveTargets(text, at, words, input) {
  const vars = liveVariables(text, at);
  const base = baseDir(text, at, input);
  return words.flatMap((w) => expand(w, vars)).map((t) => place(t.replace(PWD, base), base));
}

/** An rm call's words minus redirections (`2>/dev/null`, `> log`, `2>&1`) — never delete targets. */
function operands(words) {
  const out = [];
  for (let i = 0; i < words.length; i++) {
    const redirect = words[i].match(/^(?:\d*|&)(?:>>?|<)(.*)$/);
    if (!redirect) out.push(words[i]);
    else if (!redirect[1]) i++; // `2> file`: the next word belongs to the redirect
  }
  return out;
}

function rmTargets(original, m, len, input) {
  const words = shellWords(original.slice(m.index + m[0].length, m.index + len));
  const targets = operands(words).filter((w) => w && !w.startsWith('-'));
  return targets.length ? resolveTargets(original, m.index, targets, input) : [''];
}

function findTargets(original, m, len, input) {
  const first = shellWords(original.slice(m.index + m[0].length, m.index + len))[0];
  return resolveTargets(original, m.index, [first && !first.startsWith('-') ? first : '.'], input);
}

const UNKNOWN_VAR =
  /\$(?!\{?(?:TEMP|TMP|TMPDIR|HOME|USERPROFILE|LOCALAPPDATA)\b|env:(?:TEMP|TMP|USERPROFILE)\b)|`/;

// Regenerable tool caches. `coverage` is also a plausible SOURCE folder name, so it
// passes only when it holds coverage output (a missing dir throws → asks).
const CACHE_DIR = /(?:^|[\\/])(?:node_modules|\.vitest|\.vite|\.gradle|__pycache__)(?:[\\/]|$)/;
const COVERAGE_DIR = /^(.*?(?:^|[\\/])coverage)(?:[\\/]|$)/;
const COVERAGE_OUTPUT =
  /^(?:lcov\.info|lcov-report|coverage-final\.json|coverage-summary\.json|clover\.xml|cobertura-coverage\.xml|\.tmp)$/;
const nativePath = (p) => p.replace(/^~(?=[\\/]|$)/, homedir()).replace(/^\/([a-z])(?=\/)/i, '$1:');

function regenerable(target) {
  if (CACHE_DIR.test(target)) return true;
  const m = target.match(COVERAGE_DIR);
  if (!m) return false;
  try {
    return readdirSync(nativePath(m[1])).some((n) => COVERAGE_OUTPUT.test(n));
  } catch {
    return false;
  }
}

/** An unknown variable or command substitution could be anything — never a zone by default. */
function inAgentZone(target) {
  if (!target) return false;
  // A substitution that makes a temp dir IS the zone; any other one is unknown.
  const t = target.replace(/\$\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)/g, (s) =>
    /mktemp|tmpdir\(\)|gettempdir/.test(s) ? 'mktemp' : '$UNKNOWN',
  );
  return !UNKNOWN_VAR.test(t) && (AGENT_ZONE.test(t) || regenerable(t));
}

// --- The split group's own worktree -----------------------------------------------------------------

/** Pathspecs that name the whole tree, a pattern, or git pathspec magic — never "one file". */
const WIDE_PATHSPEC = /^(?:\.{1,2}\/?|:.*)$|[*?[]/;
const RESTORE_VALUE_OPTS = /^(?:-s|--source)$/;

/** A pathspec naming one file inside the worktree: not wide, not a directory, not outside the root. */
function namesOneFile(spec, dir, root) {
  if (!spec || WIDE_PATHSPEC.test(spec)) return false;
  const abs = path.resolve(dir, slash(spec));
  const rel = path.relative(path.resolve(root), abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  try {
    return !statSync(abs).isDirectory();
  } catch {
    return true; // deleted on the branch or only on the other side of a conflict: still one file
  }
}

/** A file-level `checkout <tree-ish> -- <files>` / `restore <files>` inside the own split worktree. */
function fileDiscardInOwnWorktree(call, input) {
  const own = call?.dir && ownSplitAt(call.dir, input?.cwd);
  if (!own) return false;
  const { sub, args } = call;
  if (
    args.some((a) =>
      /^(?:-f|--force|-p|--patch|--pathspec-from-file(?:=.*)?|--discard-changes)$/.test(a),
    )
  )
    return false;
  let paths;
  if (sub === 'checkout') {
    const sep = args.indexOf('--');
    // Without `--` a word may be a branch or a file — `git checkout x` stays with the ordinary doors.
    if (sep < 0) return false;
    const before = args.slice(0, sep).filter((a) => !/^--(?:ours|theirs)$|^-q$|^--quiet$/.test(a));
    if (before.length > 1 || before.some((a) => a.startsWith('-'))) return false;
    paths = args.slice(sep + 1);
  } else if (sub === 'restore') {
    paths = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (RESTORE_VALUE_OPTS.test(a)) i++;
      else if (a === '--' || a.startsWith('-')) continue;
      else paths.push(a);
    }
  } else return false;
  return paths.length > 0 && paths.every((p) => namesOneFile(p, call.dir, own.root));
}

/** Every discard in the command is a file-level one inside the own split worktree. */
function ownWorktreeDiscard(command, original, re, input) {
  try {
    const calls = [...command.matchAll(/\bgit\s/g)]
      .map((m) => ({ m, simple: command.slice(m.index).match(/^[^\n|;&)]*/)[0] }))
      .filter(({ simple }) => new RegExp(re.source, re.flags.replace('g', '')).test(simple));
    return (
      calls.length > 0 &&
      calls.every(({ m }) =>
        fileDiscardInOwnWorktree(gitCall(original, m.index, input?.cwd), input),
      )
    );
  } catch {
    return false;
  }
}

/** Every matching git call runs inside a clone or worktree this session made — nothing there is the user's. */
function inScratchClone(command, original, re, input) {
  try {
    const calls = [...command.matchAll(/\bgit\s/g)]
      .map((m) => ({ m, simple: command.slice(m.index).match(/^[^\n|;&)]*/)[0] }))
      .filter(({ simple }) => new RegExp(re.source, re.flags.replace('g', '')).test(simple));
    return (
      calls.length > 0 &&
      calls.every(({ m }) => inScratchZone(scratchGitDir(original, m.index, input), input))
    );
  } catch {
    return false;
  }
}

/**
 * Where a git call runs, resolved like a delete target: the variables the command assigned and the
 * last `cd` (`C=<clone>; cd "$C" && …; git checkout -- f`, live 26.10), then `git -C`. An unknown
 * value stays a `$` word, which no zone accepts.
 */
function scratchGitDir(original, at, input) {
  const base = baseDir(original, at, input);
  return gitCall(original.slice(at), 0, base)?.dir;
}

const WRITE_TOOLS = /^(?:Write|NotebookEdit)$/;
const SHELL_TOOLS = /^(?:Bash|PowerShell)$/;
// `> file`, `>> file`, `| tee [-a] file` — a file the shell created. `2>&1` is not a target.
const REDIRECT =
  /(?:^|[^<>&\d])>>?\s*("[^"]*"|'[^']*'|[^\s;&|<>()]+)|\btee\s+(?:-a\s+)?("[^"]*"|'[^']*'|[^\s;&|<>()]+)/g;
const made = new WeakMap();
const same = (p) => {
  const n = path.resolve(slash(p));
  return process.platform === 'win32' ? n.toLowerCase() : n;
};

// `cp <src> <dst>` — the destination is a file the shell created.
const COPY = /(?<![\w-])cp\s+([^;&|\n]+)/g;
const WHOLE_MAX = 64 * 1024 * 1024;

/**
 * Does the session's WHOLE transcript show it creating `abs`? Compactions included: a file written
 * before one is still the session's own (a group wrote a probe, compacted, and its `rm` was refused
 * twice — with no human to ask, the probe stayed behind). Only lines naming the file's base name are
 * parsed, so a large transcript costs one read.
 */
function madeThisSession(input, abs) {
  const key = same(abs);
  let cache = made.get(input);
  if (!cache) made.set(input, (cache = new Map()));
  if (cache.has(key)) return cache.get(key);
  const name = path.basename(abs);
  let text = '';
  try {
    const p = String(input?.transcript_path || '');
    if (p && statSync(p).size <= WHOLE_MAX) text = readFileSync(p, 'utf8');
  } catch {
    /* no readable transcript: nothing written by this session can be proven */
  }
  let hit = false;
  for (const line of text.split('\n')) {
    if (hit) break;
    if (!line.includes(name) || !line.includes('"tool_use"')) continue;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    const content = r?.type === 'assistant' ? r.message?.content : null;
    if (!Array.isArray(content)) continue;
    const cwd = slash(r.cwd || input?.cwd || process.cwd());
    const is = (w) => w && !/[$`]/.test(w) && same(path.resolve(cwd, slash(w))) === key;
    for (const c of content) {
      if (c?.type !== 'tool_use') continue;
      if (WRITE_TOOLS.test(c.name) && is(c.input?.file_path)) hit = true;
      if (!SHELL_TOOLS.test(c.name) || typeof c.input?.command !== 'string') continue;
      for (const m of c.input.command.matchAll(REDIRECT))
        if (is(shellWords(m[1] ?? m[2])[0])) hit = true;
      for (const m of c.input.command.matchAll(COPY))
        if (
          is(
            shellWords(m[1])
              .filter((w) => !w.startsWith('-'))
              .pop(),
          )
        )
          hit = true;
    }
  }
  cache.set(key, hit);
  return hit;
}

// A throwaway by its name (`_probe1681.mjs`, `gor1567-probe.mjs`, `zz-probe.test.tsx`).
const PROBE_NAME = /probe|^_?zz[-_.]/i;

/** The nearest existing directory at or above `p`. */
function existingDir(p) {
  for (let d = p; ; d = path.dirname(d)) {
    try {
      if (statSync(d).isDirectory()) return d;
    } catch {
      /* not there yet: try the parent */
    }
    if (path.dirname(d) === d) return d;
  }
}

/**
 * A file git does not track inside the own split worktree that is the session's throwaway: probe-named,
 * created by this session (whole transcript), or — not on disk yet — created by this same command
 * before the delete (`cat > zz.ts …; rm zz.ts`; never via `mv`, which could launder a real file).
 */
function ownScratch(target, input, before = '') {
  try {
    if (!target || /[$`]/.test(target)) return false;
    const abs = path.resolve(slash(target));
    const own = ownSplitAt(existingDir(path.dirname(abs)), input?.cwd);
    if (!own) return false;
    const rel = path.relative(path.resolve(own.root), abs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
    let exists = true;
    try {
      if (!statSync(abs).isFile()) return false;
    } catch {
      exists = false;
    }
    const madeHere =
      before.includes(path.basename(abs)) && !/(?<![\w-])(?:mv|Move-Item|move)\s/i.test(before);
    if (!exists && !madeHere) return false;
    // 1 = not in the index; 0 = tracked; anything else (no git, timeout) = cannot tell, so ask.
    const r = spawnSync('git', ['-C', own.root, 'ls-files', '--error-unmatch', '--', slash(rel)], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
    if (r.status !== 1) return false;
    return !exists || PROBE_NAME.test(path.basename(abs)) || madeThisSession(input, abs);
  } catch {
    return false;
  }
}

const RECURSIVE = /^(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)$/;

/**
 * A NAMED tracked file inside the own split worktree whose content equals HEAD (index and disk): HEAD
 * keeps every byte, so the delete loses nothing. Owner's call: a group removing files the task drops
 * stopped on a card six rounds. A dirty file, a directory, a glob, `-r` — the ordinary door.
 */
function cleanTracked(target, input, call) {
  try {
    if (!target || /[$`*?[]/.test(target)) return false;
    if (shellWords(call).some((w) => RECURSIVE.test(w))) return false;
    const abs = path.resolve(slash(target));
    if (!statSync(abs).isFile()) return false;
    const own = ownSplitAt(path.dirname(abs), input?.cwd);
    if (!own) return false;
    const rel = path.relative(path.resolve(own.root), abs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
    const git = (...args) =>
      spawnSync('git', ['-C', own.root, ...args, '--', slash(rel)], {
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
      }).status;
    // 0 = tracked; then 0 = no difference between HEAD and the index or the working file.
    return (
      git('ls-files', '--error-unmatch') === 0 &&
      git('diff', '--quiet', 'HEAD') === 0 &&
      git('diff', '--quiet', '--cached', 'HEAD') === 0
    );
  } catch {
    return false;
  }
}

// --- Routine deletes in the session's own repository ------------------------------------------------

// Build output by its directory name — passes only where git also calls it ignored, so a tracked
// `build/` holding scripts, or one in a repo that never ignores it, keeps asking.
const BUILD_DIR =
  /^(?:build|dist|out|target|\.dart_tool|\.next|\.nuxt|\.turbo|\.svelte-kit|\.angular|\.parcel-cache|\.pytest_cache|\.mypy_cache|\.ruff_cache)$/;
// A CLI's config home kept under git is configuration with its own rules, never routine cleanup.
const CONFIG_HOMES = [
  '.claude',
  '.qwen',
  '.codex',
  '.gemini',
  '.kimi-code',
  '.config/goose',
  '.config/opencode',
].map((dir) => same(path.join(homedir(), dir)));
const MOVED = /(?<![\w-])(?:mv|Move-Item|move)\s/i;

/**
 * Tests, junk and files nobody uses get deleted without a question; only data that would be lost
 * asks. A NAMED target (no glob, no unknown variable) inside the git repository the session works in
 * — the cwd's repo or one of its linked worktrees — passes when the delete loses nothing: a tracked
 * file or a directory whose every byte HEAD holds (nothing untracked or ignored under it, no diff to
 * HEAD in the tree or the index); a file this session wrote; a path the same command created first;
 * git-ignored build output. Still asks: the repo root, `.git`, dirty or untracked hand-made files,
 * another repository, a CLI config home, and every split group context, which keeps the narrower
 * doors above.
 */
function projectDelete(target, input, before = '') {
  try {
    const cwd = input?.cwd;
    if (!target || !cwd || /[$`*?[]/.test(target)) return false;
    if (ownSplitAt(cwd, cwd)) return false;
    const abs = path.resolve(slash(target));
    const git = (dir, ...args) =>
      spawnSync('git', ['-C', dir, ...args], {
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
      });
    const dir = existingDir(path.dirname(abs));
    const top = git(dir, 'rev-parse', '--show-toplevel');
    if (top.status !== 0) return false;
    const root = path.resolve(slash(top.stdout.trim()));
    if (CONFIG_HOMES.includes(same(root))) return false;
    const common = (d) => {
      const r = git(d, 'rev-parse', '--path-format=absolute', '--git-common-dir');
      return r.status === 0 ? same(path.resolve(slash(r.stdout.trim()))) : null;
    };
    const mine = common(slash(cwd));
    if (!mine || mine !== common(dir)) return false;
    const rel = path.relative(root, abs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
    const parts = rel.split(/[\\/]/);
    if (parts[0] === '.git') return false;
    let st;
    try {
      st = statSync(abs);
    } catch {
      return before.includes(path.basename(abs)) && !MOVED.test(before);
    }
    const at = (...args) => git(root, ...args, '--', slash(rel));
    const build = parts.findIndex((p) => BUILD_DIR.test(p));
    if (
      build >= 0 &&
      git(root, 'check-ignore', '-q', '--', parts.slice(0, build + 1).join('/')).status === 0
    )
      return true;
    if (st.isDirectory()) {
      const others = at('ls-files', '--others');
      if (others.status !== 0 || others.stdout.trim()) return false;
    } else if (at('ls-files', '--error-unmatch').status !== 0) {
      return madeThisSession(input, abs);
    }
    return (
      at('diff', '--quiet', 'HEAD').status === 0 &&
      at('diff', '--quiet', '--cached', 'HEAD').status === 0
    );
  } catch {
    return false;
  }
}
