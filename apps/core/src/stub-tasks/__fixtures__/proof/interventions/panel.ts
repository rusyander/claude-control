import { spawn, type ChildProcess } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

/**
 * Панель стенда вмешательств — настоящая прокладка `proxy-host.ts` (та же сборка, что у сервера
 * панели: `registerCoreProxyRoutes`, дом ядра из `AGENTDECK_CORE_HOME`) отдельным процессом, а
 * доверенным звеном её делает настоящий `hop-recorder.mjs` (как `keepalive` после перезапуска,
 * P131). Тот же приём, что в `bootstrap/p131-trusted-hops.integration.test.ts`.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER = resolve(HERE, '../../../../../../server');
const PROXY_HOST = join(SERVER, 'src/routes/core-proxy/__fixtures__/proxy-host.ts');
const RECORDER = join(SERVER, 'src/lib/hop-recorder.mjs');

export interface Panel {
  port: number;
  pid: number;
  proc: ChildProcess;
  exited: Promise<unknown>;
}

export function startPanel(coreHome: string): Promise<Panel> {
  const proc = spawn(
    process.execPath,
    ['--experimental-strip-types', '--no-warnings', PROXY_HOST],
    {
      cwd: SERVER,
      env: { ...process.env, AGENTDECK_CORE_HOME: coreHome, AGENTDECK_HOP_RECORD: undefined },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  proc.stderr?.resume();
  const exited = new Promise((done) => proc.once('exit', done));
  return new Promise((done, fail) => {
    const timer = setTimeout(() => fail(new Error('panel proxy did not start')), 60_000);
    const lines = createInterface({ input: proc.stdout as NodeJS.ReadableStream });
    lines.on('line', (line) => {
      if (!line.startsWith('{"port"')) return;
      clearTimeout(timer);
      lines.close();
      proc.stdout?.resume();
      const got = JSON.parse(line) as { port: number; pid: number };
      done({ port: got.port, pid: got.pid, proc, exited });
    });
  });
}

/** Запись звеньев настоящим рекордером: прежний набор заменяется этими pid. */
export function recordHops(coreHome: string, pids: number[]): Promise<unknown[]> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [RECORDER, ...pids.map(String)], {
      env: { ...process.env, AGENTDECK_CORE_HOME: coreHome },
      stdio: ['ignore', 'pipe', 'inherit'],
      windowsHide: true,
    });
    let out = '';
    child.stdout?.on('data', (chunk: Buffer) => (out += chunk.toString()));
    child.once('error', fail);
    child.once('exit', () => done(JSON.parse(out) as unknown[]));
  });
}

/** Жёсткая смерть панели посреди шага (перезапуск сервера панели). */
export async function killPanel(panel: Panel): Promise<void> {
  if (panel.proc.exitCode === null && panel.proc.signalCode === null) panel.proc.kill('SIGKILL');
  await panel.exited;
}

/** Запрос через панель: `/api/core/<path>` → `/v1/<path>` ядра с токеном панели. */
export async function viaPanel(
  panel: Panel,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`http://127.0.0.1:${panel.port}/api/core/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    ...(body === undefined
      ? {}
      : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}
