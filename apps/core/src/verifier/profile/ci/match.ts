import { commandStem } from '../../../platform/build-wrappers.ts';
import type { CiSignature, DetectedCheck } from '../profile.types.ts';
import { baseName, resolveRel } from '../view.ts';
import type { CheckEntry, CheckRegistry } from '@agentdeck/contracts/core/records';
import type { CiCommand, CiDropped, CiScan } from './ci.types.ts';

/**
 * Сопоставление команды CI с найденной проверкой — по сигнатуре, не по тексту целиком:
 * `pnpm -r test`, `pnpm run test`, `npx turbo run test`, `turbo test` и `nx run-many -t test` —
 * один и тот же `test`.
 */

const PMS = new Set(['npm', 'pnpm', 'yarn', 'bun']);

export function normaliseBinary(bin: string): string {
  const name = commandStem(baseName(bin.replace(/\\/g, '/')));
  if (name === 'gradlew') return 'gradle';
  if (name === 'mvnw') return 'mvn';
  if (name === 'python3') return 'python';
  return name;
}

/**
 * Слова сигнатуры: бинарь (семейство), затем слова без флагов, шаблонов и путей; обёртки
 * `uv run` / `poetry run` / `pipenv run` сняты, `python -m pytest` ≡ `pytest`.
 */
export function matchWords(argv: readonly string[]): string[] {
  const words: string[] = [];
  argv.forEach((a, i) => {
    if (i === 0) words.push(normaliseBinary(a));
    else if (!a.startsWith('-') && !a.includes('{') && !a.includes('/') && a !== '.') words.push(a);
  });
  while (['uv', 'poetry', 'pipenv'].includes(words[0] ?? '') && words[1] === 'run') {
    words.splice(0, 2);
    if (words[0]) words[0] = normaliseBinary(words[0]);
  }
  if (words[0] === 'python' && words[1] === 'pytest') words.shift();
  return words;
}

interface ScriptHit {
  scripts: string[];
  scope: 'root' | 'packages';
}

const VALUE_FLAGS = new Set([
  '--filter',
  '-F',
  '--workspace',
  '--scope',
  '--dir',
  '-C',
  '--prefix',
  '--cwd',
]);
const PACKAGE_FLAGS = /^(-r|--recursive|--filter|-F|--workspace|--workspaces|-ws|--scope)(=|$)/;
/** Подкоманды turbo, которые не задачи: `turbo test` — задача, `turbo prune` — нет. */
const TURBO_COMMANDS = new Set([
  'run',
  'prune',
  'login',
  'logout',
  'link',
  'unlink',
  'daemon',
  'gen',
  'generate',
  'info',
  'ls',
  'query',
  'telemetry',
  'watch',
  'boundaries',
  'scan',
  'bin',
]);

function turboTasks(rest: readonly string[]): string[] {
  const scripts: string[] = [];
  for (const a of rest) {
    if (a.startsWith('-')) break;
    scripts.push(a);
  }
  return scripts;
}

/** Команда менеджера пакетов или turbo / nx → какие скрипты она гоняет и в каком охвате. */
export function scriptHit(argv: readonly string[]): ScriptHit | null {
  const bin = normaliseBinary(argv[0] ?? '');
  const at = (name: string): number =>
    argv.findIndex((a, i) => i > 0 && normaliseBinary(a) === name);
  const turbo = bin === 'turbo' ? 0 : at('turbo');
  if (turbo >= 0) {
    const next = argv[turbo + 1];
    if (next === 'run') return { scripts: turboTasks(argv.slice(turbo + 2)), scope: 'packages' };
    // turbo 2: `turbo test` — то же, что `turbo run test`.
    if (next !== undefined && !next.startsWith('-') && !TURBO_COMMANDS.has(next))
      return { scripts: turboTasks(argv.slice(turbo + 1)), scope: 'packages' };
  }
  const nx = bin === 'nx' ? 0 : at('nx');
  if (nx >= 0) {
    const rest = argv.slice(nx + 1);
    const scripts: string[] = [];
    rest.forEach((a, i) => {
      if (a === '-t' || a === '--target' || a === '--targets')
        for (const v of rest.slice(i + 1)) {
          if (v.startsWith('-')) break;
          scripts.push(...v.split(','));
        }
      const eq = /^--targets?=(.+)$/.exec(a);
      if (eq) scripts.push(...(eq[1] as string).split(','));
      if (rest[0] === 'run' && i === 1 && a.includes(':')) scripts.push(a.split(':')[1] as string);
    });
    return scripts.length > 0 ? { scripts, scope: 'packages' } : null;
  }
  if (!PMS.has(bin)) return null;
  const words: string[] = [];
  let packages = false;
  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i] as string;
    if (PACKAGE_FLAGS.test(a)) packages = true;
    // `-w` у npm — пакет воркспейса (со значением), у pnpm — корень воркспейса (без значения).
    if (a === '-w' && bin === 'npm') {
      packages = true;
      i += 1;
      continue;
    }
    if (a.startsWith('-')) {
      if (VALUE_FLAGS.has(a)) i += 1;
      continue;
    }
    words.push(a);
  }
  if (words[0] === 'workspaces' && (words[1] === 'foreach' || words[1] === 'run')) {
    packages = true;
    words.splice(0, words[1] === 'run' ? 1 : 2);
  }
  // `yarn workspace <имя> <скрипт>` — скрипт одного пакета.
  if (bin === 'yarn' && words[0] === 'workspace') {
    packages = true;
    words.splice(0, 2);
  }
  if (words[0] === 'run' || words[0] === 'run-script') words.shift();
  const script = words[0];
  if (!script || ['install', 'ci', 'i', 'add', 'exec', 'dlx', 'x', 'build:deps'].includes(script))
    return null;
  return { scripts: [script === 't' ? 'test' : script], scope: packages ? 'packages' : 'root' };
}

/** Слова проверки — подпоследовательность слов команды при том же бинаре. */
function wordsMatch(entry: readonly string[], cmd: readonly string[]): boolean {
  if (entry.length === 0 || entry[0] !== cmd[0]) return false;
  let j = 1;
  for (let i = 1; i < cmd.length && j < entry.length; i += 1) if (cmd[i] === entry[j]) j += 1;
  return j === entry.length;
}

function signatureMatches(sig: CiSignature, cmd: CiCommand, strictRoot: boolean): boolean {
  if (strictRoot && sig.root !== cmd.cwd) return false;
  if (sig.kind === 'script') {
    const hit = scriptHit(cmd.argv);
    return hit !== null && hit.scripts.includes(sig.script);
  }
  return wordsMatch(sig.words, matchWords(cmd.argv));
}

/** Селекторы пакетов `--filter` / `-F` (pnpm, turbo) — значения по порядку. */
export function filterSelectors(argv: readonly string[]): string[] {
  const out: string[] = [];
  argv.forEach((a, i) => {
    const eq = /^--filter=(.*)$/.exec(a);
    if (eq) out.push(eq[1] as string);
    else if ((a === '--filter' || a === '-F') && argv[i + 1] !== undefined)
      out.push(argv[i + 1] as string);
  });
  return out;
}

type Units = CheckRegistry['units'];

/** Снятая проверка пакетов за частичным селектором: узкий прогон члена, её скрипт, выбранные единицы. */
export interface CiPartial {
  filter: NonNullable<CheckEntry['filter']>;
  script: string;
  units: string[];
}

/** Селектор, который понимаем: имя (с `*`) или `./каталог`, с `!` или без; иначе — null. */
function selectorUnits(
  sel: string,
  units: readonly string[],
  all: Units,
  cwd: string,
): string[] | null {
  const body = sel.startsWith('!') ? sel.slice(1) : sel;
  if (body === '' || /[{}[\]^]|\.\.\./.test(body)) return null;
  if (body.startsWith('./')) {
    if (body.includes('*')) return null;
    const dir = resolveRel(cwd, body);
    return dir === null ? null : units.filter((u) => all[u]?.paths[0] === dir);
  }
  const re = new RegExp(`^${body.replace(/[.+?()|\\$]/g, '\\$&').replace(/\*/g, '.*')}$`);
  return units.filter((u) => re.test(u));
}

/**
 * Какие единицы корня `root` выбирает команда пакетов (семантика pnpm: есть включения —
 * их объединение, иначе все; минус исключения `!`). `null` — селектор не понят.
 */
function selectedUnits(
  selectors: readonly string[],
  root: string,
  all: Units,
  cwd: string,
): { units: string[]; every: boolean } | { unknown: string } {
  const own = Object.keys(all)
    .filter((u) => {
      const dir = all[u]?.paths[0];
      return dir !== undefined && (root === '' || dir === root || dir.startsWith(`${root}/`));
    })
    .sort();
  const include = new Set<string>();
  const exclude = new Set<string>();
  let includes = false;
  for (const sel of selectors) {
    const hit = selectorUnits(sel, own, all, cwd);
    if (hit === null) return { unknown: sel };
    if (sel.startsWith('!')) for (const u of hit) exclude.add(u);
    else {
      includes = true;
      for (const u of hit) include.add(u);
    }
  }
  const units = own.filter((u) => (!includes || include.has(u)) && !exclude.has(u));
  return { units, every: units.length === own.length };
}

/**
 * Какие проверки гоняет CI. Сначала — совпадение и по сигнатуре, и по каталогу; нет — та же
 * сигнатура в любом корне, если такая проверка одна (CI зовёт `go test ./svc/...` из корня).
 * Скрипт пакетов без своей проверки пакетов — корневой и наоборот. Команда пакетов с
 * селектором `--filter`, что выбирает не все единицы (`!@x/core`, одно имя), — не проверка по
 * пакетам (та требовалась бы на каждой единице): она идёт своей проверкой `ci:` как есть.
 * Непонятый селектор — прежнее совпадение и заметка. Раннер снятой проверки пакетов (один на
 * все снятые) уходит в `reports`: вывод такой `ci:` разбирается его формой; её узкий прогон члена и
 * выбранные единицы — в `partial` (F10: повтор упавшего теста в его пакете).
 */
export function ciSet(
  checks: readonly DetectedCheck[],
  scan: CiScan,
  units: Units = {},
): {
  ids: string[];
  unmatched: CiCommand[];
  timeouts: Map<string, number>;
  notes: CiDropped[];
  reports: Map<CiCommand, NonNullable<CheckEntry['filter']>['kind']>;
  partial: Map<CiCommand, CiPartial>;
} {
  const partial = new Map<CiCommand, CiPartial>();
  const ids = new Set<string>();
  const unmatched: CiCommand[] = [];
  const notes: CiDropped[] = [];
  const reports = new Map<CiCommand, NonNullable<CheckEntry['filter']>['kind']>();
  // Бюджет CI (`timeout-minutes`) найденной проверки — наибольший из шагов, что её гоняют.
  const timeouts = new Map<string, number>();
  for (const cmd of scan.commands) {
    let hits = checks.filter((c) => signatureMatches(c.match, cmd, true));
    if (hits.length === 0) {
      const loose = checks.filter((c) => signatureMatches(c.match, cmd, false));
      if (loose.length === 1) hits = loose;
    }
    const hit = scriptHit(cmd.argv);
    if (hit && hits.length > 1) {
      const scoped = hits.filter((c) => c.match.kind === 'script' && c.match.scope === hit.scope);
      if (scoped.length > 0) hits = scoped;
    }
    const selectors = hit?.scope === 'packages' ? filterSelectors(cmd.argv) : [];
    const kinds = new Set<NonNullable<CheckEntry['filter']>['kind'] | undefined>();
    const left: CiPartial[] = [];
    if (selectors.length > 0)
      hits = hits.filter((c) => {
        if (c.match.kind !== 'script' || c.match.scope !== 'packages') return true;
        const sel = selectedUnits(selectors, c.match.root, units, cmd.cwd);
        if ('unknown' in sel) {
          notes.push({
            file: cmd.file,
            command: cmd.text,
            why: `package selector ${sel.unknown} not understood: ${c.entry.id} required on every unit`,
          });
          return true;
        }
        if (sel.every) return true;
        notes.push({
          file: cmd.file,
          command: cmd.text,
          why: `package selector runs ${sel.units.length} unit(s) of ${c.entry.id}, not all: runs as its own ci: check`,
        });
        kinds.add(c.entry.filter?.kind);
        if (c.entry.filter && c.match.kind === 'script')
          left.push({ filter: c.entry.filter, script: c.match.script, units: sel.units });
        return false;
      });
    if (hits.length === 0) {
      unmatched.push(cmd);
      // Разные раннеры у снятых (или один без разбора) — форма вывода не одна: разбора нет.
      const [kind] = [...kinds];
      if (kinds.size === 1 && kind !== undefined) reports.set(cmd, kind);
      if (kinds.size === 1 && left.length === 1 && left[0]) partial.set(cmd, left[0]);
    }
    for (const h of hits) {
      ids.add(h.entry.id);
      const t = cmd.timeoutMs;
      if (t && t > (timeouts.get(h.entry.id) ?? 0)) timeouts.set(h.entry.id, t);
    }
  }
  return { ids: [...ids].sort(), unmatched, timeouts, notes, reports, partial };
}
