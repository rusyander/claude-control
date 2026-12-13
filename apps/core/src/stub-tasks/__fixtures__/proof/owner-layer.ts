import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import type { OwnerLayerManifest, OwnerLayerTarget } from './owner-layer.types.ts';

/**
 * P5 (этап 13): настоящий набор слоя человека — четвёртый набор P36. Копия его каталога конфига
 * сажается в одноразовый дом CLI стенда; настоящие каталоги не пишутся.
 *
 * Копируется ровно `CLAUDE.md`, `rules/`, `skills/`, `agents/`, `hooks/` и `settings.json`.
 * НИКОГДА — `.credentials.json`, `.claude.json`, `projects/`, история, `file-history/`, кэши и
 * `tools/`: в `tools/` лежит уборщик процессов, и без него хук SessionEnd копии не находит, чем
 * убивать (риск R5 — уборщик однажды снёс дерево процессов сессии). Из настроек выбрасываются
 * значения `env` и подключение плагинов (плагинов в копии нет, а их включение тянуло бы
 * маркетплейсы из сети); пути настоящего дома переносятся в одноразовый, адрес рабочей панели
 * человека — в мёртвый, чтобы хук ретрансляции не писал в неё.
 */
export const OWNER_LAYER_ENTRIES = ['CLAUDE.md', 'rules', 'skills', 'agents', 'hooks'] as const;
const SKIP = new Set(['node_modules', '.git']);
const DROPPED_KEYS: Record<string, string> = {
  enabledPlugins: 'plugins are not in the P5 copy list',
  extraKnownMarketplaces: 'a marketplace would be fetched from the network',
};

const slashes = (p: string): string => p.replace(/\\/g, '/');
const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Путь как шаблон: любой разделитель, без хвостового, граница сегмента после. */
const pathPattern = (p: string): string =>
  `${p
    .replace(/[\\/]+$/, '')
    .split(/[\\/]+/)
    .map(escape)
    .join('[\\\\/]+')}(?=[\\\\/"'\\s]|$)`;

/**
 * Переписчик строк настроек за ОДИН проход: каталог конфига раньше дома (он внутри дома), а
 * одноразовый дом сам лежит под настоящим (`%TEMP%` в профиле) — второй проход переписал бы уже
 * переписанное.
 */
export function ownerPathRewriter(t: OwnerLayerTarget): (text: string) => string {
  const re = new RegExp(
    `(${pathPattern(t.realConfig)})|(${pathPattern(t.realHome)})|(https?://(?:127\\.0\\.0\\.1|localhost):5178(?!\\d))`,
    'gi',
  );
  return (text) =>
    text.replace(re, (_m, config?: string, home?: string) =>
      config ? slashes(t.copyConfig) : home ? slashes(t.cliHome) : t.deadUrl,
    );
}

/** Настройки человека → настройки копии; манифест получает выброшенное и переписанное. */
export function ownerSettings(
  settings: Record<string, unknown>,
  t: OwnerLayerTarget,
  manifest: Pick<OwnerLayerManifest, 'droppedEnv' | 'droppedKeys' | 'rewritten'>,
): Record<string, unknown> {
  const rewrite = ownerPathRewriter(t);
  const seen = new Set<string>();
  const walk = (value: unknown): unknown => {
    if (typeof value === 'string') {
      const next = rewrite(value);
      if (next !== value && !seen.has(value)) {
        seen.add(value);
        manifest.rewritten.push({ from: value, to: next });
      }
      return next;
    }
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === 'object')
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v)]));
    return value;
  };
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(settings)) {
    if (key === 'env') {
      manifest.droppedEnv.push(...Object.keys((value as Record<string, unknown>) ?? {}).sort());
      continue;
    }
    if (key in DROPPED_KEYS) {
      manifest.droppedKeys[key] = DROPPED_KEYS[key]!;
      continue;
    }
    out[key] = walk(value);
  }
  return out;
}

function copyTree(from: string, to: string, root: string, files: string[]): void {
  const stat = lstatSync(from);
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    for (const name of readdirSync(from))
      if (!SKIP.has(name)) copyTree(join(from, name), join(to, name), root, files);
    return;
  }
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
  files.push(slashes(relative(root, to)));
}

/** Сажает набор человека из `t.realConfig` в `t.copyConfig`; отдаёт манифест посадки. */
export function plantOwnerLayer(t: OwnerLayerTarget): OwnerLayerManifest {
  const manifest: OwnerLayerManifest = {
    files: [],
    droppedEnv: [],
    droppedKeys: {},
    rewritten: [],
  };
  mkdirSync(t.copyConfig, { recursive: true });
  for (const entry of OWNER_LAYER_ENTRIES) {
    const from = join(t.realConfig, entry);
    if (existsSync(from)) copyTree(from, join(t.copyConfig, entry), t.copyConfig, manifest.files);
  }
  const settingsFile = join(t.realConfig, 'settings.json');
  if (existsSync(settingsFile)) {
    const settings = JSON.parse(readFileSync(settingsFile, 'utf8')) as Record<string, unknown>;
    writeFileSync(
      join(t.copyConfig, 'settings.json'),
      `${JSON.stringify(ownerSettings(settings, t, manifest), null, 2)}\n`,
    );
    manifest.files.push('settings.json');
  }
  manifest.files.sort();
  return manifest;
}
