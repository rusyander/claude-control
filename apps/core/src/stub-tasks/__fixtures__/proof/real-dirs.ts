import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Снимок настоящих каталогов CLI человека (P5): mtime/размер каталога и записей до глубины
 * `depth`, ТОЛЬКО `lstat`/`readdir` — ничего не создаётся и не пишется. Тот же приём, что
 * `snapshotRealProviderDirs` в `tools/qa/throwaway-stand.mjs` (ядру `tools/` недоступен —
 * depcruise `core-tools-only-copied`), и тот же список шума живой сессии Claude человека.
 */
export type DirSnapshot = Record<string, string>;

/** Что живая сессия Claude Code человека пишет сама, пока идёт проверка (пути от дома, `/`). */
export const LIVE_SESSION_CHURN: readonly RegExp[] = [
  /\/\.claude\.json(\.[^/]*)?$/,
  /\/\.claude\/(history\.jsonl|backups|cache|sessions|projects|todos|shell-snapshots|statsig|session-env|file-history|debug|ide|plans|paste-cache|telemetry)(\/|$)/,
  /\/\.claude\/agentdeck(\/(state\.json|server\.log))?$/,
  /\/\.claude\/\.git(\/|$)/,
  /\/\.claude\/\.last-cleanup$/,
  /\/\.claude\/plugins(\/(cache|marketplaces|known_marketplaces\.json)(\/|$)|$)/,
  /\/\.claude\/(policy-limits\.json(\.stamp\.json)?|remote-settings\.json)$/,
  /\/\.claude$/,
];

/** Каталоги `~/.claude*` человека — те, что набор P5 обязан оставить как были. */
export function realClaudeDirs(home: string): string[] {
  let top: string[];
  try {
    top = readdirSync(home);
  } catch {
    return [];
  }
  return top.filter((name) => name.startsWith('.claude')).map((name) => join(home, name));
}

export function snapshotDirs(dirs: readonly string[], depth = 2): DirSnapshot {
  const entries: DirSnapshot = {};
  const visit = (path: string, level: number): void => {
    let stat;
    try {
      stat = lstatSync(path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      entries[path] = code === 'ENOENT' ? 'absent' : `unreadable:${code}`;
      return;
    }
    entries[path] = `${stat.mtimeMs}:${stat.size}`;
    if (level >= depth || !stat.isDirectory()) return;
    let names: string[];
    try {
      names = readdirSync(path);
    } catch {
      return;
    }
    for (const name of names) visit(join(path, name), level + 1);
  };
  for (const dir of dirs) visit(dir, 0);
  return entries;
}

/** Записи, что изменились, появились или пропали, кроме шума `ignore`. */
export function diffDirs(
  before: DirSnapshot,
  after: DirSnapshot,
  ignore: readonly RegExp[] = LIVE_SESSION_CHURN,
): { path: string; before: string; after: string }[] {
  const paths = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...paths]
    .filter((p) => (before[p] ?? 'absent') !== (after[p] ?? 'absent'))
    .filter((p) => !ignore.some((re) => re.test(p.replaceAll('\\', '/'))))
    .sort()
    .map((p) => ({ path: p, before: before[p] ?? 'absent', after: after[p] ?? 'absent' }));
}
