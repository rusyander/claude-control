// Silent auto-format of the edited file (PostToolUse on Write/Edit). Runs the project's own
// formatter ONLY when it is actually configured (local prettier / gofmt / ruff). Always silent
// — success and failure alike — so nothing lands in context.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, parse } from 'node:path';

function findUp(startDir, probe) {
  let dir = startDir;
  const { root } = parse(startDir);
  for (;;) {
    const hit = probe(dir);
    if (hit) return hit;
    if (dir === root) return null;
    dir = dirname(dir);
  }
}

const quiet = { timeout: 10000, stdio: ['ignore', 'ignore', 'ignore'] };

const PRETTIER_CONFIGS = [
  '.prettierrc',
  '.prettierrc.json',
  '.prettierrc.json5',
  '.prettierrc.yaml',
  '.prettierrc.yml',
  '.prettierrc.toml',
  '.prettierrc.js',
  '.prettierrc.cjs',
  '.prettierrc.mjs',
  '.prettierrc.ts',
  'prettier.config.js',
  'prettier.config.cjs',
  'prettier.config.mjs',
  'prettier.config.ts',
];
const OTHER_FORMATTER_CONFIGS = [
  '.oxfmtrc.json',
  '.oxfmtrc.jsonc',
  'biome.json',
  'biome.jsonc',
  'dprint.json',
];

// 'prettier' | 'other' | null — the formatter whose config sits nearest above the file.
function nearestFormatter(startDir) {
  return findUp(startDir, (dir) => {
    if (OTHER_FORMATTER_CONFIGS.some((n) => existsSync(join(dir, n)))) return 'other';
    if (PRETTIER_CONFIGS.some((n) => existsSync(join(dir, n)))) return 'prettier';
    const pkg = join(dir, 'package.json');
    if (existsSync(pkg)) {
      try {
        if (JSON.parse(readFileSync(pkg, 'utf8')).prettier !== undefined) return 'prettier';
      } catch {
        /* unreadable package.json: keep walking */
      }
    }
    return null;
  });
}

// true when the file is new to git, or its HEAD version is already ruff-format clean.
function pyFileFormattedAtHead(filePath) {
  const dir = dirname(filePath);
  let head;
  try {
    const rel = execFileSync('git', ['ls-files', '--full-name', '--error-unmatch', filePath], {
      cwd: dir,
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString()
      .trim();
    head = execFileSync('git', ['show', `HEAD:${rel}`], {
      cwd: dir,
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return true; // untracked / outside git: nothing to add noise to
  }
  try {
    execFileSync('ruff', ['format', '--check', '--quiet', '--stdin-filename', filePath, '-'], {
      cwd: dir,
      input: head,
      timeout: 10000,
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    return true;
  } catch {
    return false;
  }
}

export default function formatOnEdit(input) {
  const filePath = String(input?.tool_input?.file_path ?? '');
  if (!filePath || !existsSync(filePath)) return null;
  const ext = extname(filePath).toLowerCase();
  try {
    if (
      [
        '.ts',
        '.tsx',
        '.js',
        '.jsx',
        '.json',
        '.css',
        '.scss',
        '.md',
        '.mjs',
        '.cjs',
        '.vue',
      ].includes(ext)
    ) {
      // Prettier's JS entry via node directly, never through a shell: shell:true quoted nothing,
      // so a path with a space silently failed and a crafted filename reached the shell line.
      const entry = findUp(dirname(filePath), (dir) => {
        for (const rel of [join('bin', 'prettier.cjs'), 'bin-prettier.js']) {
          const p = join(dir, 'node_modules', 'prettier', rel);
          if (existsSync(p)) return p;
        }
        return null;
      });
      // Only with a local prettier — it honours the project's own config/ignore. Big files pay
      // seconds per save for a convenience; leave them to the project's own format script.
      // cwd = the project that owns that prettier: `.prettierignore` is read from cwd, and a session
      // that had cd'd elsewhere formatted a file the project ignores.
      const root = entry && entry.slice(0, entry.lastIndexOf('node_modules'));
      // Prettier only where the nearest formatter config IS prettier's: a package moved to oxfmt kept
      // prettier in node_modules (eslint-config-prettier pulls it), and config-less prettier ran on its
      // defaults and rewrote a whole file to double quotes mid-rebase.
      if (
        entry &&
        nearestFormatter(dirname(filePath)) === 'prettier' &&
        statSync(filePath).size <= 64 * 1024
      )
        execFileSync(process.execPath, [entry, '--write', '--ignore-unknown', filePath], {
          ...quiet,
          cwd: root,
        });
    } else if (ext === '.go') {
      execFileSync('gofmt', ['-w', filePath], quiet);
    } else if (ext === '.py') {
      // ruff format only where the project already formats with it: the committed version of the file
      // must pass `ruff format --check`. A repo that runs only `ruff check` got whole-file reformat noise
      // in an MR diff. New files are formatted.
      if (pyFileFormattedAtHead(filePath))
        execFileSync('ruff', ['format', '--quiet', filePath], quiet);
    }
  } catch {
    /* silent: formatting is a convenience, not a gate */
  }
  return null;
}
