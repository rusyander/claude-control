#!/usr/bin/env node
/**
 * Лок-файл синтетического воркспейса (`synthetic/pnpm-lock.yaml.tmpl`) — подмножество лок-файла
 * агентдека: те же версии и те же снимки зависимостей, поэтому `pnpm install --offline
 * --frozen-lockfile` берёт всё из локального хранилища pnpm без сети (у кэша метаданных нет
 * половины пакетов — разрешить версии заново офлайн нельзя, проверено 10.11).
 *
 * Запуск: `node apps/core/src/stub-tasks/__fixtures__/proof/repos/lockfile.mjs` из корня. Пишет
 * шаблон заново; sha базы `synthetic` в `manifest.json` после этого сдвинется — `repos.test.ts`
 * красный, пока sha не обновлён руками (дрейф виден, а не проглочен).
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAllDocuments, stringify } from 'yaml';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..', '..', '..', '..', '..', '..');
const TEMPLATES = join(HERE, 'synthetic');

// pnpm ≥11 пишет в лок документ окружения (packageManagerDependencies) рядом с документом
// зависимостей; подмножество строится из документа зависимостей — у его корневого импортёра есть
// devDependencies.
const source = parseAllDocuments(readFileSync(join(ROOT, 'pnpm-lock.yaml'), 'utf8'))
  .map((doc) => doc.toJS())
  .find((doc) => doc?.importers?.['.']?.devDependencies);
if (!source) throw new Error('pnpm-lock.yaml: no dependency document with root devDependencies');

/** Версия из агентдека для `name` с точной версией `pin`: строка снимка вместе с пирами. */
function pinned(name, pin) {
  for (const importer of Object.values(source.importers)) {
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      const dep = importer[field]?.[name];
      if (dep && dep.version.split('(')[0] === pin) return dep.version;
    }
  }
  throw new Error(`${name}@${pin}: not in the agentdeck lockfile`);
}

function manifests() {
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name === 'package.json.tmpl') out.push(p);
    }
  };
  walk(TEMPLATES);
  return out.sort();
}

const importers = {};
const roots = [];
for (const file of manifests()) {
  const dir = relative(TEMPLATES, dirname(file)).replace(/\\/g, '/') || '.';
  const pkg = JSON.parse(readFileSync(file, 'utf8'));
  const entry = {};
  for (const field of ['dependencies', 'devDependencies']) {
    const deps = pkg[field];
    if (!deps) continue;
    entry[field] = {};
    for (const name of Object.keys(deps).sort()) {
      const specifier = deps[name];
      if (specifier.startsWith('workspace:')) {
        const target = `packages/${name.split('/')[1]}`;
        const rel = relative(dir === '.' ? '' : dir, target).replace(/\\/g, '/');
        entry[field][name] = { specifier, version: `link:${rel}` };
        continue;
      }
      const version = pinned(name, specifier);
      entry[field][name] = { specifier, version };
      roots.push(`${name}@${version}`);
    }
  }
  importers[dir] = entry;
}

/** Ключ снимка → ключ пакета: версия без суффикса пиров. */
function packageKey(snapshotKey) {
  const at = snapshotKey.indexOf('@', 1);
  const paren = snapshotKey.indexOf('(', at);
  return paren < 0 ? snapshotKey : snapshotKey.slice(0, paren);
}

const seen = new Set();
const queue = [...roots];
while (queue.length > 0) {
  const key = queue.shift();
  if (seen.has(key)) continue;
  if (!(key in source.snapshots)) throw new Error(`snapshot missing: ${key}`);
  seen.add(key);
  const snap = source.snapshots[key] ?? {};
  for (const field of ['dependencies', 'optionalDependencies']) {
    for (const [name, version] of Object.entries(snap[field] ?? {}))
      queue.push(`${name}@${version}`);
  }
}

const snapshots = {};
const packages = {};
for (const key of [...seen].sort()) {
  snapshots[key] = source.snapshots[key] ?? {};
  const pk = packageKey(key);
  if (!(pk in source.packages)) throw new Error(`package missing: ${pk}`);
  packages[pk] = source.packages[pk];
}
const sortedPackages = Object.fromEntries(
  Object.keys(packages)
    .sort()
    .map((k) => [k, packages[k]]),
);

const lock = {
  lockfileVersion: source.lockfileVersion,
  settings: source.settings,
  importers,
  packages: sortedPackages,
  snapshots,
};
const text = stringify(lock, { lineWidth: 0, singleQuote: true }).replace(/\r/g, '');
writeFileSync(join(TEMPLATES, 'pnpm-lock.yaml.tmpl'), text);
console.log(
  `pnpm-lock.yaml.tmpl: ${Object.keys(sortedPackages).length} packages, ${seen.size} snapshots`,
);
