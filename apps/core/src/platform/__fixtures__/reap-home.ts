import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { currentOs, hasValue, type Fact, type OsKind } from '../os-kind.ts';
import { livenessIn } from '../process-identity.ts';
import { osProcessTable, type ProcessIdentity } from '../process-table.ts';
import { powershellExe, runTool } from '../run-tool.ts';
import { stopTree, type TreeStopDeps } from '../tree-stop.ts';

/**
 * Снятие отвязанных процессов ядра под одним каталогом — для тестов и сред прогона ядра (этап 10,
 * зона C, проход 6). Хост сессии и хост звеньев запускаются отвязанными, чтобы пережить перезапуск
 * ядра (P10, P123): ни конец теста, ни конец прогона их не уносят. Без снятия они жили днями и
 * держали свои каталоги (`vc-*\hop-crash-*`, `%ProgramData%\agentdeck-live\vl-*`, 02–03.11).
 *
 * Кого снимаем — только по записям, которые пишет само ядро ПОД этим каталогом, никогда по имени:
 * `host.json` (хост сессии и его CLI), каждый `procs.json` (строки `servers[]` — хост звеньев,
 * серверы заглушки; `cores[]` — ядро), строки `session.started` журналов задач и их
 * `resource.created` вида `stub-server` (сервер маршрута-заглушки этапа 11 записан только там,
 * личность — в ссылке ресурса; 07.11 прерванный прогон оставил такие серверы жить). Снимается
 * личность (номер + старт): освободившийся номер мог достаться чужому процессу. Хост звеньев
 * человека (`~/.agentdeck/core`) сюда не попадает, пока каталог не его.
 */

/** Глубже записей ядра нет: `tasks/<задача>/sessions/<сессия>/base-probe/host.json` под домом в стенде. */
const DEPTH = 10;
const SKIP = new Set(['.git', 'node_modules']);

export interface ReapedIdentity extends ProcessIdentity {
  role: 'host' | 'cli' | 'hop-host' | 'server' | 'core';
  record: string;
}

const readJson = (path: string): unknown => {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch {
    return undefined;
  }
};

const field = (value: unknown, key: string): unknown =>
  value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;

/**
 * Личность сервера заглушки из ссылки ресурса `http://127.0.0.1:N/?dialect=…&pid=…&start=…`
 * (`stubServerRef` маршрута; разбор здесь свой — платформа маршруты не импортирует).
 */
function stubServerIdentity(ref: unknown): { pid: number; start: string } | undefined {
  if (typeof ref !== 'string') return undefined;
  try {
    const url = new URL(ref);
    return { pid: Number(url.searchParams.get('pid')), start: url.searchParams.get('start') ?? '' };
  } catch {
    return undefined;
  }
}

/** Записи ядра под `root`: файлы `host.json`, `procs.json`, `journal.jsonl` (ссылки не обходятся). */
function recordsUnder(root: string, depth = 0, out: string[] = []): string[] {
  if (depth > DEPTH) return out;
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP.has(entry.name)) recordsUnder(path, depth + 1, out);
    } else if (
      entry.isFile() &&
      (entry.name === 'host.json' || entry.name === 'procs.json' || entry.name === 'journal.jsonl')
    ) {
      out.push(path);
    }
  }
  return out;
}

export function coreIdentitiesUnder(root: string): ReapedIdentity[] {
  const found = new Map<string, ReapedIdentity>();
  const add = (pid: unknown, start: unknown, role: ReapedIdentity['role'], record: string) => {
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return;
    if (typeof start !== 'string' || start === '') return;
    found.set(`${pid}:${start}`, { pid, start, role, record });
  };
  for (const path of recordsUnder(root)) {
    if (path.endsWith('host.json')) {
      const record = readJson(path);
      add(field(field(record, 'host'), 'pid'), field(field(record, 'host'), 'start'), 'host', path);
      add(
        field(field(record, 'child'), 'pid'),
        field(field(record, 'child'), 'start'),
        'cli',
        path,
      );
    } else if (path.endsWith('procs.json')) {
      const procs = readJson(path);
      const servers = field(procs, 'servers');
      for (const row of Array.isArray(servers) ? servers : []) {
        const role = field(row, 'kind') === 'hop-host' ? 'hop-host' : 'server';
        add(field(row, 'pid'), field(row, 'pidStart'), role, path);
      }
      const cores = field(procs, 'cores');
      for (const row of Array.isArray(cores) ? cores : []) {
        add(field(row, 'pid'), field(row, 'pidStart'), 'core', path);
      }
    } else {
      let text: string;
      try {
        text = readFileSync(path, 'utf8');
      } catch {
        continue;
      }
      for (const raw of text.split('\n')) {
        if (!raw.includes('"session.started"') && !raw.includes('"resource.created"')) continue;
        let line: unknown;
        try {
          line = JSON.parse(raw) as unknown;
        } catch {
          continue;
        }
        const data = field(line, 'data');
        if (field(line, 'kind') === 'session.started') {
          add(field(data, 'hostPid'), field(data, 'hostStart'), 'host', path);
          add(field(data, 'cliPid'), field(data, 'cliStart'), 'cli', path);
        } else if (
          field(line, 'kind') === 'resource.created' &&
          field(data, 'kind') === 'stub-server'
        ) {
          const server = stubServerIdentity(field(data, 'ref'));
          if (server) add(server.pid, server.start, 'server', path);
        }
      }
    }
  }
  return [...found.values()];
}

export interface ReapReport {
  found: ReapedIdentity[];
  /** Кто жив той же личностью после снятия (или чью остановку не удалось подтвердить). */
  residual: ProcessIdentity[];
  unknown?: string;
}

/**
 * Снять всё, что ядро записало под `root`, деревом (CLI хоста — потомок, его дети — тоже).
 * Ядро — первым: живое ядро подняло бы снятый хост заново.
 */
export async function reapCoreProcessesUnder(
  root: string,
  deps: TreeStopDeps = {},
): Promise<ReapReport> {
  const found = coreIdentitiesUnder(root);
  const order: ReapedIdentity['role'][] = ['core', 'host', 'hop-host', 'server', 'cli'];
  const sorted = [...found].sort((a, b) => order.indexOf(a.role) - order.indexOf(b.role));
  const residual: ProcessIdentity[] = [];
  const doubts: string[] = [];
  // Одно чтение таблицы на весь снос: остановка дерева читает её заново на каждую личность (~0,75 с
  // на Windows), а личностей за прогон набора — под сотню на каталог, почти все уже мертвы (уборка
  // шла 131 с после итога vitest, 11.11). Мёртвый корень дерева не даёт, и без метки поиска его
  // остановка ничего не снимала бы. Таблица не прочиталась — снимается каждая, как раньше. Зомби —
  // мёртв (P12): на Linux остановленный хост висит зомби, пока его родитель не собрал код (22.11).
  const table = await (deps.source ?? osProcessTable(deps.os ?? currentOs())).read();
  const live = hasValue(table)
    ? sorted.filter((id) => livenessIn(table.value, id) === 'alive')
    : sorted;
  for (const id of live) {
    const report = await stopTree(
      { pid: id.pid, start: id.start },
      { graceMs: 1_000, killWaitMs: 2_000 },
      deps,
    );
    for (const left of report.residual)
      if (!residual.some((r) => r.pid === left.pid && r.start === left.start)) residual.push(left);
    if (report.unknown) doubts.push(`${id.role} ${id.pid}: ${report.unknown}`);
  }
  return { found, residual, ...(doubts.length > 0 ? { unknown: doubts.join('; ') } : {}) };
}

export interface CommandLineRow {
  pid: number;
  command: string;
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Номера процессов, чья командная строка называет каталог `name` сегментом пути: перед именем —
 * разделитель, после — разделитель, кавычка, пробел или конец строки (`vl-abc` не ловит `vl-abcd`).
 * На Windows без учёта регистра: короткая 8.3 и длинная форма пути дают тот же хвост `mkdtemp`.
 */
export function pidsNaming(
  rows: readonly CommandLineRow[],
  name: string,
  os: OsKind = currentOs(),
): number[] {
  const segment = new RegExp(
    `[\\\\/]${escapeRegExp(name)}(?=[\\\\/"'\\s]|$)`,
    os === 'win32' ? 'i' : '',
  );
  return rows.filter((row) => segment.test(row.command)).map((row) => row.pid);
}

/** Командные строки всех процессов ОС. Win32 — CIM (строку PEB `process.title` не трогает). */
export async function readCommandLines(os: OsKind = currentOs()): Promise<Fact<CommandLineRow[]>> {
  if (os === 'linux') {
    const rows: CommandLineRow[] = [];
    for (const entry of readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const command = readFileSync(join('/proc', entry, 'cmdline'), 'utf8').replace(/\0/g, ' ');
        rows.push({ pid: Number(entry), command });
      } catch {
        // Процесс ушёл между обходом и чтением.
      }
    }
    return { value: rows };
  }
  // Имя каталога в сценарий не входит: иначе запрос сам попал бы в свою выборку.
  const run =
    os === 'win32'
      ? await runTool(
          powershellExe(),
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId)`t$($_.CommandLine)" }',
          ],
          { timeoutMs: 60_000, maxBuffer: 16 * 1024 * 1024 },
        )
      : await runTool('ps', ['-axww', '-o', 'pid=,command='], { timeoutMs: 30_000 });
  if (!run.ok) return { unknown: `command lines: ${run.reason}` };
  const rows: CommandLineRow[] = [];
  for (const line of run.stdout.split(/\r?\n/)) {
    const match = os === 'win32' ? /^(\d+)\t(.*)$/.exec(line) : /^\s*(\d+)\s+(.*)$/.exec(line);
    if (match) rows.push({ pid: Number(match[1]), command: match[2]! });
  }
  return rows.length > 0 ? { value: rows } : { unknown: 'command lines: no rows' };
}

export interface NamingDeps extends TreeStopDeps {
  commandLines?: () => Promise<Fact<CommandLineRow[]>>;
}

/**
 * Страховка уборки, когда записи под каталогом прогона уже нет: тест снёс свой стенд целиком
 * (`rmSync(root)`) вместе с `host.json`, а хост, не ушедший по остановке сессии под нагрузкой
 * (подключение не ответило, хост пережил срок), остался жить — уборка по записям его не видит
 * (12.11: хосты с настоящим CLI жили с 01:29, 15:38 и 16:37; хранитель с поддельным роутером — после
 * уборки, упавшей по сроку). Хост сессии получает каталог сессии аргументом, хранитель и роутер —
 * пути внутри temp прогона, поэтому уникальное имя каталога прогона (хвост `mkdtemp`) есть в их
 * командной строке и нет ни у одного чужого процесса. Снимается деревом по личности из таблицы;
 * сам процесс уборки и его родитель не трогаются.
 */
export async function reapProcessesNaming(
  dir: string,
  deps: NamingDeps = {},
): Promise<{ stopped: ProcessIdentity[]; residual: ProcessIdentity[]; unknown?: string }> {
  const os = deps.os ?? currentOs();
  const lines = await (deps.commandLines ?? (() => readCommandLines(os)))();
  if (!hasValue(lines))
    return { stopped: [], residual: [], unknown: 'unknown' in lines ? lines.unknown : 'absent' };
  const own = new Set([process.pid, process.ppid]);
  const pids = pidsNaming(lines.value, basename(dir), os).filter((pid) => !own.has(pid));
  if (pids.length === 0) return { stopped: [], residual: [] };
  const table = await (deps.source ?? osProcessTable(os)).read();
  if (!hasValue(table)) return { stopped: [], residual: [], unknown: 'process table unread' };
  const stopped: ProcessIdentity[] = [];
  const residual: ProcessIdentity[] = [];
  const doubts: string[] = [];
  for (const pid of pids) {
    const row = table.value.find((r) => r.pid === pid);
    if (!row || row.zombie) continue;
    const report = await stopTree(
      { pid, start: row.start },
      { graceMs: 1_000, killWaitMs: 2_000 },
      deps,
    );
    stopped.push({ pid, start: row.start });
    for (const left of report.residual)
      if (!residual.some((r) => r.pid === left.pid && r.start === left.start)) residual.push(left);
    if (report.unknown) doubts.push(`${pid}: ${report.unknown}`);
  }
  return { stopped, residual, ...(doubts.length > 0 ? { unknown: doubts.join('; ') } : {}) };
}

/** Всё, что прогон оставил под своим каталогом: сначала по записям ядра, затем по командной строке. */
export async function reapRunDir(dir: string): Promise<void> {
  await reapCoreProcessesUnder(dir).catch(() => undefined);
  await reapProcessesNaming(dir).catch(() => undefined);
}
