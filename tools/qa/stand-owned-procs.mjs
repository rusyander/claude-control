/**
 * Страховка снятия стенда: процессы, которые доказуемо принадлежат ЕГО каталогу и пережили всё
 * остальное снятие (проход s13: после обрыва проверки посреди `pnpm -r test` сервер `cc-runner-*` и его
 * потомок — рождённые тестом репозитория, родитель уже вышел — жили 11 часов и держали каталог прогона
 * стенда: EBUSY при удалении). Дерево панели и ядра их не знает (родителя нет), записи ядра о хостах
 * сессий (`reapStandTree`) — тоже: это не сессии.
 *
 * Чьё — три условия подряд, и снимается только то, что прошло все:
 * 1. Имя КАТАЛОГА СТЕНДА (из `mkdtemp`, со случайным хвостом) стоит в строке запуска целым компонентом
 *    пути — на Windows так же, как на POSIX: без учёта регистра, `\` и `/` равны, за именем разделитель,
 *    кавычка или конец слова (`<имя>.log`, `<имя>-other`, `x<имя>y` — не стенд).
 *    Linux: окружение (`/proc/<pid>/environ`) называет каталог в `TMPDIR`/`TMP`/`TEMP` — их ядро проверки
 *    ставит каждому прогону под своим каталогом, и они наследуются потомками, пережившими корень.
 * 2. Личность (номер + время создания) и родитель берутся из ТОГО ЖЕ запроса, что нашёл совпадение, а
 *    перед снятием `killLeftovers` сверяет её со свежим снимком (Windows — по дескриптору): номер,
 *    освободившийся и занятый чужим, не снимется.
 * 3. Процесс — сирота: родителя нет, или родитель создан позже него (номер родителя занят заново), или
 *    родитель сам из совпавших и сам снимается, или живой родитель без имени каталога (`cmd /c`-
 *    запускатель) — стендовый: он сам сирота, созданный после каталога стенда, либо это снимающий
 *    процесс. У совпавшего с живым родителем, чья строка запуска каталог не называет и который старше
 *    стенда (оболочка наблюдателя, `ls`), родитель — не стенд: такой процесс не снимается, а называется
 *    в `spared`. Просмотрщик — сирота чужого образа (не рантайм и не CLI стенда), называющий только файл
 *    в корне стенда (`start notepad <стенд>\core.log`) — тоже не снимается: оператору он принадлежит.
 *    Путь в рабочих деревьях (`core-home\tmp`, `checks`, копия) или `TMPDIR` под стендом — стенд.
 * Не снимается никогда: сам процесс и его предки. По имени образа — тоже никогда: `node` у человека и
 * других сеансов под этим именем не трогается.
 *
 * Снятие — тем же `killLeftovers` по личности: кого снять не вышло — в `left` с причиной.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  etimeSeconds,
  filetimeFromMs,
  killLeftovers,
  readPosixProcessTable,
  readProcessTable,
  WATCH_SLACK_MS,
} from '../../apps/server/src/lib/kill-tree.mjs';

const LOOKUP_TIMEOUT_MS = 20_000;
const ENV_NAMES = ['TMPDIR', 'TMP', 'TEMP'];

const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Имя каталога стенда стоит в тексте целым компонентом пути (или аргументом), а не частью чужого слова. */
export function mentions(text, leaf, caseFold = process.platform === 'win32') {
  if (!leaf || leaf.length < 8 || typeof text !== 'string') return false;
  const norm = (value) => (caseFold ? value.toLowerCase() : value).replaceAll('\\', '/');
  return new RegExp(`(^|[/"'=\\s])${escapeRe(norm(leaf))}($|[/"'\\s])`).test(norm(text));
}

/**
 * Отпечатки имени каталога в base64/base64url: хост звеньев ядра получает настройку одним аргументом —
 * JSON с путём дома (`routes/hops`), закодированным base64url, и каталога стенда в строке запуска
 * открытым текстом нет (проход s13: такой хост жил после снятия и держал дом ядра стенда). Кодировка
 * зависит от сдвига имени в тексте (0, 1 или 2 байта) — берутся символы, которые от соседей не зависят.
 */
export function encodedMarks(leaf) {
  if (!leaf || leaf.length < 8) return [];
  const marks = [];
  for (let shift = 0; shift < 3; shift += 1) {
    const bytes = Buffer.concat([Buffer.alloc(shift, 0x2f), Buffer.from(leaf, 'utf8')]);
    const text = bytes.toString('base64url');
    const full = Math.floor((bytes.length * 8) / 6);
    marks.push(text.slice(Math.ceil((shift * 8) / 6), full));
  }
  return marks;
}

/** Слово base64url в строке запуска: аргумент целиком, края — любые не-символы алфавита. */
const BASE64URL_WORD = /[A-Za-z0-9_-]{20,}/g;

/**
 * Закодированное имя — тоже только целым компонентом: слово с отпечатком раскодируется и разбирается
 * как открытый текст (`<имя>-other`, `<имя>.log`, `x<имя>y` внутри настройки — не стенд).
 */
function encodedNames(text, leaf, caseFold) {
  const marks = encodedMarks(leaf);
  for (const word of text.match(BASE64URL_WORD) ?? []) {
    if (!marks.some((mark) => word.includes(mark))) continue;
    const decoded = Buffer.from(word, 'base64url').toString('utf8');
    if (mentions(decoded, leaf, caseFold)) return true;
  }
  return false;
}

/** Строка запуска называет каталог стенда: открытым именем (целым компонентом пути) или закодированным. */
export function namesStand(text, leaf, caseFold) {
  if (typeof text !== 'string') return false;
  return mentions(text, leaf, caseFold) || encodedNames(text, leaf, caseFold);
}

/**
 * Образы, которыми стенд запускает свои процессы: рантайм, менеджеры пакетов, оболочки, git и CLI
 * провайдеров. Процесс другого образа, который лишь называет файл стенда (просмотрщик журнала), —
 * не стенд. Образ внутри каталога стенда или под `node_modules` — стенда в любом случае.
 */
const TOOLCHAIN = new Set([
  ...['node', 'nodejs', 'npm', 'npx', 'pnpm', 'pnpx', 'yarn', 'bun', 'deno', 'tsx', 'tsc'],
  ...['cmd', 'conhost', 'powershell', 'pwsh', 'bash', 'sh', 'dash', 'zsh', 'env', 'git'],
  ...['python', 'python3', 'py', 'docker', 'vitest', 'oxlint', 'oxfmt', 'esbuild'],
  ...['claude', 'codex', 'gemini', 'qwen', 'cn', 'goose', 'kimi', 'cursor-agent'],
  ...['opencode', 'aider'],
]);

/** Первое слово строки запуска — образ (в кавычках — с пробелами). */
function imageOf(command) {
  const match = /^\s*(?:"([^"]+)"|(\S+))/.exec(command);
  return match ? (match[1] ?? match[2]) : '';
}

function isToolchainImage(command, leaf, caseFold) {
  const image = imageOf(command).replaceAll('\\', '/');
  // Образа не прочитать — просмотрщиком его не назвать.
  if (image === '') return true;
  if (mentions(image, leaf, caseFold) || /(^|\/)node_modules\//i.test(image)) return true;
  const base = image
    .split('/')
    .pop()
    .toLowerCase()
    .replace(/\.(exe|cmd|bat|com|ps1)$/, '');
  return TOOLCHAIN.has(base);
}

/**
 * Строка запуска называет путь в рабочих деревьях стенда (`core-home/tmp`, `checks`, каталог копии), а не
 * файл в корне: за именем каталога стоит ещё каталог и потом что-то.
 */
function namesInsideTree(command, leaf, caseFold) {
  const norm = (value) => (caseFold ? value.toLowerCase() : value).replaceAll('\\', '/');
  return new RegExp(`(^|[/"'=\\s])${escapeRe(norm(leaf))}/[^/"'\\s]+/`).test(norm(command));
}

/**
 * Просмотрщик: чужой образ, который называет только файл в корне стенда (`notepad <стенд>\core.log`,
 * `tail -f`). Процессы дерева (имя в закодированной настройке, `TMPDIR` под стендом) и процессы образов
 * стенда не такие: рантайм стенда от рантайма оператора по строке запуска не отличить, поэтому
 * `node <файл стенда>` остаётся стендовым.
 */
function isViewer(hit, leaf, caseFold) {
  if (typeof hit.command !== 'string' || hit.tree) return false;
  return (
    !isToolchainImage(hit.command, leaf, caseFold) && !namesInsideTree(hit.command, leaf, caseFold)
  );
}

/** Значения переменных каталога временных файлов в `environ` (разделитель — NUL). */
export function tempValuesOf(environ) {
  const out = [];
  for (const entry of environ.split('\0')) {
    const at = entry.indexOf('=');
    if (at > 0 && ENV_NAMES.includes(entry.slice(0, at).toUpperCase()))
      out.push(entry.slice(at + 1));
  }
  return out;
}

// Узкий отбор по подстроке — только чтобы не гнать весь список наружу; решает `namesStand` в JS.
const WIN_QUERY = [
  "$marks = $env:AGENTDECK_STAND_MARKS -split '[|]'",
  'Get-CimInstance Win32_Process | Where-Object {',
  '  $line = $_.CommandLine',
  '  $line -and ($marks | Where-Object { $line.IndexOf($_, [StringComparison]::OrdinalIgnoreCase) -ge 0 })',
  '} | ForEach-Object {',
  '  $created = 0',
  '  if ($_.CreationDate) { $created = $_.CreationDate.ToFileTimeUtc() }',
  "  $_.ProcessId.ToString() + [char]9 + $_.ParentProcessId.ToString() + [char]9 + $created + [char]9 + ($_.CommandLine -replace '[\\r\\n]+', ' ')",
  '}',
].join('\n');

function powershellPath() {
  return join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
}

/** Строки `pid\tppid\tcreated\tтекст` → список; чужие строки (шум PowerShell) пропускаются. */
function parseWinRows(text) {
  const out = [];
  for (const line of String(text).split(/\r?\n/)) {
    const match = /^(\d+)\t(\d+)\t(\d+)\t(.*)$/.exec(line);
    if (match)
      out.push({
        pid: Number(match[1]),
        ppid: Number(match[2]),
        created: BigInt(match[3]),
        command: match[4],
      });
  }
  return out;
}

/**
 * Процессы, называющие каталог стенда, → `Map<pid, { why, ppid, created }>`: чем доказано, родитель и
 * время создания (тики FILETIME) — из того же снимка, что нашёл совпадение. `undefined` — прочитать не
 * вышло (доказать нечем, и это называется в ответе, а не «никого нет»). `impl.spawn` подменяет запуск
 * внешней команды (граница — ОС): разбор и отбор строк Windows от этого не зависят.
 */
export function readOwned(leaf, platform = process.platform, impl = {}) {
  const found = new Map();
  const run = impl.spawn ?? spawnSync;
  if (platform === 'win32') {
    const result = run(
      powershellPath(),
      [
        '-NoProfile',
        '-NonInteractive',
        '-EncodedCommand',
        Buffer.from(WIN_QUERY, 'utf16le').toString('base64'),
      ],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: LOOKUP_TIMEOUT_MS,
        env: { ...process.env, AGENTDECK_STAND_MARKS: [leaf, ...encodedMarks(leaf)].join('|') },
      },
    );
    if (result.error || result.status !== 0 || typeof result.stdout !== 'string') return undefined;
    for (const row of parseWinRows(result.stdout)) {
      if (!namesStand(row.command, leaf, true)) continue;
      found.set(row.pid, {
        why: `command line: ${row.command}`,
        ppid: row.ppid,
        created: row.created,
        command: row.command,
        tree: !mentions(row.command, leaf, true),
      });
    }
    return found;
  }
  const ps = run('ps', ['-A', '-ww', '-o', 'pid=', '-o', 'ppid=', '-o', 'etime=', '-o', 'args='], {
    encoding: 'utf8',
    timeout: LOOKUP_TIMEOUT_MS,
  });
  if (ps.error || ps.status !== 0 || typeof ps.stdout !== 'string') return undefined;
  const now = impl.now ?? Date.now();
  const rows = new Map();
  for (const line of ps.stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    const seconds = match ? etimeSeconds(match[3]) : undefined;
    if (!match || seconds === undefined) continue;
    const row = {
      ppid: Number(match[2]),
      created: filetimeFromMs(now - seconds * 1000),
      command: match[4],
    };
    rows.set(Number(match[1]), row);
    if (namesStand(row.command, leaf, false))
      found.set(Number(match[1]), {
        why: `command line: ${row.command}`,
        ppid: row.ppid,
        created: row.created,
        command: row.command,
        tree: !mentions(row.command, leaf, false),
      });
  }
  if (platform === 'linux') {
    const io = { ...procIo, listPids: () => [...rows.keys()].map(String), ...impl.proc };
    for (const [pid, hit] of readEnvOwned(leaf, io)) {
      const row = rows.get(pid);
      // Процесса нет в снимке `ps` — личности нет, и снимать его нечем.
      // Окружение — рабочее дерево стенда по определению (`TMPDIR` ставит ядро проверки).
      if (row && !found.has(pid))
        found.set(pid, {
          ...hit,
          ppid: row.ppid,
          created: row.created,
          command: row.command,
          tree: true,
        });
    }
  }
  // Осиротевший процесс POSIX усыновляет init или ближайший «усыновитель» (`systemd --user`, `tini`):
  // родитель у него жив, но это не тот, кто его запустил.
  for (const hit of found.values())
    hit.reaper = REAPER_COMMAND.test(rows.get(hit.ppid)?.command ?? '');
  return found;
}

/** Образы init-подобных процессов, усыновляющих сирот (первое слово строки запуска). */
const REAPER_COMMAND =
  /^(?:\S*[\\/])?(?:systemd|init|tini|dumb-init|docker-init|s6-svscan|launchd|runit|supervise)(?:\s|$)/;

const procIo = {
  listPids: () => readdirSync('/proc').filter((name) => /^\d+$/.test(name)),
  readEnviron: (pid) => readFileSync(`/proc/${pid}/environ`, 'utf8'),
};

/**
 * Linux: процессы, чьё окружение (`TMPDIR`/`TMP`/`TEMP`) называет каталог стенда → `Map<pid, { why }>`.
 * `io` подменяет чтение `/proc` (граница — ОС): `listPids()` → строки-номера, `readEnviron(pid)` → NUL-текст.
 */
export function readEnvOwned(leaf, io = procIo) {
  const found = new Map();
  let pids;
  try {
    pids = io.listPids();
  } catch {
    return found;
  }
  for (const name of pids) {
    let environ;
    try {
      environ = io.readEnviron(name);
    } catch {
      // Чужой или ушедший процесс: окружение не читается — он и не доказан.
      continue;
    }
    const hit = tempValuesOf(environ).find((value) => mentions(value, leaf, false));
    if (hit) found.set(Number(name), { why: `environment temp dir: ${hit}` });
  }
  return found;
}

/** Номер, его предки по снимку: их не снимаем никогда. */
function selfAndAncestors(table, selfPid) {
  const parent = new Map(table.map((row) => [row.pid, row.ppid]));
  const out = new Set([selfPid]);
  for (let pid = parent.get(selfPid); pid && !out.has(pid); pid = parent.get(pid)) out.add(pid);
  return out;
}

/**
 * Кого из совпавших снимать — тех, чей родитель не оставил их на попечение живого постороннего:
 * - родителя нет в снимке, его усыновил init или усыновитель (`reaper`), или номер родителя занят заново
 *   (родитель создан позже) — сирота;
 * - родитель сам из совпавших и сам снимается;
 * - живой родитель, чья строка запуска каталог не называет, — тоже стенд, если он сам сирота, созданный
 *   после каталога стенда (`cmd /c`-запускатель, чей запустивший вышел), или это снимающий процесс
 *   (`selfPid`): так выше по цепочке — до первого сироты. Старше стенда — оболочка оператора, не стенд.
 * Отдельно — просмотрщик (`isViewer`): сирота чужого образа, называющий файл в корне стенда, не снимается.
 * Остальные — `spared`: живой родитель — не стенд.
 * `ctx`: `selfPid`, `rootCreated` (время создания каталога стенда, тики FILETIME), `leaf`, `caseFold`.
 */
export function splitOrphans(owned, table, slackMs = 0, ctx = {}) {
  const slack = BigInt(slackMs) * 10_000n;
  const byPid = new Map(table.map((row) => [row.pid, row]));
  const reused = (child, parent) =>
    parent.created > 0n && child.created > 0n && parent.created > child.created + slack;
  const isOrphanRow = (row) => {
    const parent = byPid.get(row.ppid);
    return row.ppid <= 1 || !parent || reused(row, parent);
  };
  const verdicts = new Map();
  const sparedBecause = new Map();
  const judge = (pid, trail = new Set()) => {
    if (verdicts.has(pid)) return verdicts.get(pid);
    const me = owned.get(pid);
    if (trail.has(pid)) return false;
    trail.add(pid);
    let verdict = parentVerdict(pid, me, trail);
    if (verdict && isViewer(me, ctx.leaf, ctx.caseFold)) {
      sparedBecause.set(
        pid,
        'detached viewer: a foreign image naming only a file in the stand root',
      );
      verdict = false;
    }
    verdicts.set(pid, verdict);
    return verdict;
  };
  const parentVerdict = (pid, me, trail) => {
    const parent = byPid.get(me.ppid);
    // Номер 1 и усыновитель (`reaper`): родитель умер, процесс усыновлён — на POSIX это и есть сирота.
    if (me.ppid <= 1 || me.ppid === pid || !parent || me.reaper) return 'parent gone';
    if (reused(me, parent)) return 'parent pid reused';
    const seen = new Set([pid]);
    for (let cur = me.ppid; cur && !seen.has(cur);) {
      seen.add(cur);
      if (cur === ctx.selfPid) return 'parent chain reaches the harness';
      if (owned.has(cur)) return judge(cur, trail) ? 'parent is a match' : false;
      const row = byPid.get(cur);
      if (!row) return false;
      if (isOrphanRow(row)) {
        const young = ctx.rootCreated !== undefined && row.created + slack >= ctx.rootCreated;
        return young ? 'parent is an orphan born after the stand dir' : false;
      }
      cur = row.ppid;
    }
    return false;
  };
  const killable = new Map();
  const spared = [];
  for (const [pid, me] of owned) {
    const verdict = judge(pid);
    if (verdict && me.created > 0n) killable.set(pid, me.created);
    else
      spared.push({
        pid,
        ppid: me.ppid,
        why: me.why,
        reason:
          sparedBecause.get(pid) ??
          (verdict
            ? 'creation time unknown'
            : `live parent pid ${me.ppid} does not name the stand`),
      });
  }
  return { killable, spared };
}

/** Время создания каталога стенда (тики FILETIME); `undefined` — файловая система его не отдаёт. */
function birthOf(root) {
  try {
    const ms = statSync(root).birthtimeMs;
    return ms > 0 ? filetimeFromMs(ms) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Снять процессы, называющие каталог стенда `root`, и тех, кого они породили. Синхронно — зовётся и из
 * `exit`. Итог: `found` — найденные (номер и чем доказано), `killed` — номера, по которым снятие
 * прошло, `left` — живые после снятия, `spared` — совпавшие с живым родителем-не-стендом (не
 * тронуты), `unknown` — поиск или снимок не прочитался.
 */
export function reapStandOwned(root, impl = {}) {
  const platform = impl.platform ?? process.platform;
  const leaf = basename(root);
  const result = { found: [], killed: [], left: [], spared: [] };
  const owned = (impl.readOwned ?? readOwned)(leaf, platform);
  if (owned === undefined)
    return { ...result, unknown: 'поиск процессов по каталогу стенда не ответил' };
  if (owned.size === 0) return result;
  const readTable =
    impl.readTable ?? (platform === 'win32' ? readProcessTable : readPosixProcessTable);
  const table = readTable();
  result.found = [...owned].map(([pid, hit]) => ({ pid, why: hit.why }));
  if (!table) return { ...result, unknown: 'снимка процессов нет' };
  const skip = selfAndAncestors(table, impl.selfPid ?? process.pid);
  const candidates = new Map([...owned].filter(([pid]) => !skip.has(pid)));
  // Время создания из CIM (микросекунды) и из таблицы процессов расходится на единицы тиков по 100 нс:
  // миллисекунды хватает, а номер, занятый заново, создан позже на много больше.
  const slackMs = platform === 'win32' ? 1 : WATCH_SLACK_MS;
  const { killable, spared } = splitOrphans(candidates, table, slackMs, {
    selfPid: impl.selfPid ?? process.pid,
    rootCreated: 'rootCreated' in impl ? impl.rootCreated : birthOf(root),
    leaf,
    caseFold: platform === 'win32',
  });
  result.spared = spared;
  if (killable.size === 0) return result;
  // Личность — из запроса, что нашёл совпадение; `killLeftovers` сверяет её со свежим снимком.
  result.killed = killLeftovers(
    killable,
    { slackMs, selfPid: impl.selfPid },
    { ...impl, readTable },
  );
  // Снятие асинхронно: процесс уходит из снимка не мгновенно.
  const wait =
    impl.wait ?? ((ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms));
  let left = alive(killable, readTable, slackMs);
  for (let round = 0; left.length > 0 && round < 6; round += 1) {
    wait(500);
    left = alive(
      left.map((l) => l.pid),
      readTable,
      slackMs,
      killable,
    );
  }
  result.left = left.map((l) => ({
    pid: l.pid,
    why: owned.get(l.pid)?.why ?? 'потомок найденного',
  }));
  return result;
}

/** Кто из `known` (`pid → created` или номера с картой) жив той же личностью. Снимка нет — живыми. */
function alive(known, readTable, slackMs, created = known) {
  const pids = known instanceof Map ? [...known.keys()] : known;
  const table = readTable();
  if (!table) return pids.map((pid) => ({ pid }));
  const slack = BigInt(slackMs) * 10_000n;
  const byPid = new Map(table.map((row) => [row.pid, row]));
  const live = [];
  for (const pid of pids) {
    const row = byPid.get(pid);
    const was = created.get(pid);
    if (!row || was === undefined) continue;
    const gap = row.created > was ? row.created - was : was - row.created;
    if (gap <= slack) live.push({ pid });
  }
  return live;
}
