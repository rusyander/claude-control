import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Fact } from '@agentdeck/contracts/core/facts';
import { readFact } from '../../lib/facts/read-fact.ts';
import { currentOs, type OsKind } from '../os-kind.ts';

/**
 * Входы проверки вне git (D§3.2 `inputs`, D§3.3): `.env*`, скрытые lock-файлы установленных
 * зависимостей, объявленные записью файлы. Отсутствие — тоже значение (`absent`): появившийся
 * `.env.local` меняет ключ. Нечитаемый вход — исключение, ключ `unknown` и прогон (04:55): ключ
 * без входа, который не прочитался, совпал бы со старым и повторил чужой исход.
 */

/** Каталог больше — его отпечаток не считается целиком; без молчаливой половины. */
const DIR_CAP = 2_000;
const SKIP_DIRS: ReadonlySet<string> = new Set(['node_modules', '.git']);

const sha = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex');

const isDir = (abs: string): boolean =>
  statSync(abs, { throwIfNoEntry: false })?.isDirectory() === true;

const segmentRe = (seg: string): RegExp =>
  new RegExp(`^${seg.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);

/**
 * Шаблон с маской в любом звене (A1-F03): `*` — часть одного имени, `**` — ноль и больше
 * каталогов. Раньше маска понималась только в последнем звене: `cfg/**\/*.json` и `svc-*\/x.env`
 * не давали ни одной строки, правка там не двигала ключ, и решение повторяло старый зелёный.
 * Под маской в ключ идут только найденные пути: появившийся файл — новая строка. Больше
 * `DIR_CAP` — исключение (ключ `unknown` → прогон), никогда молчаливая половина.
 */
function expand(top: string, pattern: string): string[] {
  if (!pattern.includes('*')) return [pattern];
  const segs = pattern.split('/').filter((s) => s !== '' && s !== '.');
  const out = new Set<string>();
  let dirs = 0;
  const child = (rel: string, name: string): string => (rel ? `${rel}/${name}` : name);
  const walk = (rel: string, i: number): void => {
    if (out.size > DIR_CAP || (dirs += 1) > DIR_CAP * 10)
      throw new Error(`input pattern over ${DIR_CAP} matches: ${pattern}`);
    const seg = segs[i] as string;
    const last = i === segs.length - 1;
    const abs = rel ? join(top, rel) : top;
    if (seg === '**') {
      if (last) throw new Error(`input pattern ends in **: ${pattern}`);
      walk(rel, i + 1);
      if (!isDir(abs)) return;
      for (const entry of readdirSync(abs, { withFileTypes: true }))
        if (entry.isDirectory() && !SKIP_DIRS.has(entry.name)) walk(child(rel, entry.name), i);
      return;
    }
    const names = seg.includes('*')
      ? isDir(abs)
        ? readdirSync(abs).filter((n) => segmentRe(seg).test(n))
        : []
      : [seg];
    for (const name of names) {
      const next = child(rel, name);
      if (last) {
        if (statSync(join(top, next), { throwIfNoEntry: false })) out.add(next);
      } else if (isDir(join(top, next))) walk(next, i + 1);
    }
  };
  walk('', 0);
  return [...out].sort();
}

/**
 * Отпечаток каталога-входа. Ссылка внутри (A1-F09) читается насквозь: проверка прочтёт то, на что
 * она указывает, — правка за ссылкой двигает ключ. Висячая ссылка — значение `dangling`, а не
 * пропуск; петля ссылок обходится один раз (предки по настоящему пути).
 */
function dirDigest(abs: string): string {
  const rows: string[] = [];
  const push = (row: string): void => {
    rows.push(row);
    if (rows.length > DIR_CAP) throw new Error(`input dir over ${DIR_CAP} files: ${abs}`);
  };
  const walk = (dir: string, rel: string, ancestors: ReadonlySet<string>): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      const full = join(dir, entry.name);
      let kind: 'dir' | 'file' | 'other' = entry.isDirectory()
        ? 'dir'
        : entry.isFile()
          ? 'file'
          : 'other';
      if (entry.isSymbolicLink()) {
        const target = statSync(full, { throwIfNoEntry: false });
        if (!target) {
          push(`${path}:dangling`);
          continue;
        }
        kind = target.isDirectory() ? 'dir' : target.isFile() ? 'file' : 'other';
      }
      if (kind === 'file') push(`${path}:${sha(readFileSync(full))}`);
      else if (kind === 'dir') {
        const real = realpathSync(full);
        if (ancestors.has(real)) push(`${path}:loop`);
        else walk(full, path, new Set([...ancestors, real]));
      }
    }
  };
  walk(abs, '', new Set([realpathSync(abs)]));
  return `dir:${sha(rows.join('\n'))}`;
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Отпечаток состояния установки pnpm (`node_modules/.modules.yaml`) без того, что своё у каждой
 * копии (настоящий прогон этапа 13 ts-l-03): `prunedAt` — время установки, `virtualStoreDir` —
 * абсолютный путь копии. С ними одна и та же установка давала в копиях преемника и интеграции
 * разные ключи одной записи на одном дереве (`inputs` 0ccccbf7 и 6514a9eb), запись соседа там
 * «устаревала». Ключ по-прежнему двигают состав пакетов, версии, связчик — копии одного
 * репозитория делят записи, как и задумано ключом (`verifier/key/key.ts`).
 */
export function installStateText(text: string, top: string, os: OsKind = currentOs()): string {
  // Регистр пути не различает Windows: на Linux `/Work` и `/work` — разные каталоги, и чужой
  // путь другого регистра в отпечатке остаётся как есть.
  const flags = os === 'win32' ? 'gi' : 'g';
  const roots = new Set<string>();
  // Короткое имя Windows (`RUSYAN~1`) pnpm пишет длинным: настоящий путь — `realpathSync.native`.
  for (const root of [top, realOr(top, realpathSync), realOr(top, realpathSync.native)]) {
    roots.add(root);
    roots.add(root.replace(/\\/g, '/'));
    roots.add(JSON.stringify(root).slice(1, -1));
  }
  let out = text
    .split('\n')
    .filter((line) => !/^\s*"?prunedAt"?\s*:/.test(line))
    .join('\n');
  for (const root of [...roots].sort((a, b) => b.length - a.length))
    if (root) out = out.replace(new RegExp(escapeRe(root), flags), '<copy>');
  return out;
}

function realOr(path: string, real: (p: string) => string): string {
  try {
    return real(path);
  } catch {
    return path;
  }
}

const isInstallState = (rel: string): boolean =>
  rel === 'node_modules/.modules.yaml' || rel.endsWith('/node_modules/.modules.yaml');

/** `путь → sha256 | dir:<sha> | absent` для каждого шаблона; пути от корня копии через `/`. */
export function inputDigests(
  top: string,
  patterns: readonly string[],
): Promise<Fact<Record<string, string>>> {
  return readFact('git.tree', () => {
    const out: Record<string, string> = {};
    for (const pattern of [...new Set(patterns)].sort()) {
      const files = expand(top, pattern);
      if (files.length === 0 && !pattern.includes('*')) out[pattern] = 'absent';
      for (const rel of files) {
        const abs = join(top, rel);
        const stats = statSync(abs, { throwIfNoEntry: false });
        if (!stats) out[rel] = 'absent';
        else if (stats.isDirectory()) out[rel] = dirDigest(abs);
        else if (isInstallState(rel))
          out[rel] = sha(installStateText(readFileSync(abs, 'utf8'), top));
        else out[rel] = sha(readFileSync(abs));
      }
    }
    return out;
  });
}
