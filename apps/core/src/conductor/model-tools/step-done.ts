import type { Fact } from '@agentdeck/contracts/core/facts';
import {
  parseStepDone,
  type FieldIssue,
  type ModelToolReply,
  type StepDoneCall,
} from '@agentdeck/contracts/core/model-tools';
import type { JournalDataV1, JournalLine } from '@agentdeck/contracts/core/journal';
import { crossStepsOf } from '../../economy/cross-steps.ts';
import {
  candidateIssuesOf,
  fusionCandidatesOf,
  fusionJudgedOf,
  fusionPinned,
  isFusionDefId,
  judgeIssuesOf,
} from '../fusion/index.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import type { LiveTask } from '../../journal/resume.ts';
import {
  applyExtraction,
  evidenceProblem,
  extractedBefore,
  FROM_SOURCE,
  requirementsInputOf,
  unitRequirementScope,
  type EvidenceNow,
  type JudgedInput,
} from '../requirements/index.ts';
import { proposalHash } from '../split/precheck.ts';
import { HAND_OFF_OPEN, openHandOffOf, STEP_STOPPED } from './hand-off.ts';
import type { ModelToolDeps, SessionBinding } from './model-tools.types.ts';

/**
 * `step_done` (03 §Model tools, P72 P08 P92, G3 G4 G22). Ошибки полей отдаются ОДИН раз: повторный
 * неверный вызов того же шага (схема или доказательство) получает отказ без списка и считается
 * отказом (сигнал в журнале — по нему наблюдатель видит «тот же отказ дважды»). Счёт — из журнала,
 * а не из памяти ядра: перезапуск ядра не дарит модели второй список.
 *
 * Асинхронный (G22): «покрыто» стоит только на записи, чей ключ равен ключу проверки на текущем
 * дереве копии, чьё замыкание пересекает файлы, изменённые единицей, и не статической (P92).
 * Требование цитируется id ядра: неизвестный id — ошибка поля (G3).
 *
 * Принятое заявление пишется целиком одной строкой `step.claimed`, которая сама переводит шаг
 * в проверку фактов после шага (02 §Conductor loop); следом — извлечение шага (id выдаёт ядро),
 * их модель получает в ответе.
 */

export const STEP_DONE_INVALID = 'step-done-invalid';
export const STEP_DONE_REFUSED = 'step-done-refused';

/**
 * Шаг уже остановлен сигналом (`steps[id].stops`, строка `signal` с `stop-step`), но ещё в
 * `running`: дирижёр сначала снимает дерево сессии, и это секунды — модель успевала сдать
 * `step_done`, шаг уходил в `checking`, а стенд видел «заявлено» вместо остановки (этап 8, живой
 * прогон claude `waste-fail-repeat`). Заявление после остановки отказано с её причиной (код
 * `STEP_STOPPED` из `hand-off.ts`).
 */
function stoppedBy(task: LiveTask, stepId: string): string | null {
  const stops = task.state.steps[stepId]?.stops ?? [];
  return stops.length > 0 ? `step stopped: ${stops.join('; ')}` : null;
}

/**
 * Передача куска шага ещё открыта (P228): заявление отказано — дочерний шаг правит ту же копию, и
 * «готово» до его исхода сдало бы единицу без куска. Не счётный отказ: поля вызова верны.
 */
function handOffOpen(
  task: LiveTask,
  b: SessionBinding,
  call: Pick<StepDoneCall, 'outcome'>,
): ModelToolReply | null {
  // `blocked` — родитель не может идти дальше: открытая передача ему не повод ждать, иначе он
  // получал бы отказ за отказом, пока дочерний шаг не кончится (F-244).
  if (call.outcome === 'blocked') return null;
  const open = openHandOffOf(task.state, b.stepId);
  if (!open) return null;
  return refuse(
    task,
    b,
    HAND_OFF_OPEN,
    `hand-off ${open} of this step is still open; read its outcome with core_state and call step_done after it settles`,
  );
}

function priorInvalid(task: LiveTask, stepId: string): number {
  return readJournalLines(task.dir, task.taskId).lines.filter(
    (l) =>
      l.kind === 'signal' &&
      l.stepId === stepId &&
      (l.data as { signal: string }).signal === STEP_DONE_INVALID,
  ).length;
}

function refuse(task: LiveTask, b: SessionBinding, code: string, message: string): ModelToolReply {
  task.append({
    kind: 'signal',
    actor: `session:${b.sessionId}`,
    stepId: b.stepId,
    sessionId: b.sessionId,
    data: {
      signal: STEP_DONE_REFUSED,
      severity: 'warn',
      subject: b.stepId,
      detail: `${code}: ${message}`,
    },
  });
  return { ok: false, code, message };
}

/** Доказательство не принято: тот же сигнал отказа, что у чужого шага, плюс поля с причинами. */
function evidenceRefusal(task: LiveTask, b: SessionBinding, issues: FieldIssue[]): ModelToolReply {
  refuse(task, b, 'evidence-rejected', issues.map((i) => `${i.path} ${i.message}`).join('; '));
  return {
    ok: false,
    code: 'evidence-rejected',
    message:
      'covered requirements must cite current, relevant green check records of this task; see the field errors',
    issues,
  };
}

const FUSION_PATH = 'fusion';

interface FusionJudgement {
  issues: FieldIssue[];
  /** Строка `fusion.judged`, если вызов чист: пишется перед `step.claimed`; `null` — не судья. */
  judged: JournalDataV1['fusion.judged'] | null;
}

/**
 * Слияние планов (P229) в `step_done`: кандидат сдаёт только куски; судья — точка деления единицы 0
 * задачи со слиянием — при сданных кандидатах называет вердикт. Ошибки — счётные ошибки вызова (P72),
 * раньше суда деления (P220): пропущенный вердикт не тратит отказ деления.
 */
function fusionJudgementOf(task: LiveTask, b: SessionBinding, call: StepDoneCall): FusionJudgement {
  const state = task.state;
  const rec = state.steps[b.stepId];
  const issue = (message: string): FieldIssue => ({
    path: FUSION_PATH,
    code: 'invalid-field',
    message,
  });
  // Поле `fusion` вне судьи слияния отказано, а не принято молча: контракт его обещает (F-241).
  const none: FusionJudgement = {
    issues:
      call.fusion === undefined
        ? []
        : [issue('fusion-not-applicable: only the judge plan step of a fusion task names fusion')],
    judged: null,
  };
  if (!rec || !fusionPinned(state)) return none;
  if (isFusionDefId(rec.stepDefId))
    return { issues: candidateIssuesOf(call).map(issue), judged: null };
  if (b.stepKind !== 'plan' || (state.units[rec.unitId]?.splitId ?? null) !== null) return none;
  const candidates = fusionCandidatesOf(state);
  const issues = judgeIssuesOf(call, candidates).map(issue);
  const judged =
    // Вердикт пишется у каждого плана, который уходит в деление: `done` и `partial` (F-116). Судья
    // с `blocked` дальше идти не может, его вердикт ничего не выбирает (F-242).
    issues.length === 0 &&
    call.fusion &&
    candidates.proposed.length > 0 &&
    call.outcome !== 'blocked'
      ? fusionJudgedOf(b.stepId, call.fusion, candidates)
      : null;
  return { issues, judged };
}

/** Неверный вызов — раз со списком полей, потом счётный отказ без списка (P72). */
function invalidCall(
  task: LiveTask,
  b: SessionBinding,
  code: 'invalid',
  issues: FieldIssue[],
): ModelToolReply {
  const prior = priorInvalid(task, b.stepId);
  task.append({
    kind: 'signal',
    actor: `session:${b.sessionId}`,
    stepId: b.stepId,
    sessionId: b.sessionId,
    data: {
      signal: STEP_DONE_INVALID,
      severity: prior === 0 ? 'info' : 'warn',
      subject: b.stepId,
      detail: `refusal ${prior + 1}: ${issues.map((i) => `${i.path || '(call)'} ${i.code}`).join(', ')}`,
    },
  });
  // Ошибки слияния планов (P229) — о решении, а не о форме поля: их текст и в самом ответе.
  const fusion = issues.filter((i) => i.path === FUSION_PATH).map((i) => i.message);
  if (prior === 0) {
    const base = 'step_done is invalid; the field errors below are given once';
    return {
      ok: false,
      code,
      message: fusion.length > 0 ? `${base}: ${fusion.join('; ')}` : base,
      issues,
    };
  }
  // Без списка полей (P72), но с тем, ЧТО всё ещё неверно: прогон ts-s-01 — второй вызов урезан, но
  // всё ещё выше потолка, а отказ не называл ни поля, ни размера.
  const still = issues
    .map((i) => (i.path === FUSION_PATH ? i.message : i.path || i.message))
    .join('; ');
  return {
    ok: false,
    code: 'invalid-repeat',
    message: `step_done invalid again (refusal ${prior + 1}), still wrong: ${still}; the field errors were given on the first call`,
  };
}

/**
 * Деление внутри `step_done` (P219, P220, A9): заявление с единицами в точке деления судится тем же
 * судом деления ДО конца шага. Отказ — `split-refused` со всеми причинами, шаг остаётся в работе,
 * та же сессия правит предложение: круг плана (новая сессия, холодный контекст) не тратится. Таких
 * отказов на шаг не больше `SPLIT_REFUSALS_IN_SESSION`; следующий отказ идёт прежним путём —
 * заявление принято, конец шага отказывает делению и останавливает шаг (`split-refused`).
 * Побайтно то же предложение, что уже отказано (отпечаток канонического JSON), — `split-identical`
 * без суда и без траты отказа; таких повторов не больше того же числа, дальше — прежний путь, чтобы
 * модель не крутилась на повторе без конца. Счёт и отпечатки — из сигналов журнала этого шага.
 */
export const SPLIT_REFUSED = 'split-refused';
export const SPLIT_IDENTICAL = 'split-identical';
export const SPLIT_REFUSALS_IN_SESSION = 3;

const REASONS_MARK = ' reasons: ';

/** Отказы деления этого шага из сигналов: код, отпечаток предложения и причины. */
function splitRefusalsOf(
  lines: readonly JournalLine[],
  stepId: string,
): { code: string; hash: string; reasons: string }[] {
  const out: { code: string; hash: string; reasons: string }[] = [];
  for (const l of lines) {
    if (l.kind !== 'signal' || l.stepId !== stepId) continue;
    const d = l.data as { signal: string; detail?: string };
    if (d.signal !== STEP_DONE_REFUSED || !d.detail) continue;
    const code = [SPLIT_REFUSED, SPLIT_IDENTICAL].find((c) => d.detail!.startsWith(`${c}: `));
    const hash = /proposal (sha256:[0-9a-f]{64})/.exec(d.detail)?.[1];
    if (!code || !hash) continue;
    const at = d.detail.indexOf(REASONS_MARK);
    out.push({ code, hash, reasons: at < 0 ? '' : d.detail.slice(at + REASONS_MARK.length) });
  }
  return out;
}

/**
 * Предпроверка деления: отказ этой сессии или `null` — заявление идёт дальше (принято судом, не
 * точка деления, порта нет или отказы шага исчерпаны — тогда конец шага остановит его прежним путём).
 */
async function splitRefusal(
  task: LiveTask,
  b: SessionBinding,
  call: StepDoneCall,
  deps: ModelToolDeps,
  lines: readonly JournalLine[],
): Promise<{ code: string; message: string } | null> {
  if (!deps.splitPrecheck || !call.units || call.units.length === 0) return null;
  const prior = splitRefusalsOf(lines, b.stepId);
  const hash = proposalHash(call);
  const refused = prior.filter((p) => p.code === SPLIT_REFUSED);
  const same = refused.find((p) => p.hash === hash);
  if (same) {
    const repeats = prior.filter((p) => p.code === SPLIT_IDENTICAL).length;
    if (repeats >= SPLIT_REFUSALS_IN_SESSION) return null;
    return {
      code: SPLIT_IDENTICAL,
      message: `proposal ${hash} is byte-identical to a proposal the split check already refused in this step; it was not judged again and costs no refusal (identical resubmission ${repeats + 1} of ${SPLIT_REFUSALS_IN_SESSION}). Change the units to answer the refusal;${REASONS_MARK}${same.reasons}`,
    };
  }
  if (refused.length >= SPLIT_REFUSALS_IN_SESSION) return null;
  let verdict: Awaited<ReturnType<NonNullable<ModelToolDeps['splitPrecheck']>>>;
  try {
    verdict = await deps.splitPrecheck(task, b, call);
  } catch {
    return null;
  }
  if (!verdict || verdict.verdict === 'accepted') return null;
  const n = refused.length + 1;
  const next =
    n < SPLIT_REFUSALS_IN_SESSION
      ? 'fix the units and call step_done again in this session'
      : 'the next proposal is claimed as the end of the step unchecked; if the end-of-step judge refuses it, this step ends red and costs a plan round';
  return {
    code: SPLIT_REFUSED,
    message: `the split check refused proposal ${hash}; the step stays open (in-session refusal ${n} of ${SPLIT_REFUSALS_IN_SESSION}: ${next});${REASONS_MARK}${verdict.reasons.join('; ')}`,
  };
}

const NO_READER = 'no key reader: the verifier is not wired, freshness of a record is unproven';

/** Сколько строк запроса называет отказ: дальше — число. */
const UNCONFIRMED_SHOWN = 8;

/**
 * Строки запроса зоны единицы деления, о которых ревью не сказало ни слова (G2b, ts-l-04): единица
 * деления закрывает строку запроса только подтверждением ревью, поэтому её ревью обязано ответить
 * на каждую — подтверждением (требование или n/a) либо собственным n/a. Снятое человеком и
 * закрытое n/a не требуют ответа. Второе ревью (P185) ничего не одобряет, задача вне деления и
 * единица без плана — прежний порядок: записей проверки довольно.
 */
function unconfirmedRequestRows(
  task: LiveTask,
  b: SessionBinding,
  call: StepDoneCall,
  lines: readonly JournalLine[],
  view: JudgedInput,
): string[] {
  if (b.stepKind !== 'review' || crossStepsOf(lines).has(b.stepId)) return [];
  const scope = unitRequirementScope(task.state, lines, b.unitId);
  if (!scope) return [];
  const answered = new Set<string>([
    ...(call.confirmations ?? []).flatMap((c) => (c.target.kind === 'gate' ? [] : [c.target.id])),
    ...call.requirements.filter((r) => r.state === 'n/a').map((r) => r.id),
  ]);
  return view.requirements
    .filter((r) => scope.has(r.id) && FROM_SOURCE.has(r.source) && !answered.has(r.id))
    .filter((r) => {
      const verdict = task.state.requirements[r.id]?.verdict;
      return verdict !== 'waived' && verdict !== 'n/a';
    })
    .sort((a, z) => a.ordinal - z.ordinal)
    .map((r) => `R${r.ordinal} ${r.id}`);
}

/** Ошибки полей по требованиям: неизвестный id, сверка своего же извлечения, доказательства. */
async function claimIssues(
  task: LiveTask,
  b: SessionBinding,
  call: StepDoneCall,
  view: JudgedInput,
  deps: ModelToolDeps,
  lines: readonly JournalLine[],
): Promise<FieldIssue[]> {
  const issues: FieldIssue[] = [];
  const known = new Set(view.requirements.map((r) => r.id));
  if (call.extracted && call.requirementsReview)
    issues.push({
      path: 'requirementsReview',
      code: 'invalid-field',
      message: 'a step cannot review its own extraction: the next plan or review step does',
    });
  // Извлечение одно на задачу (02:63, P134): поздний шаг его не повторяет — прогон ts-l-02: план единицы
  // извлёк заново шире, и ревью потребовало файлы, которых не держала ни одна единица.
  const before = call.extracted?.length ? extractedBefore(view, b.stepId, b.stepKind) : null;
  if (before)
    issues.push({
      path: 'extracted',
      code: 'invalid-field',
      message: `requirements are extracted once per task and already exist (R${before.ordinal} ${before.stepId === null ? 'from the ticket' : `by step ${before.stepId}`}): send no step_done.extracted; a point missing from the list goes into requirementsReview.added of a plan or review step`,
    });
  const unconfirmed = unconfirmedRequestRows(task, b, call, lines, view);
  if (unconfirmed.length > 0) {
    const shown = unconfirmed.slice(0, UNCONFIRMED_SHOWN).join(', ');
    const more =
      unconfirmed.length > UNCONFIRMED_SHOWN
        ? ` (+${unconfirmed.length - UNCONFIRMED_SHOWN} more)`
        : '';
    issues.push({
      path: 'confirmations',
      code: 'invalid-field',
      message: `request requirements of this split unit are settled only by your confirmation: missing ${shown}${more}; add confirmations[] {target: {kind: 'requirement', id}, verdict, reason} for each (the reason names the requirement's exact names, codes, signatures and fields beside what the tree has; the request outranks the plan)`,
    });
  }
  let changed: Promise<Fact<string[]>> | null = null;
  for (const [i, req] of call.requirements.entries()) {
    if (!known.has(req.id)) {
      issues.push({
        path: `requirements.${i}.id`,
        code: 'invalid-field',
        message: `unknown-requirement: ${req.id} is not a requirement id of this task (cite the id, never the number)`,
      });
      continue;
    }
    if (req.state !== 'covered') continue;
    for (const [j, recordId] of req.evidence.entries()) {
      const record = deps.records(recordId, task.taskId);
      let now: Fact<EvidenceNow> = { unknown: NO_READER };
      if (deps.evidence && 'value' in record) {
        now = await deps.evidence.now(task, b, record.value);
        changed ??= deps.evidence.changed(task, b);
      }
      const problem = evidenceProblem(
        { record, now, changed: changed ? await changed : { unknown: NO_READER } },
        task.taskId,
      );
      if (problem)
        issues.push({
          path: `requirements.${i}.evidence.${j}`,
          code: 'invalid-field',
          message: `${problem.code}: ${recordId}: ${problem.detail}`,
        });
    }
  }
  return issues;
}

/**
 * Вызовы `step_done` одного шага идут по очереди (F-269…F-273): счёт отказов, их порядковый номер,
 * отпечатки и сам суд деления читаются из журнала, а запись отказа идёт после чтений и `await`. Два
 * одновременных вызова видели бы один снимок: оба «1 из 3», оба гоняли бы суд, а пределы
 * отказов и повторов уходили бы за число вызовов в полёте. Очередь — на шаг, шаги не ждут друг друга.
 */
const inFlight = new Map<string, Promise<unknown>>();

export async function stepDone(
  task: LiveTask,
  b: SessionBinding,
  input: unknown,
  deps: ModelToolDeps,
): Promise<ModelToolReply> {
  const key = `${task.taskId}\u0000${b.stepId}`;
  const prior = inFlight.get(key) ?? Promise.resolve();
  const run = prior.then(() => stepDoneOnce(task, b, input, deps));
  const tail = run.catch(() => undefined);
  inFlight.set(key, tail);
  try {
    return await run;
  } finally {
    if (inFlight.get(key) === tail) inFlight.delete(key);
  }
}

async function stepDoneOnce(
  task: LiveTask,
  b: SessionBinding,
  input: unknown,
  deps: ModelToolDeps,
): Promise<ModelToolReply> {
  const parsed = parseStepDone(input, b.stepKind);
  if (!parsed.ok) return invalidCall(task, b, 'invalid', parsed.issues);
  const call = parsed.value;
  if (call.stepId !== b.stepId) {
    return refuse(
      task,
      b,
      'foreign-step',
      `stepId is not the step of this session; this session is on step ${b.stepId}`,
    );
  }
  const step = task.state.steps[b.stepId];
  if (!step || step.state !== 'running') {
    return refuse(task, b, 'step-not-running', `step is ${step?.state ?? 'unknown'}`);
  }
  const stopped = stoppedBy(task, b.stepId);
  if (stopped) return refuse(task, b, STEP_STOPPED, stopped);
  const handedOff = handOffOpen(task, b, call);
  if (handedOff) return handedOff;
  const lines = readJournalLines(task.dir, task.taskId).lines;
  const view = requirementsInputOf(lines);
  const issues = await claimIssues(task, b, call, view, deps, lines);
  const fusion = fusionJudgementOf(task, b, call);
  issues.push(...fusion.issues);
  // Суд деления — только чистому заявлению: ошибки полей и доказательств отвечаются раньше.
  const split = issues.length === 0 ? await splitRefusal(task, b, call, deps, lines) : null;
  // Пока шли чтения, шаг мог уйти (второй вызов, остановка): заявление — только к шагу в работе.
  const still = task.state.steps[b.stepId];
  if (!still || still.state !== 'running') {
    return refuse(task, b, 'step-not-running', `step is ${still?.state ?? 'unknown'}`);
  }
  const stoppedSince = stoppedBy(task, b.stepId);
  if (stoppedSince) return refuse(task, b, STEP_STOPPED, stoppedSince);
  const handedOffSince = handOffOpen(task, b, call);
  if (handedOffSince) return handedOffSince;
  // Ошибка вызова (неизвестный id, сверка своего извлечения) — счётный отказ P72. Отказ только по
  // доказательству — суд ложного «готово» (P08): сигнал `step-done-refused`, список полей каждый
  // раз — записи между вызовами меняются, и прошлый список уже не про этот вызов.
  const callIssues = issues.filter((i) => !i.path.includes('.evidence.'));
  if (callIssues.length) return invalidCall(task, b, 'invalid', issues);
  if (issues.length) return evidenceRefusal(task, b, issues);
  // Отказ деления в сессии: сигнал `step-done-refused`, ни `split.proposed`, ни `step.claimed`.
  if (split) {
    // Пока шли чтения, параллельный вызов мог записать свой отказ: предел сессии судится по
    // журналу сейчас, не по снимку до чтений (F-156) — иначе два одновременных вызова дают
    // четыре отказа вместо трёх.
    const refusedNow = splitRefusalsOf(
      readJournalLines(task.dir, task.taskId).lines,
      b.stepId,
    ).filter((p) => p.code === SPLIT_REFUSED).length;
    if (split.code !== SPLIT_REFUSED || refusedNow < SPLIT_REFUSALS_IN_SESSION)
      return refuse(task, b, split.code, split.message);
  }
  // Вердикт судьи (P229b) — прямо перед заявлением: строка без заявления после неё недействительна.
  if (fusion.judged)
    task.append({ kind: 'fusion.judged', actor: 'core', stepId: b.stepId, data: fusion.judged });
  // Одна строка-решение (fsync до ответа модели): заявление и переход в проверку разом.
  const claimed = task.append({
    kind: 'step.claimed',
    actor: `session:${b.sessionId}`,
    stepId: b.stepId,
    sessionId: b.sessionId,
    data: { stepId: b.stepId, sessionId: b.sessionId, claim: call },
  });
  const minted = applyExtraction(task, b.stepId, call);
  return {
    ok: true,
    result: {
      accepted: true,
      seq: claimed.seq,
      next: 'post-step facts check',
      ...(minted.length > 0
        ? { requirements: minted.map((r) => ({ id: r.id, ordinal: r.ordinal, text: r.text })) }
        : {}),
    },
  };
}
