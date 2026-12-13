import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { livePin, type LiveRoot } from '../../../../adapters/conformance/__fixtures__/live.ts';
import { stopSession } from '../../../../adapters/launcher/session-io.ts';
import { readJournalLines } from '../../../../journal/read-lines.ts';
import { newId } from '../../../../lib/ids/uuidv7.ts';
import { liveBase } from '../../../../platform/__fixtures__/clean-base.ts';
import { stopTree } from '../../../../platform/tree-stop.ts';
import { parseStubServerRef } from '../../../../routes/stub/stub.ts';
import { readSeats, seatsDirOf } from '../../../../verifier/queue/session.ts';
import type { SeatFile } from '../../../../verifier/queue/session.types.ts';
import { jsonLines, sizeOf } from '../../e2e/stand.ts';
import { materialiseProofRepo } from '../repos/repos.ts';
import type { ChildConfig, ChildNote, ChildTask, PlanStep } from './interventions.types.ts';

/**
 * Стенд вмешательств на стороне теста: синтетический репозиторий, дом ядра с маршрутом-заглушкой
 * (сценарий — `model-script.ts`), одноразовый дом CLI, свой каталог машины (места сеансов не
 * делятся с ядрами человека), процесс ядра с исполнителем продукта (`loop-child.ts`), команды
 * через настоящий API и уборка всего, что пережило ядро.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const CHILD = join(HERE, 'loop-child.ts');
const SCRIPT = join(HERE, 'model-script.ts');
export const ROUTE_ID = 'stub:proof';
export const MODELS = ['stub-model', 'stub-model-b'] as const;

export interface Stand {
  root: string;
  repo: string;
  home: string;
  cliHome: string;
  machine: string;
  trace: string;
  children: CoreChild[];
}

export function makeStand(prefix: string, steps: PlanStep[]): Stand {
  const root = realpathSync(mkdtempSync(join(liveBase(), prefix)));
  const repo = join(root, 'repo');
  materialiseProofRepo('synthetic', repo);
  const home = join(root, 'core');
  const cliHome = join(root, 'cli-home');
  const machine = join(root, 'machine');
  for (const dir of [
    home,
    machine,
    join(cliHome, 'AppData', 'Roaming'),
    join(cliHome, 'AppData', 'Local'),
  ])
    mkdirSync(dir, { recursive: true });
  const trace = join(root, 'stub-trace.jsonl');
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({
      routes: {
        stub: [
          {
            name: ROUTE_ID.split(':')[1],
            script: { module: SCRIPT, export: 'interventionScript', args: [{ root, steps }] },
            models: [...MODELS],
            trace,
          },
        ],
      },
    }),
  );
  return { root, repo, home, cliHome, machine, trace, children: [] };
}

/**
 * Первый запуск Qwen в пустом доме заводит хранилище расширений (`.qwen/extension-store`,
 * `extensions/extension-enablement.json`) — у человека оно давно есть, и второй запуск его не
 * трогает. Без прогрева защищённые корни шага видели бы эту разовую запись CLI как эффект шага.
 */
export function warmQwenHome(s: Stand): void {
  const pin = livePin({ home: s.cliHome } as LiveRoot);
  const run = spawnSync('qwen', ['extensions', 'list'], {
    cwd: s.cliHome,
    env: pin,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    windowsHide: true,
    timeout: 60_000,
  });
  if (run.status !== 0) throw new Error(`qwen warm-up failed: ${run.stderr}`);
  // Пустой `.qwen/skills`, который первый потоковый сеанс заводит сам, прогрева не требует:
  // защищённые корни не считают появившееся пустое дерево каталогов правкой слоя.
}

export interface CoreChild {
  runId: string;
  proc: ChildProcess;
  url: string;
  taskId: string | null;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  stderr: () => string;
}

const notesFile = (s: Stand): string => join(s.root, 'conduct.jsonl');

export function notesOf(s: Stand, runId: string): ChildNote[] {
  return jsonLines(notesFile(s)).filter((n) => n.runId === runId) as ChildNote[];
}

/** Процесс ядра: ждёт строку `boot` (и `task`, если задача заказана) этого запуска. */
export async function startCore(
  s: Stand,
  over: { scenario?: unknown; task?: ChildTask } = {},
): Promise<CoreChild> {
  const runId = randomUUID();
  const cfg: ChildConfig = {
    runId,
    home: s.home,
    cliHome: s.cliHome,
    out: s.root,
    routeId: ROUTE_ID,
    ...(over.scenario ? { scenario: over.scenario } : {}),
    ...(over.task ? { task: over.task } : {}),
  };
  const from = sizeOf(notesFile(s));
  const proc = spawn(
    process.execPath,
    [
      '--experimental-strip-types',
      '--no-warnings',
      CHILD,
      Buffer.from(JSON.stringify(cfg)).toString('base64url'),
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, AGENTDECK_CORE_MACHINE: s.machine },
    },
  );
  let stderr = '';
  proc.stderr?.setEncoding('utf8').on('data', (c: string) => (stderr += c));
  proc.stdout?.resume();
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) => {
    proc.on('exit', (code, signal) => done({ code, signal }));
  });
  const child: CoreChild = { runId, proc, url: '', taskId: null, exited, stderr: () => stderr };
  s.children.push(child);
  const mine = (): ChildNote[] =>
    jsonLines(notesFile(s), from).filter((n) => n.runId === runId) as ChildNote[];
  const ready = await until(
    () => {
      const got = mine();
      const error = got.find((n) => n.event === 'error');
      if (error) throw new Error(`core child failed: ${String(error.error)}`);
      if (proc.exitCode !== null) throw new Error(`core child exited: ${stderr.slice(-2000)}`);
      const boot = got.find((n) => n.event === 'boot');
      const task = got.find((n) => n.event === 'task');
      if (!boot || (over.task && !task)) return undefined;
      return { url: String(boot.url), taskId: task ? String(task.taskId) : null };
    },
    'core child boot',
    90_000,
  );
  child.url = ready.url;
  child.taskId = ready.taskId;
  return child;
}

/** Чистая остановка: файл остановки этого запуска, выход в срок — иначе SIGKILL и ошибка. */
export async function stopCore(s: Stand, child: CoreChild): Promise<void> {
  if (child.proc.exitCode !== null || child.proc.signalCode !== null) return;
  writeFileSync(join(s.root, `stop-${child.runId}`), '');
  const timer = setTimeout(() => child.proc.kill('SIGKILL'), 60_000);
  await child.exited;
  clearTimeout(timer);
}

/** Крах ядра: SIGKILL без чистой остановки (хосты сессий и серверы заглушки живут дальше). */
export async function killCore(child: CoreChild): Promise<void> {
  child.proc.kill('SIGKILL');
  await child.exited;
}

export async function until<T>(
  probe: () => T | undefined | Promise<T | undefined>,
  label: string,
  ms = 180_000,
): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const got = await probe();
    if (got !== undefined) return got;
    if (Date.now() > deadline) throw new Error(`timed out (${ms} ms) waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

// ── API ядра ───────────────────────────────────────────────────────────────────────────────

export interface CommandReply {
  status: number;
  body: Record<string, unknown>;
}

const tokenOf = (s: Stand): string => readFileSync(join(s.home, 'token'), 'utf8').trim();

/** Одноразовое число страницы — как его берёт панель перед командой. */
export async function mintNonce(
  s: Stand,
  url: string,
  page: string = newId(),
): Promise<{ nonce: string; page: string }> {
  const res = await fetch(`${url}/v1/nonce?page=${page}`, {
    headers: { authorization: `Bearer ${tokenOf(s)}` },
  });
  const { nonce } = (await res.json()) as { nonce: string };
  return { nonce, page };
}

/** Команда человека через `POST /v1/commands`; `cmdId` можно повторить (P47). */
export async function command(
  s: Stand,
  url: string,
  taskId: string,
  kind: string,
  fields: Record<string, unknown>,
  cmdId: string = newId(),
  proof?: { nonce: string; page: string },
): Promise<CommandReply> {
  const minted = proof ?? (await mintNonce(s, url));
  const res = await fetch(`${url}/v1/commands`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tokenOf(s)}`, 'content-type': 'application/json' },
    body: JSON.stringify({ cmdId, kind, target: { taskId }, fields, proof: minted }),
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

// ── Журнал, ворота, места ─────────────────────────────────────────────────────────────────

export function journalOf(s: Stand, taskId: string): JournalLine[] {
  return readJournalLines(join(s.home, 'tasks', taskId), taskId).lines as JournalLine[];
}

export function coreLog(s: Stand): Record<string, unknown>[] {
  return jsonLines(join(s.home, 'logs', 'core.jsonl'));
}

export const gateWaiting = (s: Stand, name: string): boolean =>
  existsSync(join(s.root, 'gates', `${name}.waiting`));

export function openGate(s: Stand, name: string): void {
  mkdirSync(join(s.root, 'gates'), { recursive: true });
  writeFileSync(join(s.root, 'gates', `${name}.open`), '');
}

export function seatsOf(s: Stand): SeatFile[] {
  const read = readSeats(seatsDirOf(join(s.machine, 'queue')));
  if ('unknown' in read) throw new Error(`seats unreadable: ${read.unknown}`);
  if (!('value' in read)) return [];
  return read.value;
}

export function git(cwd: string, args: string[]): string {
  const run = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr}`);
  return run.stdout;
}

/** Каталог рабочей копии единицы — из ссылки ресурса `copy` её журнала. */
export function copyDirOf(lines: readonly JournalLine[]): string | undefined {
  const copy = lines.find(
    (l) => l.kind === 'resource.created' && (l.data as { kind: string }).kind === 'copy',
  );
  if (!copy) return undefined;
  return (JSON.parse((copy.data as { ref: string }).ref) as { worktree: string }).worktree;
}

/** Хвост журнала для сообщения падения: без него красное на чужой машине не разобрать. */
export function tail(lines: readonly JournalLine[], n = 40): string {
  return lines
    .slice(-n)
    .map((l) => `${l.seq} ${l.kind} ${JSON.stringify(l.data).slice(0, 260)}`)
    .join('\n');
}

// ── Уборка ────────────────────────────────────────────────────────────────────────────────

/** Всё, что пережило ядро: процессы ядра, хосты сессий (дерево), серверы заглушки; затем корень. */
export async function sweepStand(s: Stand): Promise<string[]> {
  const swept: string[] = [];
  for (const child of s.children) await stopCore(s, child).catch(() => child.proc.kill('SIGKILL'));
  const tasks = join(s.home, 'tasks');
  for (const taskId of existsSync(tasks) ? readdirSync(tasks) : []) {
    const sessions = join(tasks, taskId, 'sessions');
    for (const sid of existsSync(sessions) ? readdirSync(sessions) : []) {
      const outcome = await stopSession(join(sessions, sid), 'tree').catch((error: unknown) => ({
        how: `error ${String(error)}`,
      }));
      swept.push(`session ${sid}: ${outcome.how}`);
    }
    for (const line of journalOf(s, taskId)) {
      if (line.kind !== 'resource.created') continue;
      const data = line.data as { kind: string; ref: string };
      if (data.kind !== 'stub-server') continue;
      const parsed = parseStubServerRef(data.ref);
      if ('unreadable' in parsed) continue;
      const report = await stopTree(parsed.identity).catch(() => undefined);
      swept.push(`stub ${parsed.port}: ${report ? 'stopped' : 'error'}`);
    }
  }
  if (!process.env.AGENTDECK_PROOF_KEEP)
    rmSync(s.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  return swept;
}
