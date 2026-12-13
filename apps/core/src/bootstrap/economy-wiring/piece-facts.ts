import type { Fact } from '@agentdeck/contracts/core/facts';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { LeadRole } from '@agentdeck/contracts/core/lead';
import type { StepDoneCall } from '@agentdeck/contracts/core/model-tools';
import type { CheckEntry, CheckRegistry } from '@agentdeck/contracts/core/records';
import type { RiskDecision } from '@agentdeck/contracts/core/risk';
import { decideRisk } from '../../conductor/classify/index.ts';
import type { TaskFoldState, UnitRecord } from '../../journal/reduce/reduce.types.ts';
import { toSlashes } from '../../lib/glob/glob.ts';
import { cleanGlob } from '../../policy/ownership/clean-glob.ts';
import { textRiskOf } from '../../lib/task-text/risk-words.ts';
import { closureOf, covers } from '../../verifier/key/index.ts';

/**
 * Факты КУСКА для суда `delegate` (этап 18, WP3, A1): кусок плана с его проверкой договора,
 * покрытие своих путей куска этой проверкой по реестру и риск куска судьёй `decideRisk`. Суд
 * судит кусок, а не задачу: покрытие задачи (`classify`) и правила путей класса к куску не
 * относятся — покрытая задача с непокрытым куском отдала бы его без проверки.
 */

export type PlanPiece = NonNullable<StepDoneCall['units']>[number];

/** Виды шагов, чьё заявление несёт куски плана (`units`). */
const PLAN_KINDS: ReadonlySet<string> = new Set(['plan', 'split']);

/** Шаг плана, предложивший деление (`split.proposed.stepId`); null — деление не из плана. */
function proposerOf(lines: readonly JournalLine[], splitId: string): string | null {
  let stepId: string | null = null;
  for (const l of lines) {
    if (l.kind !== 'split.proposed') continue;
    const d = (l as JournalLine<'split.proposed'>).data;
    if (d.splitId === splitId) stepId = d.stepId ?? null;
  }
  return stepId;
}

/**
 * Кусок плана единицы — то же правило, что у зоны требований (`requirements/unit-scope.ts`):
 * заявление шага, предложившего её деление, иначе последний шаг плана с её куском; планы шагов
 * внутри единиц этого деления не в счёт (они называют только свой кусок). Нет — `null`.
 */
export function planPieceOf(
  state: TaskFoldState,
  lines: readonly JournalLine[],
  unit: Pick<UnitRecord, 'name' | 'splitId'>,
): PlanPiece | null {
  const inSplit = new Set(unit.splitId ? (state.splits[unit.splitId]?.units ?? []) : []);
  const proposer = unit.splitId ? proposerOf(lines, unit.splitId) : null;
  let best: { seq: number; piece: PlanPiece } | null = null;
  for (const [stepId, step] of Object.entries(state.steps)) {
    const claim = step.claim;
    if (!claim || !PLAN_KINDS.has(step.stepKind) || inSplit.has(step.unitId)) continue;
    const piece = (claim.call.units ?? []).find((p) => p.name === unit.name);
    if (!piece) continue;
    if (stepId === proposer) return piece;
    if (best && claim.seq <= best.seq) continue;
    best = { seq: claim.seq, piece };
  }
  return best?.piece ?? null;
}

/** Проверка договора куска: `check`, иначе проверка спецификации механики. */
export function contractCheckOf(piece: PlanPiece | null): string | null {
  const check = (piece?.check ?? piece?.spec?.check ?? '').trim();
  return check === '' ? null : check;
}

/** Спецификация куска полна: файлы, интерфейс, проверка (P137 — правило понижения механики). */
export function specCompleteOf(piece: PlanPiece | null): boolean {
  const spec = piece?.spec;
  return (
    (spec?.files?.length ?? 0) > 0 &&
    (spec?.interface ?? '').trim() !== '' &&
    contractCheckOf(piece) !== null
  );
}

export interface PieceCoverage {
  /** `true` — проверка договора доходит до каждого своего пути; `false` — нет; `null` — неизвестно. */
  covered: boolean | null;
  why: string;
}

/** Свой путь — весь репозиторий: никакая узкая проверка его не покрывает. */
const WHOLE_REPO: ReadonlySet<string> = new Set(['', '.', '*', '**', '**/*']);

/**
 * Путь реестра из своего пути куска: целые звенья буквальной части до первой маски, без хвостового
 * слэша (`src/**` → `src`, `src/foo*.ts` → `src` — маска внутри имени не делает `src/foo` каталогом
 * куска); весь репозиторий — `''`. `..`-звенья снимает тот же `cleanGlob`, что у суда владения
 * (`src/../lib/foo.ts` → `lib/foo.ts`); путь за корнем репозитория — `undefined`.
 */
function prefixOf(path: string): string | undefined {
  const p = toSlashes(path).trim();
  if (WHOLE_REPO.has(p)) return '';
  const clean = cleanGlob(p);
  if (clean === undefined) return undefined;
  const glob = clean.search(/[*?[{]/);
  let lit = glob < 0 ? clean : clean.slice(0, Math.max(clean.lastIndexOf('/', glob), 0));
  while (lit.endsWith('/')) lit = lit.slice(0, -1);
  return WHOLE_REPO.has(lit) ? '' : lit;
}

/**
 * Что гоняет проверка (тот же отбор, что у состава итога `verifier/compose`): проверка пакетов —
 * по каждой единице, чьё замыкание задето, значит, по замыканиям всех единиц реестра; проверка
 * всего репо — из своего каталога (`''` — весь), частичная команда пакетов (`selects`) — по
 * замыканиям выбранных единиц.
 */
function reachOf(registry: CheckRegistry, entry: CheckEntry): string[] {
  if (entry.unit === 'package')
    return Object.keys(registry.units).flatMap((u) => closureOf(registry, u));
  if (entry.selects && entry.selects.length > 0)
    return entry.selects.filter((u) => registry.units[u]).flatMap((u) => closureOf(registry, u));
  return [entry.cwd];
}

/**
 * Покрытие куска его проверкой договора: проверка есть в реестре репозитория единицы и её
 * замыкание доходит до КАЖДОГО своего пути куска (правка в любом из них её запускает). Реестр не
 * прочитан, проверки у куска нет или своих путей нет — неизвестно, с причиной.
 */
export function pieceCoverageOf(input: {
  registry: Fact<CheckRegistry>;
  repoKey: string;
  check: string | null;
  ownedPaths: readonly string[];
}): PieceCoverage {
  if (input.check === null)
    return { covered: null, why: 'the piece names no contract check (no plan piece found)' };
  if (!('value' in input.registry)) {
    const why = 'unknown' in input.registry ? input.registry.unknown : 'absent';
    return { covered: null, why: `check registry of ${input.repoKey} unread: ${why}` };
  }
  const registry = input.registry.value;
  const entry = registry.checks.find((c) => c.id === input.check);
  if (!entry)
    return {
      covered: false,
      why: `contract check ${input.check} is not in the check registry of ${input.repoKey}`,
    };
  const named = input.ownedPaths.filter((p) => p.trim() !== '');
  const prefixes = named.map(prefixOf);
  const escaping = named.filter((_, i) => prefixes[i] === undefined);
  if (escaping.length > 0)
    return { covered: null, why: `path escapes the repository: ${escaping.join(', ')}` };
  const owned = prefixes.filter((p): p is string => p !== undefined);
  if (owned.length === 0) return { covered: null, why: 'the piece declares no owned paths' };
  let reach: string[];
  try {
    reach = reachOf(registry, entry);
  } catch (err) {
    // Единица реестра потребляет неизвестную: замыкание не построить — неизвестно, не «покрыто».
    return { covered: null, why: `closure of check ${entry.id} unknown: ${String(err)}` };
  }
  const outside = owned.filter((p) => !reach.some((c) => covers(c, p)));
  if (outside.length > 0)
    return {
      covered: false,
      why: `contract check ${entry.id} does not reach ${outside.map((p) => p || '<whole repo>').join(', ')}`,
    };
  return {
    covered: true,
    why: `contract check ${entry.id} (${entry.class}) reaches every owned path`,
  };
}

/** Классы проверок реестра над своими путями куска (как у замера риска: каталог проверки рядом). */
function checkClassesOf(registry: Fact<CheckRegistry>, ownedPaths: readonly string[]): string[] {
  if (!('value' in registry)) return [];
  const owned = ownedPaths.map(prefixOf).filter((p): p is string => p !== undefined);
  return registry.value.checks
    .filter((c) => c.cwd !== '' && owned.some((p) => covers(c.cwd, p) || covers(p, c.cwd)))
    .map((c) => c.class);
}

/** Признаки риска класса задачи (`classify` `signals.risk`): поднимают каждый её кусок. */
function signalRiskOf(lines: readonly JournalLine[]): string[] {
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i] as JournalLine;
    if (l.kind !== 'decision') continue;
    const d = (l as JournalLine<'decision'>).data;
    if (d.class !== 'classify') continue;
    const risk = (d.output as { signals?: { risk?: unknown } } | null)?.signals?.risk;
    return Array.isArray(risk) ? risk.filter((r): r is string => typeof r === 'string') : [];
  }
  return [];
}

/** Слова риска текста задачи: заголовок и требования запроса (имена правил, P32). */
function textRiskOfTask(state: TaskFoldState): string[] {
  const texts = [
    state.created?.title ?? '',
    ...Object.values(state.requirements)
      .filter((r) => r.source === 'request' || r.source === 'ticket')
      .map((r) => r.text),
  ];
  return textRiskOf(texts.join('\n'));
}

/** Риск куска судьёй `decideRisk` над его записанными фактами; покрытие — покрытие куска. */
export function pieceRiskOf(input: {
  state: TaskFoldState;
  lines: readonly JournalLine[];
  unit: Pick<UnitRecord, 'ownedPaths' | 'contract'>;
  role: LeadRole | null;
  piece: PlanPiece | null;
  coverage: PieceCoverage;
  registry: Fact<CheckRegistry>;
}): RiskDecision {
  return decideRisk({
    ownedPaths: input.unit.ownedPaths,
    files: input.piece?.spec?.files ?? [],
    role: input.role,
    contract: input.unit.contract,
    signalRisk: signalRiskOf(input.lines),
    checkCovered: input.coverage.covered,
    checkClasses: checkClassesOf(input.registry, input.unit.ownedPaths),
    textRisk: textRiskOfTask(input.state),
    hint: null,
  });
}

/** Сколько реестров держит кэш: каждый — целый `CheckRegistry`. */
const MAX_CELLS = 64;

/** Порт реестра проверок: последнее прочитанное по репозиторию, без ожидания (суд синхронный). */
export type CheckRegistryPort = (repo: { repoKey: string; path: string }) => Fact<CheckRegistry>;

/**
 * Реестр проверок репозитория единицы из порта; порта нет или репозиторий не назван — неизвестно.
 * Одна копия на суды `tier` (риск) и `delegate` (F-217, F-219): правка не разводит их.
 */
export function registryOf(
  state: TaskFoldState,
  repoKey: string,
  port: CheckRegistryPort | undefined,
): Fact<CheckRegistry> {
  if (!port) return { unknown: 'check registry not wired' };
  const repo = state.created?.repos.find((r) => r.repoKey === repoKey);
  if (!repo) return { unknown: `repository ${repoKey} is not a repository of the task` };
  return port({ repoKey, path: repo.path });
}

/**
 * Кусок шага: переданный из сессии (P228) — его пути, проверка и текст (договор полон по вызову);
 * иначе кусок плана единицы. Одна копия на суды `tier` и `delegate` (F-217, F-219).
 */
export function pieceOfStep(
  state: TaskFoldState,
  lines: readonly JournalLine[],
  unit: UnitRecord,
  handOff: { paths: readonly string[]; check: string; what: string } | null,
): PlanPiece | null {
  if (!handOff) return planPieceOf(state, lines, unit);
  return {
    name: unit.name,
    ownedPaths: [...handOff.paths],
    check: handOff.check,
    spec: { files: [...handOff.paths], interface: handOff.what, check: handOff.check },
  };
}

/**
 * Шаг без единицы (разбор, план): реестр репозиториев задачи читается заранее, чтобы к первому
 * куску он был прочитан (порт отвечает последним прочитанным). `wanted` сужает репозитории (F-218).
 */
export function warmRegistries(
  state: TaskFoldState,
  port: CheckRegistryPort | undefined,
  wanted: (repoKey: string) => boolean = () => true,
): void {
  if (!port) return;
  for (const repo of state.created?.repos ?? [])
    if (wanted(repo.repoKey)) registryOf(state, repo.repoKey, port);
}

/**
 * Реестр для суда `delegate` поверх асинхронного чтения профиля: отвечает прочитанным, а чтение
 * (не чаще `refreshMs` на репозиторий, одно разом) запускает в фоне — свежий реестр дойдёт к
 * следующему проходу. Первый вызов — `unknown` «ещё не прочитан» (кусок остаётся на D).
 */
export function checkRegistryCache(
  read: () =>
    | ((repo: { repoKey: string; path: string }) => Promise<Fact<CheckRegistry>>)
    | null
    | undefined,
  opts: { now?: () => number; refreshMs?: number } = {},
): CheckRegistryPort {
  const now = opts.now ?? Date.now;
  const refreshMs = opts.refreshMs ?? 30_000;
  const seen = new Map<string, { fact: Fact<CheckRegistry>; at: number }>();
  // Идущие чтения — по ключу, не по ячейке: вытеснение ячейки чтение не отменяет, и тот же ключ не
  // запускает второго параллельного чтения; результат ложится в ячейку, что по ключу сейчас (F-242).
  const reading = new Set<string>();
  return (repo) => {
    const key = `${repo.repoKey}\0${repo.path}`;
    const cell = seen.get(key) ?? {
      fact: { unknown: 'not read yet' },
      at: Number.NEGATIVE_INFINITY,
    };
    // Ячейка новая или свежая по обращению: самая давняя уходит, когда их больше предела (F-214).
    seen.delete(key);
    seen.set(key, cell);
    if (seen.size > MAX_CELLS) seen.delete(seen.keys().next().value!);
    const reader = read();
    if (!reader) return { unknown: 'check registry reader not wired' };
    if (!reading.has(key) && now() - cell.at >= refreshMs) {
      reading.add(key);
      const startedAt = now();
      cell.at = startedAt;
      // Синхронное исключение читателя тоже ловится — признак чтения не остаётся взведённым (F-215).
      let pending: Promise<Fact<CheckRegistry>>;
      try {
        pending = reader(repo);
      } catch (err) {
        pending = Promise.reject(err);
      }
      // Хороший реестр прошлого прохода не затирается ни отказом, ни сбоем чтения: настоящий читатель
      // не отклоняется, а отвечает `unknown` (исключение читателя, тайм-аут `readFact`) — F-216, F-62.
      // `absent` (реестра больше нет) затирает.
      const keep = (
        live: { fact: Fact<CheckRegistry>; at: number },
        next: Fact<CheckRegistry>,
      ): void => {
        // Ячейка, созданная заново после вытеснения, получает время начала этого чтения: свежее
        // чтение не запускается тут же вторым.
        live.at = Math.max(live.at, startedAt);
        if (!('unknown' in next && 'value' in live.fact)) live.fact = next;
      };
      pending
        .then((fact) => {
          const live = seen.get(key);
          if (live) keep(live, fact);
        })
        .catch((err: unknown) => {
          const live = seen.get(key);
          if (live) keep(live, { unknown: `registry read failed: ${String(err)}` });
        })
        .finally(() => {
          reading.delete(key);
        });
    }
    return cell.fact;
  };
}
