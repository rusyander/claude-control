/**
 * Общее у проверок своей модели (check-local-models-core, плечо P11 прогона доказательства):
 * настоящая модель из каталога панели и её сборка llama-server, обёртка подставного
 * маршрутизатора ядра и чтение видеопамяти и процессов llama-server.
 */
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  filetimeFromMs,
  readPosixProcessTable,
  readProcessTable,
  REUSE_SLACK_MS,
} from '../../apps/server/src/lib/kill-tree.mjs';

export const KIT_REPO = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const IS_WIN = process.platform === 'win32';
export const FAKE_ROUTER = join(
  KIT_REPO,
  'apps/core/src/routes/local/own/__fixtures__/fake-router.mjs',
);
export const CATALOG_FILE = join(
  KIT_REPO,
  'apps/server/src/domains/local-models/data/catalog.json',
);
export const TEMPLATES_DIR = join(KIT_REPO, 'apps/server/src/domains/local-models/data/templates');

export function readCatalog() {
  return JSON.parse(readFileSync(CATALOG_FILE, 'utf8'));
}

/**
 * Настоящая модель каталога и последняя сборка llama-server панели (`<root>/runtime/llama-b*`).
 * `quant` нет — выбор человека из `state.json`, иначе квант каталога по умолчанию. Чего-то нет —
 * `{ missing: '<что именно>' }`, а не исключение: вызывающий печатает «Не проверено».
 */
export function resolveRealModel({ root = join(KIT_REPO, '.local-models'), tag, quant } = {}) {
  const catalog = readCatalog();
  const entry = catalog.models.find((item) => item.tag === tag);
  if (!entry) return { missing: `модели ${tag} нет в каталоге` };
  const choice = (() => {
    try {
      return JSON.parse(readFileSync(join(root, 'state.json'), 'utf8')).choices?.[tag] ?? {};
    } catch {
      return {};
    }
  })();
  const quantId = quant ?? choice.quant ?? entry.defaultQuant;
  const q = entry.quants.find((item) => item.id === quantId);
  if (!q) return { missing: `кванта ${quantId} у ${tag} нет в каталоге` };
  const runtime = join(root, 'runtime');
  const build = existsSync(runtime)
    ? readdirSync(runtime)
        .filter((name) => /^llama-b\d+$/.test(name))
        .sort()
        .at(-1)
    : undefined;
  const binary = build ? join(runtime, build, IS_WIN ? 'llama-server.exe' : 'llama-server') : '';
  const source = join(root, 'models', ...entry.repo.split('/'), q.file);
  if (!existsSync(source)) return { missing: `нет файла модели ${source}` };
  if (!binary || !existsSync(binary)) return { missing: `нет сборки llama-server в ${runtime}` };
  return { entry, quant: q, binary, source, build };
}

/**
 * Обёртка подставного маршрутизатора: задаёт окружение его раннеров и грузит `fake-router.mjs`.
 * - `vramDir` — каталог «памяти» раннеров (`<pid>.json`);
 * - `runnerBytes` — сколько «памяти» держит раннер (иначе размер файла модели);
 * - `runnerScript` — `{ module, export, args }`: сценарий модели раннера вместо ответа по умолчанию;
 * - `requestLog` — каждый запрос к маршрутизатору строкой JSON `{t, phase: in|out, m, p}`.
 * Возвращает `{ script, cmd }`: `node <script>` или (Windows) `.cmd`, которую ядро разбирает без cmd.exe.
 */
export function fakeRouterEntry({ work, vramDir, runnerBytes, runnerScript, requestLog }) {
  mkdirSync(work, { recursive: true });
  const script = join(work, 'fake-router.mjs');
  const lines = [
    '#!/usr/bin/env node',
    "import { appendFileSync, mkdirSync } from 'node:fs';",
    "import http from 'node:http';",
    "import { syncBuiltinESMExports } from 'node:module';",
    `process.env.FAKE_VRAM_DIR = ${JSON.stringify(vramDir)};`,
    'mkdirSync(process.env.FAKE_VRAM_DIR, { recursive: true });',
  ];
  if (runnerBytes !== undefined)
    lines.push(`process.env.FAKE_VRAM_BYTES = ${JSON.stringify(String(runnerBytes))};`);
  if (runnerScript) {
    lines.push(
      `process.env.FAKE_RUNNER_SCRIPT = ${JSON.stringify(JSON.stringify(runnerScript))};`,
      // Сценарий — модуль ядра на TS: раннеру нужен strip-types и на Node 22.6.
      "process.env.NODE_OPTIONS = `--experimental-strip-types --no-warnings ${process.env.NODE_OPTIONS ?? ''}`.trim();",
    );
  }
  if (requestLog) {
    // Запись запросов — подменой createServer до загрузки маршрутизатора: сам он не меняется.
    lines.push(
      `const LOG = ${JSON.stringify(requestLog)};`,
      'const note = (row) => appendFileSync(LOG, `${JSON.stringify(row)}\\n`);',
      'const original = http.createServer;',
      'http.createServer = (handler) => original((req, res) => {',
      "  const row = { m: req.method, p: req.url ?? '/' };",
      "  note({ t: Date.now(), phase: 'in', ...row });",
      "  res.once('close', () => note({ t: Date.now(), phase: 'out', ...row }));",
      '  handler(req, res);',
      '});',
      'syncBuiltinESMExports();',
    );
  }
  lines.push(`await import(${JSON.stringify(pathToFileURL(FAKE_ROUTER).href)});`, '');
  writeFileSync(script, lines.join('\n'));
  let cmd = script;
  if (IS_WIN) {
    cmd = join(work, 'llama-server.cmd');
    writeFileSync(cmd, `@echo off\r\nnode  "%~dp0\\fake-router.mjs" %*\r\n`);
  } else {
    chmodSync(script, 0o755);
  }
  return { script, cmd };
}

const readTableHere = () => (IS_WIN ? readProcessTable() : readPosixProcessTable()) ?? null;

/**
 * Живые раннеры подставного маршрутизатора: `<pid>.json` в каталоге «памяти», и номер всё ещё
 * принадлежит процессу, что его записал — создан не позже `writtenAt` (с запасом округления).
 * Номер, отданный системой другому процессу, раннером не считается (ни утечкой, ни «памятью»).
 * Снимок не прочитан (`null`) — только «жив ли номер», без сверки личности.
 */
export function liveFakeRunners(vramDir, table = readTableHere()) {
  if (!existsSync(vramDir)) return [];
  const byPid = table ? new Map(table.map((row) => [row.pid, row])) : null;
  const out = [];
  for (const name of readdirSync(vramDir).filter((n) => /^\d+\.json$/.test(n))) {
    const pid = Number(name.slice(0, -5));
    const note = runnerNoteOf(join(vramDir, name));
    if (!byPid) {
      if (alive(pid)) out.push({ pid, bytes: note.bytes });
      continue;
    }
    const row = byPid.get(pid);
    if (!row || !(row.created > 0n) || !Number.isFinite(note.writtenAt)) continue;
    if (row.created > filetimeFromMs(note.writtenAt + REUSE_SLACK_MS)) continue;
    out.push({ pid, bytes: note.bytes, created: row.created });
  }
  return out;
}

function runnerNoteOf(file) {
  try {
    const note = JSON.parse(readFileSync(file, 'utf8'));
    return { bytes: Number(note.bytes) || 0, writtenAt: Number(note.writtenAt) };
  } catch {
    return { bytes: 0, writtenAt: Number.NaN };
  }
}

export function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/** `nvidia-smi`: занято / всего / свободно, МиБ, суммой по картам; нет инструмента — `null`. */
export function nvidiaVram(run = execFileSync) {
  let out;
  try {
    out = run(
      'nvidia-smi',
      ['--query-gpu=memory.used,memory.total,memory.free', '--format=csv,noheader,nounits'],
      { encoding: 'utf8', windowsHide: true },
    );
  } catch {
    return null;
  }
  return parseNvidiaVram(out);
}

export function parseNvidiaVram(out) {
  const rows = String(out ?? '')
    .split(/\r?\n/)
    .map((line) => line.split(',').map((cell) => Number(cell.trim())))
    .filter((cells) => cells.length >= 3 && cells.slice(0, 3).every(Number.isFinite));
  if (rows.length === 0) return null;
  const sum = (i) => rows.reduce((acc, cells) => acc + cells[i], 0);
  return { usedMiB: sum(0), totalMiB: sum(1), freeMiB: sum(2), gpus: rows.length };
}

/** Процессы llama-server машины (`tasklist` / `ps`); не прочлось — `null`. */
export function llamaProcesses(run = execFileSync) {
  try {
    if (IS_WIN) {
      const out = run('tasklist', ['/FI', 'IMAGENAME eq llama-server.exe', '/FO', 'CSV', '/NH'], {
        encoding: 'utf8',
        windowsHide: true,
      });
      return parseTasklist(out);
    }
    const out = run('ps', ['-eo', 'pid=,comm='], { encoding: 'utf8' });
    return String(out)
      .split('\n')
      .map((line) => line.trim().split(/\s+/))
      .filter(([pid, name]) => pid && /^llama-server/.test(name ?? ''))
      .map(([pid, name]) => ({ pid: Number(pid), name }));
  } catch {
    return null;
  }
}

/** Строки CSV `tasklist /NH`; «INFO: No tasks…» — пусто. */
export function parseTasklist(out) {
  return String(out ?? '')
    .split(/\r?\n/)
    .map((line) => /^"([^"]+)","(\d+)"/.exec(line.trim()))
    .filter(Boolean)
    .map((m) => ({ pid: Number(m[2]), name: m[1] }));
}
