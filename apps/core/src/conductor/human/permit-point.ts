import type { PermissionAsk } from '../../adapters/adapter.types.ts';
import { sha256OfText } from '../../journal/line.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { shownCall } from '../../policy/permit/guard-hold.ts';
import type { GuardHold, PermitContext, PermitDecision } from '../../policy/permit/permit.types.ts';
import type { HumanLedger, RaiseOutcome } from './human.types.ts';
import { readHumanLedger } from './ledger.ts';
import { raiseHumanPoint } from './raise.ts';

/**
 * Отказ права с пунктом человека (06 §Session permissions, P130): хук и сервер права зовут одно и
 * то же — живые гранты этой задачи, затем подъём пункта 3/5 один раз на ждущий запрос.
 */

interface Where {
  stepId: string;
  sessionId: string;
  unitId: string;
}

/**
 * Гранты задачи из журнала (`grant.given`): контекст права собран при запуске сессии, а грант
 * человек даёт посреди шага. Проект гранта — ключ репозитория единицы; другой проект не открывает.
 */
export function liveGrants(ledger: HumanLedger, unitId: string): PermitContext['grants'] {
  const repoKey = ledger.units[unitId]?.repoKey;
  if (!repoKey) return [];
  return ledger.grants
    .filter((g) => g.project === repoKey)
    .map((g) => ({ globs: g.globs, ops: g.ops }));
}

/**
 * Суд права с живыми грантами. Журнал читается только на отказе `grant-required` — каждый вызов
 * инструмента читать журнал не должен, а иной отказ грант не снимает.
 */
export function judgeWithGrants(
  task: Pick<LiveTask, 'dir' | 'taskId'>,
  w: Pick<Where, 'unitId'>,
  ctx: PermitContext,
  judge: (ctx: PermitContext) => PermitDecision,
): { decision: PermitDecision; ledger: HumanLedger | null; regranted: boolean } {
  const first = judge(ctx);
  if (first.allow || first.code !== 'grant-required') {
    return { decision: first, ledger: null, regranted: false };
  }
  const ledger = readHumanLedger(task);
  const grants = liveGrants(ledger, w.unitId);
  if (grants.length === 0) return { decision: first, ledger, regranted: false };
  return {
    decision: judge({ ...ctx, grants: [...ctx.grants, ...grants] }),
    ledger,
    regranted: true,
  };
}

/** Варианты вопроса права, которые открывают вызов; «refuse» и любой иной текст — нет. */
const OPENS: ReadonlySet<string> = new Set(['grant', 'allow']);

/**
 * Отвеченный вопрос с тем же ключом — последний по журналу. Ждущий сюда не попадает: его
 * переиспользует подъём (`raise.ts`, повтор — `duplicate`).
 */
function answeredAsk(ledger: HumanLedger, dedupe: string) {
  let found: { askId: string; text: string; seq: number; spentBy: string | null } | null = null;
  for (const ask of Object.values(ledger.asks)) {
    const first = ask.answers[0];
    if (ask.dedupe !== dedupe || !first) continue;
    if (!found || first.seq > found.seq)
      found = { askId: ask.askId, text: first.text, seq: first.seq, spentBy: ask.spentBy };
  }
  return found;
}

/**
 * Вопрос шага, чей один запуск израсходовал ЭТОТ вызов — тот же id вызова CLI И тот же вызов
 * (хеш без папки), — или `null`. Только id мало: CLI, который нумерует вызовы заново после
 * возобновления (`call_1`), или заглушка открыли бы израсходованным id любой узнанный вызов шага.
 */
function spentByCall(
  ledger: HumanLedger,
  stepId: string,
  toolUseId: string,
  bareHash: string,
): string | null {
  for (const ask of Object.values(ledger.asks)) {
    if (ask.stepId === stepId && ask.spentBy === toolUseId && ask.spentCall === bareHash) {
      return ask.askId;
    }
  }
  return null;
}

/**
 * Суд права с живыми грантами и ответом человека на тот же запрос (этап 10, G5). Модель повторяет
 * отказанный вызов — ключ `dedupe` тот же (шаг + пункт + вид + цель), и вопрос тот же: человек уже
 * ответил, второй раз его не спрашивают. «Разрешить»/«грант» открывают ровно этот вызов этого шага
 * (ответ пришёл человеческой дорогой — команда `answer` класса human-strict); «отказать» и ответ
 * вне вариантов — отказ без пункта, то есть без нового `human.asked`. Права шире этого вызова
 * ответ не даёт: грант — отдельная команда `grant`.
 *
 * Вопрос защиты бэкенда — ОДИН запуск: «Разрешить» открывает ровно один вызов. Решение, которое
 * его открыло, несёт `spends` — свёртка журнала помечает вопрос израсходованным этим вызовом
 * (`spentBy` = id вызова CLI, `spentCall` = хеш вызова без папки). Тот же вызов на второй дороге
 * (хук Claude, затем сервер права — оба судят один вызов) проходит по своему id и своему хешу;
 * другой вызов с тем же id и следующий такой же вызов — новый вопрос.
 */
export function judgePermitCall(
  task: Pick<LiveTask, 'dir' | 'taskId'>,
  w: Pick<Where, 'unitId' | 'stepId'>,
  ask: PermissionAsk,
  ctx: PermitContext,
  judge: (ctx: PermitContext) => PermitDecision,
  toolUseId?: string,
): { decision: PermitDecision; ledger: HumanLedger | null } {
  const judged = judgeWithGrants(task, w, ctx, judge);
  const { decision } = judged;
  if (decision.allow || decision.humanPoint === null) return judged;
  const ledger = judged.ledger ?? readHumanLedger(task);
  const guard = decision.guard;
  if (guard && toolUseId) {
    const spent = spentByCall(ledger, w.stepId, toolUseId, guard.bareHash);
    if (spent) {
      const reason = `this call ${toolUseId} already took the one run the human allowed in ask ${spent}`;
      return { decision: { allow: true, signal: null, reason }, ledger };
    }
  }
  const answered = answeredAsk(
    ledger,
    permitDedupe(w, decision.humanPoint, ask, ctx.copyRoot, guard?.callHash),
  );
  if (!answered) return { decision, ledger };
  const said = `the human answered «${answered.text}» to ask ${answered.askId}`;
  if (OPENS.has(answered.text)) {
    if (!guard) return { decision: { allow: true, signal: null, reason: said }, ledger };
    // Израсходованный один запуск ничего не открывает: вызов держится, подъём задаст новый вопрос.
    if (answered.spentBy !== null) return { decision, ledger };
    const reason = `${said}; this call takes its one run`;
    return {
      decision: {
        allow: true,
        signal: null,
        reason,
        spends: answered.askId,
        spendsCall: guard.bareHash,
      },
      ledger,
    };
  }
  return {
    decision: { ...decision, humanPoint: null, reason: `${decision.reason}; ${said}` },
    ledger,
  };
}

/**
 * Ключ ждущего запроса: шаг + пункт + вид + цель. Хук не знает номера вызова, сервер права знает,
 * но оба судят одно действие — ключ у обеих дорог один, и повтор того же действия (модель
 * пробует снова, пока человек не ответил) вопроса не множит. Вопрос защиты бэкенда (`guardCallHash` —
 * хеш ВСЕГО вызова с папкой, `guard-hold.ts`) ключуется вызовом, а не argv[0]: ответ на
 * `psql … "select 1"` не открывает `psql … "drop …"`, а ответ на один инструмент MCP — другой.
 *
 * Хеш в ключе — полный sha256 (64 hex): маска секретов журнала (`bootstrap/secret-mask.ts`)
 * пропускает ровно 40/64 hex, а 32 hex после `:` клала «••••••» — записанный ключ не совпадал с
 * вычисленным, и каждый повтор вызова поднимал новый вопрос, а ответ человека не находился.
 */
export function permitDedupe(
  w: Pick<Where, 'stepId'>,
  point: 3 | 5,
  ask: PermissionAsk,
  copyRoot: string,
  guardCallHash?: string,
): string {
  if (guardCallHash) return `permit:${w.stepId}:${point}:${ask.action}:guard:${guardCallHash}`;
  const target = sameTarget(ask.target, copyRoot);
  return `permit:${w.stepId}:${point}:${ask.action}:${sha256OfText(target)}`;
}

/**
 * Одна цель в разных записях (`x`, `./x`, `<копия>/x`, обратные косые) — один ключ. Полную
 * канонизацию (8.3, регистр, потоки) делает судья права; ключу хватает частых форм: промах —
 * лишняя карточка человеку, не пропущенная.
 */
function sameTarget(target: string, copyRoot: string): string {
  const root = copyRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  let t = target.replace(/\\/g, '/');
  if (root && t.toLowerCase().startsWith(`${root.toLowerCase()}/`)) t = t.slice(root.length + 1);
  while (t.startsWith('./')) t = t.slice(2);
  return t;
}

const QUESTION: Record<3 | 5, (ask: PermissionAsk) => string> = {
  3: (ask) => `The step needs a non-ephemeral service endpoint: ${ask.tool} ${ask.target}`,
  5: (ask) => `The step needs a grant to edit ${ask.target} (${ask.tool})`,
};

/**
 * Предел текста вызова в вопросе: поле вопроса в журнале — до 16 000 знаков (`human.asked`), а
 * шапке и попаданиям нужно место. Длиннее — начало и конец с названным пропуском; карточка чата
 * панели показывает вызов из решения (до 32 000).
 */
const GUARD_QUESTION_CALL_MAX = 12_000;

/**
 * Вопрос защиты: каждое попадание, папка и ВЕСЬ вызов — человек разрешает то, что видит. Телефон и
 * лента показывают этот текст как есть.
 */
function guardQuestion(guard: GuardHold, ask: PermissionAsk): string {
  const hits = guard.hits.map((h) => `${h.rule}: ${h.match}`).join('; ');
  const where = guard.cwd ? ` in ${guard.cwd}` : '';
  return (
    `Backend guard — ${hits}. Allow ONE run of exactly this call? ${ask.tool}${where}:\n` +
    shownCall(guard.call, GUARD_QUESTION_CALL_MAX)
  );
}

/** Отказ без пункта — ничего; с пунктом — подъём (решение права уже в журнале, `cause` на него). */
export function raisePermitPoint(
  task: LiveTask,
  w: Where,
  ask: PermissionAsk,
  decision: PermitDecision,
  ledger: HumanLedger | null,
  copyRoot: string,
): RaiseOutcome | null {
  if (decision.allow || decision.humanPoint === null) return null;
  const point = decision.humanPoint;
  const known = ledger ?? undefined;
  // Защита бэкенда проекта: вызов, который может задеть данные или прод, — пункт 3 по виду
  // `db-write`; вопрос называет правило и узнанный текст.
  const guard = decision.guard;
  return raiseHumanPoint(
    task,
    {
      source: 'permit',
      stepId: w.stepId,
      sessionId: w.sessionId,
      action: {
        kind: guard ? 'db-write' : point === 3 ? 'service-endpoint' : 'path',
        target: ask.target,
      },
      point,
      dedupe: permitDedupe(w, point, ask, copyRoot, guard?.callHash),
      question: guard ? guardQuestion(guard, ask) : QUESTION[point](ask),
      options: point === 5 ? ['grant', 'refuse'] : ['allow', 'refuse'],
      recommendation: 'refuse',
      blocking: true,
    },
    undefined,
    known ? () => known : undefined,
  );
}
