import { toolPlanFor } from '@agentdeck/contracts/core/model-tools';
import { readJournalLines } from '../../journal/read-lines.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { BASE_PIN_SIGNAL, parseBasePin } from '../estimate/base-pin.ts';
import { isIntegrationUnit } from '../gates/integrated.ts';
import type { CopySetupDecision } from './copy.types.ts';

/**
 * Что настройке копии нужно из журнала задачи и чего нет в свёртке: репозиторий единицы
 * (`unit.created` — свёртка держит только состояние и ветку), закреплённая база
 * (`task.created.repos[].baseRef`), уже записанные решение `copy-setup` и ресурс копии.
 * Журнал — истина (01 §State), поэтому читается он, а не память процесса: после краха её нет.
 */

export interface UnitRepo {
  unitId: string;
  repoKey: string;
  branch: string;
  /** Основная копия репозитория. */
  path: string;
  baseRef: string;
  /**
   * Ссылка, от которой приколота база (`signal base-pin`: `origin/main`, `origin/<ветка MR>`);
   * `baseRef` — только её sha. Нет строки (задача не из оценки) — `undefined`.
   */
  pinnedRef?: string;
}

export function unitRepoOf(task: LiveTask, unitId: string): UnitRepo | { missing: string } {
  let unit: { repoKey: string; branch: string } | undefined;
  let repos: { repoKey: string; path: string; baseRef: string }[] = [];
  const pins = new Map<string, string>();
  for (const line of readJournalLines(task.dir, task.taskId).lines) {
    if (line.kind === 'task.created') {
      repos = (line.data as { repos: typeof repos }).repos;
    } else if (line.kind === 'unit.created') {
      const data = line.data as { unitId: string; repoKey: string; branch: string };
      if (data.unitId === unitId) unit = { repoKey: data.repoKey, branch: data.branch };
    } else if (line.kind === 'signal') {
      const s = line.data as { signal: string; subject: string; detail: string };
      const pin = s.signal === BASE_PIN_SIGNAL ? parseBasePin(s.detail) : null;
      if (pin) pins.set(s.subject, pin.ref);
    }
  }
  if (!unit) return { missing: `unit ${unitId}: no unit.created` };
  const key = unit.repoKey;
  const repo = repos.find((r) => r.repoKey === key);
  if (!repo) return { missing: `unit ${unitId}: repo ${unit.repoKey} not in task.created` };
  return {
    unitId,
    repoKey: unit.repoKey,
    branch: unit.branch,
    path: repo.path,
    baseRef: repo.baseRef,
    ...(pins.has(key) ? { pinnedRef: pins.get(key) as string } : {}),
  };
}

/**
 * Последнее решение `copy-setup` по единице: есть — настройка не повторяется при возобновлении,
 * а дирижёр отдаёт шагу записанное (хвост провала переживает перезапуск ядра). Провал на
 * создании копии в расчёт не идёт: настройки тогда не было вовсе, и копия, вставшая на повторе,
 * настраивается, а не получает старое «failed at create».
 */
export function journaledSetup(task: LiveTask, unitId: string): CopySetupDecision | undefined {
  let out: CopySetupDecision | undefined;
  for (const line of readJournalLines(task.dir, task.taskId).lines) {
    const data = line.data as { class?: string; output?: unknown };
    if (line.kind !== 'decision' || line.unitId !== unitId || data.class !== 'copy-setup') continue;
    const decision = data.output as CopySetupDecision;
    if (decision.failure?.stage !== 'create') out = decision;
  }
  return out;
}

/**
 * Установка копии ещё не доставлена: отложена (копия оценки) или запуск установщика упал (гонка
 * установщика в свежем доме, сеть) — в том числе когда первым упало зеркало и хвост в шаге его
 * (`installFailed`, а не `failure.stage`). Такую доставляет первый шаг, что правит копию; иначе
 * проверки единицы шли бы без `node_modules`. Непрочитанный план установки не в счёт: повтор его не
 * исправит. Решения, записанные до флага, не повторяются — как и было до повтора.
 */
export function installPending(decision: CopySetupDecision | undefined): boolean {
  return decision?.installDeferred === true || decision?.installFailed === true;
}

/** Шаг правит копию: встроенные инструменты не только чтения (оценка и разбор задачи — чтение). */
export function stepEditsCopy(kind: string): boolean {
  const plan = toolPlanFor(kind);
  return plan !== null && plan.builtins !== 'read-only';
}

/**
 * В копии единицы могут быть правки: у её шага, что правит копию, был сеанс (`session.started`) —
 * в любом состоянии шага. Сданный, упавший, упёршийся в предел кругов шаг свои правки оставляет, а
 * идущий шаг дирижёр заходит снова (перезапуск ядра, потерянный сеанс — preStep того же шага). preStep
 * идёт до открытия сеанса, поэтому на первом заходе первого шага правки это ещё `false`.
 */
export function unitEdited(task: LiveTask, unitId: string): boolean {
  return Object.values(task.state.sessions).some((session) => {
    const step = task.state.steps[session.stepId];
    return step?.unitId === unitId && stepEditsCopy(step.stepKind);
  });
}

/**
 * Установку пора доставлять. Отложенная (копия оценки, установщик ещё не запускался) — всегда: ей
 * нечего откатывать, кроме правок, которые без неё и не проверить. Упавшая — только пока в копии нет
 * правок (`unitEdited`): повтор откатил бы lock-файлы, которые правил агент (`revertStage`), и стоил
 * бы до 15 минут на каждом шаге. Дальше упавшая остаётся в решении — её хвост уже ушёл в шаг.
 */
export function installDue(
  task: LiveTask,
  unitId: string,
  decision: CopySetupDecision | undefined,
): boolean {
  if (decision?.installDeferred === true) return true;
  return decision?.installFailed === true && !unitEdited(task, unitId);
}

/** Запись ресурса копии по каталогу: rid, единица-владелец и не снят ли он уже. */
export function copyResourceOf(
  task: LiveTask,
  dir: string,
  same: (a: string, b: string) => boolean,
): { rid: string; unitId: string | undefined; released: boolean } | undefined {
  let found: { rid: string; unitId: string | undefined; released: boolean } | undefined;
  for (const line of readJournalLines(task.dir, task.taskId).lines) {
    if (line.kind === 'resource.created') {
      const data = line.data as { rid: string; kind: string; ref: string };
      if (data.kind !== 'copy') continue;
      let worktree: unknown;
      try {
        worktree = (JSON.parse(data.ref) as { worktree?: unknown }).worktree;
      } catch {
        continue; // ref копии сессии в другой форме — не наша запись
      }
      if (typeof worktree === 'string' && same(worktree, dir))
        found = { rid: data.rid, unitId: line.unitId, released: false };
    } else if (line.kind === 'resource.released' && found) {
      if ((line.data as { rid: string }).rid === found.rid) found.released = true;
    }
  }
  return found;
}

/**
 * Живая копия единицы по журналу (`resource.created` вида `copy` с её `unitId`, не снятая): cwd
 * шагов и проверок единицы. Исполнитель (зона B) и крючки зоны F читают её отсюда, а не из памяти
 * процесса — после перезапуска ядра памяти нет. Нет копии — `undefined`.
 */
export function unitCopyOf(
  task: LiveTask,
  unitId: string,
): { rid: string; dir: string; repo: string } | undefined {
  let found: { rid: string; dir: string; repo: string } | undefined;
  for (const line of readJournalLines(task.dir, task.taskId).lines) {
    if (line.kind === 'resource.created' && line.unitId === unitId) {
      const data = line.data as { rid: string; kind: string; ref: string };
      if (data.kind !== 'copy') continue;
      try {
        const ref = JSON.parse(data.ref) as { worktree?: unknown; repo?: unknown };
        if (typeof ref.worktree === 'string' && typeof ref.repo === 'string')
          found = { rid: data.rid, dir: ref.worktree, repo: ref.repo };
      } catch {
        // ref копии сессии в другой форме — не копия единицы
      }
    } else if (line.kind === 'resource.released' && found) {
      if ((line.data as { rid: string }).rid === found.rid) found = undefined;
    }
  }
  return found;
}

interface CopyAttempt {
  actionId: string;
  target: string;
  idempotencyHint: string;
}

/** Начатые действия `copy-create` единицы в порядке журнала. */
function copyAttempts(task: LiveTask, unitId: string): CopyAttempt[] {
  const out: CopyAttempt[] = [];
  for (const line of readJournalLines(task.dir, task.taskId).lines) {
    const data = line.data as Partial<CopyAttempt> & { kind?: string };
    if (line.kind === 'action.started' && line.unitId === unitId && data.kind === 'copy-create')
      out.push(data as CopyAttempt);
  }
  return out;
}

/**
 * Каталог копии — выкладка ЭТОЙ единицы: в журнале есть её более ранняя попытка `copy-create` на
 * тот же каталог (`action.started` пишется до эффекта). Нет — каталог не наш, что бы ни лежало
 * на диске: недовыложенное или целое рабочее дерево человека ядро не снимает и не присваивает.
 */
export function ownCopyAttempt(
  task: LiveTask,
  unitId: string,
  dir: string,
  currentActionId: string,
  same: (a: string, b: string) => boolean,
): boolean {
  return copyAttempts(task, unitId).some(
    (a) => a.actionId !== currentActionId && same(a.target, dir),
  );
}

/**
 * База, закреплённая первой попыткой единицы (sha из `idempotencyHint` = `<ветка>@<sha>`):
 * повтор после краха встаёт от неё же, даже если ревизия-имя `baseRef` с тех пор сдвинулась.
 *
 * Преемник, которого ядро переложило на свежие головы предшественников (`successor-relaid`,
 * настоящий прогон этапа 13 ts-l-03), растёт уже от новой основы: его база — `to` последней
 * пересборки. Иначе `база..голова` преемника без своих коммитов перечисляла бы коммиты
 * предшественников — сборка и сита судили бы их как его собственные, проверки видели бы чужой дифф.
 */
export function pinnedBaseOf(task: LiveTask, unitId: string): string | undefined {
  const relaid = lastRelayOf(task, unitId);
  if (relaid) return relaid;
  const first = copyAttempts(task, unitId)[0];
  if (!first) return undefined;
  const sha = first.idempotencyHint.slice(first.idempotencyHint.lastIndexOf('@') + 1);
  return OID.test(sha) ? sha : undefined;
}

const OID = /^[0-9a-f]{40,64}$/;

/** Сигнал пересборки преемника ядром (`copy/integration-base.ts`): `{from, to, moved}`. */
export const SUCCESSOR_RELAID_SIGNAL = 'successor-relaid';

/** Голова, которую ядро последним положило преемнику (`successor-relaid.detail.to`); нет — null. */
export function lastRelayOf(task: LiveTask, unitId: string): string | null {
  let to: string | null = null;
  for (const line of readJournalLines(task.dir, task.taskId).lines) {
    if (line.kind !== 'signal' || line.unitId !== unitId) continue;
    const data = line.data as { signal?: string; detail?: string };
    if (data.signal !== SUCCESSOR_RELAID_SIGNAL || typeof data.detail !== 'string') continue;
    try {
      const got = JSON.parse(data.detail) as { to?: unknown };
      // Только sha: имя ссылки сдвигается вместе с веткой и не закрепляет ничего.
      if (typeof got.to === 'string' && OID.test(got.to)) to = got.to;
    } catch {
      // Нечитаемая строка — не пересборка ядра: голова считается своей работой единицы.
    }
  }
  return to;
}

/**
 * Каталог, закреплённый первой попыткой единицы (`target` её `copy-create`): повтор после краха,
 * возобновление и установка первым шагом правки находят копию там же, даже если корень копий с
 * тех пор сменился (рабочий том включили, выключили или он стал негоден).
 */
export function pinnedTargetOf(task: LiveTask, unitId: string): string | undefined {
  const first = copyAttempts(task, unitId)[0];
  return first && typeof first.target === 'string' && first.target ? first.target : undefined;
}

/**
 * База диффа для ревьюера: у ревью MR по ссылке (этап 10, F8) — общий предок целевой ветки и
 * головы MR (копия встала на голову MR, и дифф от неё был бы пуст); у остальных — приколотая база.
 * Только для показа изменений ревьюеру: проверки и копия по-прежнему от приколотой базы.
 */
export function reviewBaseOf(task: LiveTask, unitId: string): string | undefined {
  const pinned = pinnedBaseOf(task, unitId);
  if (!pinned) return undefined;
  // Единица интеграции (W3-18b): её копия — уже слияние голов, дифф от неё пуст; ревьюер видит
  // общий дифф всех единиц — от приколотой базы задачи в этом репозитории.
  const unit = task.state.units[unitId];
  if (isIntegrationUnit(unit))
    return task.state.created?.repos.find((r) => r.repoKey === unit?.repoKey)?.baseRef ?? pinned;
  return task.state.created?.review?.reviewBase ?? pinned;
}

/**
 * База проверок единицы (s13): итоговый шлюз, красное-до, улики `step_done`, контекст проверки
 * модели, «до» контракта и предпрогон читают её одну. У единицы интеграции — закреплённая база
 * задачи в её репозитории: копия растёт из слияния голов частей, дифф от него пуст, и проверки не
 * увидели бы изменения частей (отложенное частями не судил бы никто). У остальных — приколотая:
 * копия единицы цепочки выросла из головы предшественника, его правки — не её изменения.
 * Копия, владение и публикация остаются на приколотой (`pinnedBaseOf`).
 */
export function gateBaseOf(task: LiveTask, unitId: string): string | undefined {
  const unit = task.state.units[unitId];
  if (isIntegrationUnit(unit))
    return (
      task.state.created?.repos.find((r) => r.repoKey === unit?.repoKey)?.baseRef ??
      pinnedBaseOf(task, unitId)
    );
  return pinnedBaseOf(task, unitId);
}
