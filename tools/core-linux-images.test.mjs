/**
 * Имена образов `tools/core-linux.mjs` (`core-linux-images.mjs`). Образ с тем же тегом не
 * пересобирается, поэтому всё, от чего зависит его содержимое, обязано стоять в теге:
 *
 * - ядро и ядро с CLI — только пин pnpm корня (`packageManager`) и версии CLI: слои CLI и Go
 *   (гигабайты из сети) не пересобираются при смене эталона или слоя доступа;
 * - рабочие образы — ещё пин pnpm синтетического репозитория эталона, отпечаток его lockfile (пакеты
 *   запечены в хранилище) и ревизия слоя доступа;
 * - образы `--engine` и `--clis` несут тег рабочего образа целиком.
 *
 *   node --test tools/core-linux-images.test.mjs
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BASE_ALIAS,
  CLI_PINS,
  CONTAINER_PREFIX,
  coreLinuxImages,
  fixtureLockDigest,
  fixturePnpmVersion,
  GO_PIN,
  IMAGE_RECIPE,
  namesOfCopy,
  orphanContainers,
  staleImageTags,
  SYNTHETIC_DIR,
  worktreePaths,
} from './core-linux-images.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const LOCK = "lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n";
const CLIS = `-clis-g${CLI_PINS.gemini}-k${CLI_PINS.kimi}-c${CLI_PINS.claude}-q${CLI_PINS.qwen}-go${GO_PIN}`;

/** Корень-заготовка: `package.json` с пином; шаблоны синтетики — если заданы пин и/или lockfile. */
function fakeRoot(t, rootPin, fixture = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'core-linux-images-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ packageManager: `pnpm@${rootPin}` }));
  const synthetic = join(dir, SYNTHETIC_DIR);
  if (fixture.pin !== undefined || fixture.lock !== undefined)
    mkdirSync(synthetic, { recursive: true });
  if (fixture.pin !== undefined) {
    writeFileSync(
      join(synthetic, 'package.json.tmpl'),
      `{\n  "name": "ledgerly",\n  "packageManager": "pnpm@${fixture.pin}",\n  "private": true\n}\n`,
    );
  }
  if (fixture.lock !== undefined)
    writeFileSync(join(synthetic, 'pnpm-lock.yaml.tmpl'), fixture.lock);
  return dir;
}

const digestOf = (text) => createHash('sha256').update(text).digest('hex').slice(0, 8);

test('the working tag carries the root pin, the fixture pin, the lockfile digest and the revision', (t) => {
  const dir = fakeRoot(t, '12.21.0', { pin: '10.28.0', lock: LOCK });
  assert.equal(fixturePnpmVersion(dir), '10.28.0');
  assert.equal(fixtureLockDigest(dir), digestOf(LOCK));
  const images = coreLinuxImages(dir);
  assert.equal(images.core, 'agentdeck-core-linux:22-pnpm12.21.0');
  assert.equal(images.clisCore, `${images.core}${CLIS}`);
  assert.equal(
    images.image,
    `agentdeck-core-linux:22-pnpm12.21.0-fx10.28.0-l${digestOf(LOCK)}-${IMAGE_RECIPE}`,
  );
  assert.equal(images.engine, `${images.image}-engine`);
  assert.equal(images.clis, `${images.image}${CLIS}`);
});

test('a changed fixture pin gives other working images over the same cores', (t) => {
  const a = coreLinuxImages(fakeRoot(t, '12.21.0', { pin: '10.28.0', lock: LOCK }));
  const b = coreLinuxImages(fakeRoot(t, '12.21.0', { pin: '10.29.1', lock: LOCK }));
  assert.notEqual(a.image, b.image);
  assert.notEqual(a.clis, b.clis);
  // Слои CLI и Go стоят на ядре: смена эталона их не пересобирает.
  assert.equal(a.core, b.core);
  assert.equal(a.clisCore, b.clisCore);
});

test('a changed fixture lockfile gives other working images over the same cores', (t) => {
  const a = coreLinuxImages(fakeRoot(t, '12.21.0', { pin: '10.28.0', lock: LOCK }));
  const b = coreLinuxImages(
    fakeRoot(t, '12.21.0', { pin: '10.28.0', lock: `${LOCK}packages: {}\n` }),
  );
  assert.notEqual(a.image, b.image);
  assert.notEqual(a.clis, b.clis);
  assert.equal(a.core, b.core);
  assert.equal(a.clisCore, b.clisCore);
});

test('the lockfile digest ignores line endings: a CRLF checkout names the same image', (t) => {
  const lf = fakeRoot(t, '12.21.0', { pin: '10.28.0', lock: LOCK });
  const crlf = fakeRoot(t, '12.21.0', { pin: '10.28.0', lock: LOCK.replace(/\n/g, '\r\n') });
  assert.equal(fixtureLockDigest(crlf), fixtureLockDigest(lf));
  assert.equal(coreLinuxImages(crlf).image, coreLinuxImages(lf).image);
});

test('a changed root pin gives other cores', (t) => {
  const a = coreLinuxImages(fakeRoot(t, '12.21.0', { pin: '10.28.0', lock: LOCK }));
  const b = coreLinuxImages(fakeRoot(t, '12.22.0', { pin: '10.28.0', lock: LOCK }));
  assert.notEqual(a.core, b.core);
  assert.notEqual(a.clisCore, b.clisCore);
});

test('no synthetic templates: no fixture pin, no digest, the tag goes without fx and l parts', (t) => {
  const dir = fakeRoot(t, '12.21.0');
  assert.equal(fixturePnpmVersion(dir), null);
  assert.equal(fixtureLockDigest(dir), null);
  assert.equal(coreLinuxImages(dir).image, `agentdeck-core-linux:22-pnpm12.21.0-${IMAGE_RECIPE}`);
});

test('orphans: only run containers whose host pid is dead; live runs and foreign names stay', () => {
  const live = new Set([process.pid, 4242]);
  const names = [
    `${CONTAINER_PREFIX}${process.pid}-1795089009053`,
    `${CONTAINER_PREFIX}4242-1795089613108`,
    `${CONTAINER_PREFIX}65988-1795089009053`,
    `${CONTAINER_PREFIX}65988-x`,
    'agentdeck-core-linux-engine-1',
    'humo-media-local-api-1',
  ];
  assert.deepEqual(
    orphanContainers(names, (pid) => live.has(pid)),
    [`${CONTAINER_PREFIX}65988-1795089009053`],
  );
  // Без подмены — настоящая проверка pid: свой процесс жив.
  assert.deepEqual(orphanContainers([`${CONTAINER_PREFIX}${process.pid}-1`]), []);
});

test('in this repository the tag names the synthetic template pin and its lockfile digest', () => {
  const declared = /"packageManager"\s*:\s*"pnpm@([\d.]+)"/.exec(
    readFileSync(join(ROOT, SYNTHETIC_DIR, 'package.json.tmpl'), 'utf8'),
  );
  assert.ok(declared, 'the synthetic template declares packageManager');
  assert.equal(fixturePnpmVersion(ROOT), declared[1]);
  const lock = readFileSync(join(ROOT, SYNTHETIC_DIR, 'pnpm-lock.yaml.tmpl'), 'utf8');
  const digest = digestOf(lock.replace(/\r\n/g, '\n'));
  assert.ok(
    coreLinuxImages(ROOT).image.includes(`-fx${declared[1]}-l${digest}-`),
    coreLinuxImages(ROOT).image,
  );
});

test('worktree paths come from the porcelain list, a prunable entry is not a live copy', () => {
  const porcelain = [
    'worktree C:/work/agentdeck',
    'HEAD ab443d137',
    'branch refs/heads/main',
    '',
    'worktree C:/work/s13-fix-gate',
    'HEAD ab443d137',
    'detached',
    '',
    'worktree V:/wt/gone-wt',
    'HEAD 5d134b015',
    'branch refs/heads/old',
    'prunable gitdir file points to non-existent location',
    '',
  ].join('\r\n');
  assert.deepEqual(worktreePaths(porcelain), ['C:/work/agentdeck', 'C:/work/s13-fix-gate']);
});

test('stale tags: only own tags no live copy computes; the alias and dangling ones stay', () => {
  const present = [
    'agentdeck-core-linux:22-pnpm12.21.0-fx10.28.0-lfcfc6fbe-r2',
    'agentdeck-core-linux:22-pnpm12.21.0',
    'agentdeck-core-linux:22-pnpm12.21.0-fx10.28.0-r2',
    'agentdeck-core-linux:22-engine',
    BASE_ALIAS,
    'agentdeck-core-linux:<none>',
    'postgres:17',
  ];
  const copies = [
    { path: 'C:/a', names: ['agentdeck-core-linux:22-pnpm12.21.0-fx10.28.0-lfcfc6fbe-r2'] },
    { path: 'C:/b', names: ['agentdeck-core-linux:22-pnpm12.21.0'] },
  ];
  assert.deepEqual(staleImageTags(present, copies), {
    refused: null,
    remove: ['agentdeck-core-linux:22-pnpm12.21.0-fx10.28.0-r2', 'agentdeck-core-linux:22-engine'],
  });
});

test('stale tags: one copy with unknown names removes nothing and is named', () => {
  const present = ['agentdeck-core-linux:22-engine', 'agentdeck-core-linux:22-pnpm12.21.0'];
  const copies = [
    { path: 'C:/a', names: ['agentdeck-core-linux:22-pnpm12.21.0'] },
    { path: 'C:/s18-wt', names: null },
  ];
  assert.deepEqual(staleImageTags(present, copies), { refused: 'C:/s18-wt', remove: [] });
});

test('a copy names its images by its own module; without it or with a broken one — unknown', (t) => {
  // Настоящий путь: отдельный процесс импортирует модуль этой копии.
  assert.deepEqual(namesOfCopy(ROOT), Object.values(coreLinuxImages(ROOT)));
  const old = mkdtempSync(join(tmpdir(), 'core-linux-old-copy-'));
  t.after(() => rmSync(old, { recursive: true, force: true }));
  assert.equal(namesOfCopy(old), null);
  mkdirSync(join(old, 'tools'));
  writeFileSync(join(old, 'tools', 'core-linux-images.mjs'), 'throw new Error("broken");\n');
  assert.equal(namesOfCopy(old), null);
  writeFileSync(
    join(old, 'tools', 'core-linux-images.mjs'),
    'export const coreLinuxImages = () => ({ image: 42 });\n',
  );
  assert.equal(namesOfCopy(old), null);
});
