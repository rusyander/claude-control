import type { ForgePort } from '@agentdeck/contracts/core/forge';
import { scanOutgoing } from '@agentdeck/sieves';
import { openActions } from '../../conductor/outbox.ts';
import type { CoreWrite, PublishOutcome, StepCtx } from '../../conductor/run/run.types.ts';
import { publicationOf } from '../../journal/reduce/publish.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { revParse } from '../../platform/git/commit-shape.ts';
import { lsRemote } from '../../platform/git/ls-remote.ts';
import { repoHooksPath } from '../../platform/git/push-closure.ts';
import { pushBranch, type PushRoute } from '../../platform/git/push.ts';
import { readOnce, sendReplies, wantsCi } from '../../publisher/after/after.ts';
import { classifyCi } from '../../publisher/ci/index.ts';
import { publisherPushSpec } from '../../publisher/closure/index.ts';
import { collectOutgoing } from '../../publisher/collect/outgoing.ts';
import { ensureMr } from '../../publisher/mr/mr.ts';
import { pushUnit } from '../../publisher/push/push.ts';
import type { OutboxPort } from '../../publisher/push/push.types.ts';
import { backoffMs, nextBackoffAttempt } from '../../publisher/queue/queue.ts';
import { disclosedFiles, refusalUnmet } from '../../publisher/ready/ready.ts';
import type { ReadyNext } from '../../publisher/ready/ready.types.ts';
import type { AttemptDeps, ForgeAccess } from './attempt.types.ts';
import { describeUnit, syncSiblingBodies } from './describe.ts';
import { readyInput, why } from './ready-input.ts';
import { unitViewOf, type UnitView } from './unit-view.ts';

/**
 * Одна попытка шага публикации (05 §Push and MR, §After publish) — порядок неизменный:
 * начатое и не сверенное действие единицы → ждать; дерево исходящего против состава; база
 * сервера одним fetch; синхронизация; готовность (все условия одним отказом); пуш через outbox;
 * MR (личность — только от форжа); ЕДИНСТВЕННОЕ чтение нитей и конфликта; ответы ревьюерам;
 * CI — только по живому решению; тела соседних MR. Ожидание форжа пишет `publish.backoff`
 * КАЖДЫЙ раз — без него повтор шёл бы без паузы.
 */

// Типы зависимостей — в `attempt.types.ts`, сборка входа готовности — в `ready-input.ts`; путь
// импорта `attempt.ts` остаётся прежним для всех читателей.
export type { AttemptDeps, ForgeAccess } from './attempt.types.ts';

function waitForge(task: LiveTask, s: StepCtx, cause: string): PublishOutcome {
  const pub = publicationOf(task.state, s.unitId);
  const lastOk = Math.max(pub.mr?.seq ?? 0, pub.read?.seq ?? 0, pub.composed?.seq ?? 0);
  const prev = pub.backoff ? { attempt: pub.backoff.attempt, seq: pub.backoff.seq } : null;
  const attempt = nextBackoffAttempt(prev, lastOk);
  task.append({
    kind: 'publish.backoff',
    actor: 'core',
    unitId: s.unitId,
    stepId: s.stepId,
    data: { unitId: s.unitId, attempt, waitMs: backoffMs(attempt), cause },
  });
  return { kind: 'refused', next: 'wait-forge', unmet: [`forge-unknown ${cause}`] };
}

const refused = (
  next: 'fix-step' | 'resolve-conflict' | 'regate',
  unmet: string,
): { kind: 'refused'; next: ReadyNext; unmet: string[] } => ({
  kind: 'refused',
  next,
  unmet: [unmet],
});

/**
 * Суд единицы шага публикации — условия до пуша и `decideReady`, без записей в журнал и без
 * пуша. ОДИН суд сдачи на две дороги: попытка публикации (`publishAttempt`) и проба сдачи копии
 * (`delivery-probe.ts`, `tests-cli delivery`). `probe` — проба: состав берётся свой у единицы, а
 * конфликт с базой не перебазируется (копия не меняется), он называется отказом.
 */
export type UnitJudgement =
  | { kind: 'wait'; cause: string }
  // Словарь готовности публикатора (`reintegrate` — отказ ворот интеграции, не публикатора).
  | { kind: 'refused'; next: ReadyNext; unmet: string[] }
  | {
      kind: 'allowed';
      view: UnitView;
      route: PushRoute;
      access: ForgeAccess;
      head: string;
      /** Разрушающие файлы исходящего дерева — их называет описание MR (05 §Readiness). */
      destructive: string[];
    };

export async function judgeUnit(
  deps: AttemptDeps,
  task: LiveTask,
  unitId: string,
  compositionId: string | null,
  probe = false,
  ownWrite?: CoreWrite,
): Promise<UnitJudgement> {
  const wait = (cause: string): UnitJudgement => ({ kind: 'wait', cause });
  const own = openActions(task).filter((a) => task.state.actions[a.actionId]?.unitId === unitId);
  if (own.length > 0)
    return wait(`action ${own[0]!.kind} ${own[0]!.target} started, not reconciled`);
  const pub = publicationOf(task.state, unitId);
  const composed = pub.composed;
  if (!compositionId || !composed || composed.compositionId !== compositionId)
    return refused('regate', 'composition-mismatch no composed commits for the passed final gate');
  const viewed = await unitViewOf(task, unitId, deps.git);
  if (!('value' in viewed)) return wait(viewed.unknown);
  const view = viewed.value;
  const access = deps.forgeFor(view.url);
  if (!access) return wait(`no forge configured for the remote of ${view.repoKey}`);
  const hooks = await repoHooksPath(view.copyDir, deps.git);
  if (!('value' in hooks)) return wait(`hooks path: ${why(hooks)}`);
  const route: PushRoute = publisherPushSpec({
    url: view.url,
    repoHooksPath: hooks.value,
    credential: access.credential,
  });
  // `mrExists` у пробы — всегда: так `syncWithBase` не перебазирует, а называет конфликт.
  const mrExists = probe || !!pub.mr;
  const ctx = await readyInput(
    deps,
    task,
    view,
    route,
    compositionId,
    composed.treeFp,
    mrExists,
    ownWrite,
  );
  if ('unknown' in ctx) return wait(ctx.unknown);
  const decision = deps.judge.decide(ctx.input);
  if (decision.kind === 'refuse') {
    if (decision.next === 'wait-forge') return wait(refusalUnmet(decision).join('; '));
    return { kind: 'refused', next: decision.next, unmet: refusalUnmet(decision) };
  }
  return { kind: 'allowed', view, route, access, head: ctx.head, destructive: ctx.destructive };
}

export async function publishAttempt(
  deps: AttemptDeps,
  task: LiveTask,
  s: StepCtx,
  compositionId: string | null,
): Promise<PublishOutcome> {
  const judged = await judgeUnit(deps, task, s.unitId, compositionId, false, s.ownWrite);
  if (judged.kind === 'wait') return waitForge(task, s, judged.cause);
  if (judged.kind === 'refused') return judged;
  return publishAllowed(deps, task, s, judged, judged.access.port);
}

async function publishAllowed(
  deps: AttemptDeps,
  task: LiveTask,
  s: StepCtx,
  judged: Extract<UnitJudgement, { kind: 'allowed' }>,
  forge: ForgePort,
): Promise<PublishOutcome> {
  const { view, route, head, destructive } = judged;
  const unitId = view.unitId;
  const outbox = deps.outbox(task, s);
  const pub = publicationOf(task.state, unitId);
  const ref = `refs/heads/${view.branch}`;
  const remote = await lsRemote(view.copyDir, view.url, [ref], deps.git);
  if ('unknown' in remote) return waitForge(task, s, `branch on the server: ${remote.unknown}`);
  const before = 'value' in remote ? (remote.value[ref] ?? null) : null;
  const pushed = await pushUnit(
    { outbox, push: (mode) => pushBranch(view.copyDir, route, view.branch, head, mode, deps.git) },
    { url: view.url, branch: view.branch, sha: head, before, mrExists: !!pub.mr },
  );
  if (pushed.kind === 'rejected')
    return refused('resolve-conflict', `base-conflict push — the server refused: ${pushed.detail}`);
  if (pushed.kind === 'failed') return waitForge(task, s, `push: ${pushed.code}`);
  const me = await forge.whoAmI();
  if (!('value' in me)) return waitForge(task, s, `forge account: ${why(me)}`);
  const self = me.value.username;
  const described = describeUnit(task, unitId, destructive);
  const priorCreate = Object.entries(task.state.actions)
    .filter(([, a]) => a.kind === 'mr-create' && a.unitId === unitId && a.status !== 'done')
    .map(([actionId, a]) => ({ actionId, startedAt: a.startedAt }))
    .sort((a, b) => a.startedAt - b.startedAt)[0];
  const mr = await ensureMr(
    {
      forge,
      forgeKind: forge.kind,
      outbox,
      self,
      ...(deps.commentBack ? { commentBack: deps.commentBack(task, outbox) } : {}),
    },
    {
      unitId,
      url: view.url,
      sourceBranch: view.branch,
      targetBranch: view.baseBranch,
      title: described.title,
      body: described.body,
      draft: false,
      existing: pub.mr,
      priorCreate: priorCreate ?? null,
    },
  );
  if (mr.kind === 'unknown' || mr.kind === 'unsupported')
    return waitForge(task, s, `merge request: ${mr.reason}`);
  if (mr.kind === 'identified') {
    task.append({ kind: 'publish.mr', actor: 'core', unitId, stepId: s.stepId, data: mr.record });
  }
  const iid = mr.record.mrIid;
  if (!publicationOf(task.state, unitId).read) {
    const read = await readOnce(forge, { iid, self, localConflict: false });
    if ('unknown' in read) return waitForge(task, s, read.unknown);
    task.append({
      kind: 'publish.read',
      actor: 'core',
      unitId,
      stepId: s.stepId,
      data: { unitId, ...read.value },
    });
  }
  const replies = await replyToReviewers(deps, task, s, forge, outbox, view.url, iid, self);
  if (replies) return waitForge(task, s, replies);
  const ci = await readCi(task, s, forge, head);
  if (ci) return ci;
  await syncSiblingBodies(task, { forge, outbox }, view.url, view.repoKey, (id) =>
    id === unitId ? Promise.resolve(destructive) : siblingDestructive(deps, task, id),
  );
  return { kind: 'published', mrIid: iid };
}

/**
 * Разрушающие файлы соседней единицы — из её исходящего дерева (голова её копии против её базы),
 * той же механикой сит, что её собственная попытка. Копия не прочиталась — `null`: тело её MR не
 * переписывается без раздела.
 */
async function siblingDestructive(
  deps: AttemptDeps,
  task: LiveTask,
  unitId: string,
): Promise<string[] | null> {
  const viewed = await unitViewOf(task, unitId, deps.git);
  if (!('value' in viewed)) return null;
  const v = viewed.value;
  try {
    const head = await revParse(v.copyDir, 'HEAD', deps.git);
    const outgoing = await collectOutgoing(v.copyDir, v.base, head, v.ownedPaths, deps.git);
    return 'value' in outgoing ? disclosedFiles(scanOutgoing(outgoing.value)) : null;
  } catch {
    return null;
  }
}

/** Ответы последнего сданного шага `answer-reviewers` единицы; сбой — причина ожидания. */
async function replyToReviewers(
  _deps: AttemptDeps,
  task: LiveTask,
  s: StepCtx,
  forge: ForgePort,
  outbox: OutboxPort,
  url: string,
  iid: number,
  self: string,
): Promise<string | null> {
  const answered = Object.values(task.state.steps)
    .filter(
      (st) => st.unitId === s.unitId && st.stepKind === 'answer-reviewers' && st.state === 'done',
    )
    .sort((a, b) => b.startedSeq - a.startedSeq)[0];
  const replies = answered?.claim?.call.replies ?? [];
  if (replies.length === 0) return null;
  const threads = await forge.threads(iid);
  if (!('value' in threads)) return `threads: ${why(threads)}`;
  const done = new Set(
    Object.values(task.state.actions)
      .filter((a) => a.kind === 'thread-reply' && a.status === 'done')
      .map((a) => `${a.target}\n${a.idempotencyHint}`),
  );
  const out = await sendReplies(
    { forge, outbox, self },
    { url, iid, replies, threads: threads.value, doneHints: done },
  );
  const failed = out.find((o) => o.kind === 'failed');
  return failed && failed.kind === 'failed' ? `reply ${failed.threadId}: ${failed.code}` : null;
}

/**
 * CI — только когда человек этой задачи просил ждать и не было «опубликовать сейчас» (P64, P96).
 * Красный код — один раз на sha головы шагом правки; инфраструктура и ожидание — ждать форж.
 */
async function readCi(
  task: LiveTask,
  s: StepCtx,
  forge: ForgePort,
  head: string,
): Promise<PublishOutcome | null> {
  const pub = publicationOf(task.state, s.unitId);
  const ciWait = task.state.created?.ciWait === true;
  if (!wantsCi({ ciWait, publishNow: pub.publishNowSeq !== null })) return null;
  const list = await forge.pipelines({ sha: head });
  if (!('value' in list)) return waitForge(task, s, `pipelines: ${why(list)}`);
  // Класс CI — зоны F (P30): последний конвейер головы, красный код решён раньше машины.
  const cls = classifyCi(list.value, head);
  if (cls.pipelineId !== null) {
    task.append({
      kind: 'publish.ci',
      actor: 'core',
      unitId: s.unitId,
      stepId: s.stepId,
      data: {
        unitId: s.unitId,
        pipelineId: cls.pipelineId,
        headSha: head,
        class: cls.class,
        jobs: cls.jobs,
      },
    });
  }
  if (cls.class === 'green' || cls.class === 'none') return null;
  if (cls.class === 'code') {
    // Тот же красный sha уже отдан шагу правки — второй раз не отдаётся (P79).
    const before = pub.ci;
    if (before && before.headSha === head && before.class === 'code') return null;
    return refused('fix-step', `ci code red on ${head.slice(0, 12)}`);
  }
  return waitForge(task, s, `ci ${cls.class}`);
}
