import { applyCleanup, decideCleanup } from '../../conductor/cleanup/cleanup.ts';
import type { CleanupPoint } from '../../conductor/cleanup/cleanup.types.ts';
import { pendingDeliveries, signalUndelivered } from '../../conductor/human/deliver.ts';
import {
  externalEdits,
  HEAD_MOVED,
  mergeEdits,
  noteExternalEdits,
} from '../../conductor/human/external-edits.ts';
import type { HumanLedger } from '../../conductor/human/human.types.ts';
import { closeLaunchAsks } from '../../conductor/human/launch-ask.ts';
import { readHumanLedger } from '../../conductor/human/ledger.ts';
import { applyAskUpkeep, decideAskUpkeep } from '../../conductor/human/upkeep.ts';
import { writeFinalReport } from '../../conductor/report/report.ts';
import type { BriefSection, ConductorHooks } from '../../conductor/run/run.types.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { readChangedBetween } from '../../platform/git/history.ts';
import { statusSnapshot, type StatusSnapshot } from '../../platform/git/status.ts';
import type { ConductorWiringDeps } from './conductor-wiring.types.ts';

/**
 * Зона E этапа 4 — человек: уход за вопросами (напоминания, срок, снятие), ручные правки в копии
 * (снимок на конце хода и шага, сверка перед шагом и перед доставкой слова сессии, стоящей в
 * конце хода; своя запись ядра в копию — в скобке `beforeCoreWrite`/`afterCoreWrite`: сдвиг до
 * неё копится как правка человека, сдвиг самой записи становится основой), доставка сообщений и
 * ответов на границе хода, уборка на конце единицы и задачи, итоговый отчёт.
 *
 * Доставку пишет исполнитель: крючок отдаёт `send`, строку `message.delivered` исполнитель пишет
 * после отправки (`recordDelivery`), поэтому повтор крючка до строки вернёт то же — не потеряет.
 * Основа сверки правок живёт в памяти: после краха первая сверка единицы — снова основа (правка,
 * сделанная ровно в окно краха, не названа; лишней не будет).
 */

export interface HumanHooksOptions {
  now?: () => number;
  status?: typeof statusSnapshot;
  /** Пути, различающиеся между двумя коммитами копии (шов теста; по умолчанию `git diff`). */
  changedBetween?: typeof readChangedBetween;
}

export function humanHooks(
  deps: ConductorWiringDeps,
  options: HumanHooksOptions = {},
): ConductorHooks {
  const now = options.now ?? Date.now;
  const status = options.status ?? statusSnapshot;
  const changedBetween = options.changedBetween ?? readChangedBetween;
  const bases = new Map<string, StatusSnapshot | null>();
  // Сдвиги, снятые с основы перед своей записью ядра: их назовёт ближайшая сверка шага.
  const carried = new Map<string, readonly string[]>();
  // Скобки своей записи по единице: глубина (вложенная — часть внешней) и снята ли основа до неё.
  // `commitsDirty` — запись обещала только коммит несохранённого; `before` — снимок до неё.
  const writes = new Map<
    string,
    { depth: number; armed: boolean; commitsDirty: boolean; before: StatusSnapshot | null }
  >();

  const live = (taskId: string): LiveTask | undefined => deps.registry.live(taskId);

  const upkeep = (task: LiveTask, taskEnded = false): HumanLedger => {
    const ledger = readHumanLedger(task);
    applyAskUpkeep(task, ledger, decideAskUpkeep(ledger, now(), taskEnded));
    // Шаг кончился раньше границы хода: недоставленное слово человека названо, а не потеряно.
    // Слово единице ждёт следующего её шага; конец задачи — ехать некуда.
    signalUndelivered(task, ledger, taskEnded);
    return ledger;
  };

  /** Снимок-основа: копия такая, какой её оставила сессия; сверки здесь нет. */
  const rebase = async (unitId: string, copyDir: string | null): Promise<void> => {
    if (!copyDir) return;
    const read = await status(copyDir, bases.get(unitId) ?? null);
    if ('value' in read) bases.set(unitId, read.value);
  };

  const cleanup = async (task: LiveTask, at: CleanupPoint): Promise<void> => {
    const got = await applyCleanup(task, decideCleanup(readHumanLedger(task), at));
    if (got.leaks.length > 0 || got.skipped.length > 0) {
      deps.note('human.cleanup', { taskId: task.taskId, at: at.kind, ...got });
    }
  };

  /**
   * Сверка без брифа перед своей записью ядра: сдвиг с основы копится (его назовёт сверка шага),
   * снимок становится основой. `false` — статус не прочитан: основа прежняя, и запись ядра после
   * этого не поглощается — лишнее «HEAD moved» лучше потерянной правки человека.
   */
  const carry = async (
    unitId: string,
    copyDir: string | null,
  ): Promise<{ armed: boolean; snapshot: StatusSnapshot | null }> => {
    if (!copyDir) return { armed: true, snapshot: null };
    const prev = bases.get(unitId) ?? null;
    const read = await status(copyDir, prev);
    if (!('value' in read)) return { armed: false, snapshot: null };
    const files = externalEdits(prev, read.value);
    if (files.length > 0) carried.set(unitId, mergeEdits(carried.get(unitId) ?? [], files));
    bases.set(unitId, read.value);
    return { armed: true, snapshot: read.value };
  };

  /**
   * Конец записи, коммитящей несохранённое (`commit-dirty`, композиция): снимок становится основой,
   * но вошедшее в запись сверх обещанного копится как правка человека. Обещано ровно то, что было
   * грязным в снимке `before` (композиция делает `git add -A`): путь, вошедший в коммиты, которого
   * там не было, или грязный путь, которого там не было (правка легла после `git add -A`), сделан
   * не записью, а человеком за те секунды, пока она шла. Сам сдвиг HEAD правкой не считается.
   * Правка уже грязного пути внутри окна неотличима от обещанного — здесь не видна. Историю не
   * прочитали — назван HEAD: лишняя строка лучше потерянной правки.
   */
  const settle = async (unitId: string, copyDir: string, before: StatusSnapshot): Promise<void> => {
    const read = await status(copyDir, bases.get(unitId) ?? null);
    if (!('value' in read)) return;
    bases.set(unitId, read.value);
    const late = new Set<string>();
    for (const [path, now] of Object.entries(read.value.entries)) {
      const was = before.entries[path];
      if (!was || was.xy !== now.xy || was.stamp !== now.stamp) late.add(path);
    }
    if (before.head && read.value.head && before.head !== read.value.head) {
      const moved = await changedBetween(copyDir, before.head, read.value.head);
      if ('value' in moved) {
        for (const path of moved.value) if (!before.entries[path]) late.add(path);
      } else {
        late.add(HEAD_MOVED);
      }
    }
    if (late.size > 0) carried.set(unitId, mergeEdits(carried.get(unitId) ?? [], [...late]));
  };

  /** Сверка с основой: сдвиг назван строкой и разделом, новый снимок становится основой. */
  const reconcile = async (task: LiveTask, unitId: string, stepId: string, copyDir: string) => {
    const prev = bases.get(unitId) ?? null;
    const read = await status(copyDir, prev);
    const noted = noteExternalEdits(task, { unitId, stepId }, prev, read, carried.get(unitId));
    // Непрочитанный статус — накопленное ждёт следующей сверки, а не теряется.
    if ('value' in read) carried.delete(unitId);
    bases.set(unitId, noted.base);
    return noted.sections;
  };

  return {
    async preStep(s) {
      const task = live(s.taskId);
      if (!task) return { verdict: { ok: true }, sections: [] };
      upkeep(task);
      // Страховка краха между запуском и закрытием пункта 10: задача уже не ждёт запуска.
      if (task.state.task !== 'awaiting-launch') closeLaunchAsks(task, { splitId: null });
      const sections: BriefSection[] = [];
      if (s.copyDir) sections.push(...(await reconcile(task, s.unitId, s.stepId, s.copyDir)));
      return { verdict: { ok: true }, sections };
    },

    async beforeDeliver(s) {
      const task = live(s.taskId);
      // Основы нет (первый ход после краха) — сверять не с чем: снимок станет основой.
      if (!task || !s.copyDir || !bases.get(s.unitId)) {
        await rebase(s.unitId, s.copyDir);
        return { sections: [] };
      }
      return { sections: await reconcile(task, s.unitId, s.stepId, s.copyDir) };
    },

    async onTurnEnd(s) {
      const task = live(s.taskId);
      if (!task) return { send: [] };
      const ledger = upkeep(task);
      await rebase(s.unitId, s.copyDir);
      return { send: pendingDeliveries(ledger, s.stepId) };
    },

    async postStep(s) {
      const task = live(s.taskId);
      if (task) {
        // Шаг сдал работу: его открытые вопросы больше никого не держат.
        const ledger = readHumanLedger(task);
        const acts = Object.values(ledger.asks)
          .filter((a) => a.stepId === s.stepId && a.state === 'open')
          .map((a) => ({
            kind: 'withdraw' as const,
            askId: a.askId,
            stepId: s.stepId,
            reason: 'step reported done',
          }));
        applyAskUpkeep(task, ledger, acts);
      }
      await rebase(s.unitId, s.copyDir);
      return { verdict: { ok: true }, facts: {} };
    },

    // Своя запись ядра (композиция, синхронизация с базой, слияние интеграции): всё, что сдвинулось
    // до неё, — правка человека и копится; сдвиг самой записи становится основой (ревью real6 🟡1).
    async beforeCoreWrite(u, intent) {
      const open = writes.get(u.unitId);
      if (open) {
        open.depth += 1;
        // Вложенная запись без обещания размывает внешнюю: что она внесла, различить нельзя.
        open.commitsDirty = open.commitsDirty && intent === 'commit-dirty';
        return;
      }
      writes.set(u.unitId, {
        depth: 1,
        armed: false,
        commitsDirty: intent === 'commit-dirty',
        before: null,
      });
      const got = await carry(u.unitId, u.copyDir);
      const now = writes.get(u.unitId);
      if (!now) return;
      now.armed = got.armed;
      now.before = got.snapshot;
    },

    async afterCoreWrite(u) {
      const open = writes.get(u.unitId);
      if (!open) return;
      open.depth -= 1;
      if (open.depth > 0) return;
      writes.delete(u.unitId);
      if (!open.armed) return;
      if (!open.commitsDirty || !open.before || !u.copyDir) {
        await rebase(u.unitId, u.copyDir);
        return;
      }
      await settle(u.unitId, u.copyDir, open.before);
    },

    async onUnitEnd(u) {
      bases.delete(u.unitId);
      carried.delete(u.unitId);
      writes.delete(u.unitId);
      const task = live(u.taskId);
      if (!task) return;
      upkeep(task);
      await cleanup(task, { kind: 'unit-end', unitId: u.unitId });
    },

    async onTaskEnd(taskId, at) {
      const task = live(taskId);
      if (!task) return;
      upkeep(task, at === 'ended');
      if (at === 'ended') await cleanup(task, { kind: 'task-end' });
      writeFinalReport(task, { at, ended: task.state.ended });
    },
  };
}
