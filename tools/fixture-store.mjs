#!/usr/bin/env node
/**
 * Хранилище pnpm для синтетического репозитория эталона ядра (`SYNTHETIC_DIR`). Тесты эталона
 * ставят синтетику `pnpm install --offline --frozen-lockfile`, ядро ставит её копии
 * `--prefer-offline`; синтетика закреплена на своём pnpm (`packageManager`), и при другом мажоре
 * у корня её хранилище — отдельное (pnpm 10 — v10, pnpm 12 — v11). `pnpm install` корня его не
 * наполняет: на свежей машине и на чистом раннере CI офлайн-установка падает
 * (ERR_PNPM_NO_OFFLINE_TARBALL), а установка копии качает сотни пакетов дольше, чем живые тесты
 * ждут шаг. Здесь зелено было только от хранилища, оставшегося с прежних прогонов.
 *
 * `warmFixtureStore` проверяет хранилище офлайн (`pnpm fetch --offline` по lockfile синтетики) и
 * только при промахе качает пакеты (`pnpm fetch`). Удачная проверка ставит метку в
 * `node_modules/.cache` с пином и отпечатком lockfile — следующий прогон не тратит на проверку
 * секунды; смена эталона меняет имя метки, переустановка корня её стирает. globalSetup ядра
 * (`apps/core/vitest.config.ts`) зовёт `setup` — им покрыт любой запуск: CI, `pnpm core:test`,
 * блок «Тесты», контейнер `core-linux.mjs`.
 *
 *   node tools/fixture-store.mjs [--force] [--store-dir <каталог>]
 */
// Первым: починка fs.rmSync (Node 23.0–24.13, Windows) до загрузки остального кода — временный
// каталог проверки с нелатинскими буквами в пути иначе молча остаётся на диске.
import '../packages/fs-repair/src/install.mjs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Шаблоны синтетического репозитория эталона: свой пин pnpm (`packageManager`) и свой lockfile. */
export const SYNTHETIC_DIR = 'apps/core/src/stub-tasks/__fixtures__/proof/repos/synthetic';
const SYNTHETIC_PACKAGE = `${SYNTHETIC_DIR}/package.json.tmpl`;
const SYNTHETIC_LOCK = `${SYNTHETIC_DIR}/pnpm-lock.yaml.tmpl`;
const SYNTHETIC_WORKSPACE = `${SYNTHETIC_DIR}/pnpm-workspace.yaml.tmpl`;
const STAMPS = 'node_modules/.cache/agentdeck-fixture-store';

function readOrNull(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/**
 * pnpm синтетического репозитория эталона: corepack и самоустановка pnpm берут версию из
 * `packageManager` каталога, и без неё на месте офлайн-установка падает раньше, чем pnpm прочтёт
 * `--offline`. Нет шаблона или пина — `null`.
 */
export function fixturePnpmVersion(root) {
  const text = readOrNull(join(root, SYNTHETIC_PACKAGE));
  const match = text && /"packageManager"\s*:\s*"pnpm@([\d.]+)/.exec(text);
  return match ? match[1] : null;
}

/**
 * Отпечаток lockfile синтетики (8 знаков sha256, переводы строк приведены к LF): по нему названы
 * образ `core-linux.mjs` с запечённым хранилищем и метка прогретого хранилища здесь. Нет
 * lockfile — `null`.
 */
export function fixtureLockDigest(root) {
  const text = readOrNull(join(root, SYNTHETIC_LOCK));
  if (text === null) return null;
  return createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex').slice(0, 8);
}

/**
 * Окружение без настроек pnpm родителя: под `pnpm exec` в нём `npm_config_*` корня (на Windows
 * имена в верхнем регистре), и дочерний pnpm остаётся на версии корня вместо пина синтетики —
 * наполнилось бы не то хранилище.
 */
export function childEnv(env = process.env) {
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => !/^(npm_|pnpm_config_)/i.test(key)),
  );
}

const quoteWin = (arg) => (/^[\w.:\\/=@-]+$/.test(arg) ? arg : `"${arg.replace(/"/g, '""')}"`);

/** pnpm в каталоге; на Windows это `pnpm.cmd`, поэтому через оболочку одной строкой. */
function runPnpm(args, cwd, env) {
  const options = { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 20 * 60_000 };
  const r =
    process.platform === 'win32'
      ? spawnSync(['pnpm', ...args.map(quoteWin)].join(' '), { ...options, shell: true })
      : spawnSync('pnpm', args, options);
  return {
    code: r.status ?? 1,
    out: `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? `\n${r.error.message}` : ''}`,
  };
}

/** Корень синтетики для `pnpm fetch`: пин, lockfile и список пакетов воркспейса. */
function materialise(root) {
  const dir = mkdtempSync(join(tmpdir(), 'agentdeck-fixture-store-'));
  writeFileSync(join(dir, 'package.json'), readFileSync(join(root, SYNTHETIC_PACKAGE)));
  writeFileSync(join(dir, 'pnpm-lock.yaml'), readFileSync(join(root, SYNTHETIC_LOCK)));
  const workspace = readOrNull(join(root, SYNTHETIC_WORKSPACE));
  if (workspace !== null) writeFileSync(join(dir, 'pnpm-workspace.yaml'), workspace);
  return dir;
}

/**
 * Состояние после вызова: `absent` — шаблонов синтетики нет; `stamped` — метка есть, pnpm не
 * запускался; `warm` — хранилище уже полное; `filled` — пакеты докачаны. Хранилище не наполнилось —
 * исключение с хвостом вывода pnpm, метка не ставится.
 */
export function warmFixtureStore({
  root = ROOT,
  storeDir,
  force = false,
  env = process.env,
  pnpm = runPnpm,
} = {}) {
  const pin = fixturePnpmVersion(root);
  const digest = fixtureLockDigest(root);
  if (!pin || !digest) return { state: 'absent' };
  const store = storeDir
    ? `-s${createHash('sha256').update(resolve(storeDir)).digest('hex').slice(0, 8)}`
    : '';
  const stamp = join(root, STAMPS, `pnpm${pin}-l${digest}${store}`);
  if (!force && existsSync(stamp)) return { state: 'stamped', stamp };

  const dir = materialise(root);
  try {
    const extra = storeDir ? ['--store-dir', resolve(storeDir)] : [];
    const clean = childEnv(env);
    let state = 'warm';
    let r = pnpm(['fetch', '--offline', ...extra], dir, clean);
    if (r.code !== 0) {
      state = 'filled';
      r = pnpm(['fetch', ...extra], dir, clean);
    }
    if (r.code !== 0) {
      throw new Error(
        `[fixture-store] pnpm@${pin} fetch for ${SYNTHETIC_DIR} failed (exit ${r.code}):\n${r.out.trim().split('\n').slice(-12).join('\n')}`,
      );
    }
    mkdirSync(dirname(stamp), { recursive: true });
    writeFileSync(stamp, `${new Date().toISOString()} ${state}\n`);
    return { state, stamp };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * globalSetup ядра. Не наполнилось (нет сети, а хранилище пустое) — громкое предупреждение и
 * прогон дальше: падение здесь уронило бы сотни файлов, которым синтетика не нужна, а тесты эталона
 * сами покажут ERR_PNPM_NO_OFFLINE_TARBALL.
 */
export function setup() {
  const started = Date.now();
  try {
    const { state } = warmFixtureStore();
    if (state === 'filled' || state === 'warm') {
      console.log(`[fixture-store] ${state} in ${Date.now() - started} ms (${SYNTHETIC_DIR})`);
    }
  } catch (error) {
    console.warn(
      `${error.message}\n[fixture-store] proof tests that install the synthetic repo offline will fail`,
    );
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--store-dir');
  try {
    const result = warmFixtureStore({
      force: args.includes('--force'),
      storeDir: at >= 0 ? args[at + 1] : undefined,
    });
    console.log(`[fixture-store] ${result.state}${result.stamp ? ` ${result.stamp}` : ''}`);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
