import type { Fact } from '@agentdeck/contracts/core/facts';
import { scanOutgoing } from '@agentdeck/sieves';
import { treeFp } from '../../conductor/outcomes/final-gate.ts';
import type { CoreWrite } from '../../conductor/run/run.types.ts';
import {
  openInScopeRows,
  unitRequirementScope,
  type OpenRow,
} from '../../conductor/requirements/index.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { clipBytes } from '../../lib/clip.ts';
import { UNMET_LINE_BYTES } from '../conductor-wiring/fix-brief.ts';
import { outgoingCommits, revParse, type UnitCommit } from '../../platform/git/commit-shape.ts';
import { readCommitMessages } from '../../platform/git/messages.ts';
import type { PushRoute } from '../../platform/git/push.ts';
import { treeRows } from '../../platform/git/tree.ts';
import { collectOutgoing } from '../../publisher/collect/outgoing.ts';
import { disclosedFiles } from '../../publisher/ready/ready.ts';
import type { PublishReadyInput } from '../../publisher/ready/ready.types.ts';
import { fetchBase, gitSyncDeps, syncWithBase } from '../../publisher/sync/sync.ts';
import { detectConvention, loadPublishTextConfig, sieveText } from '../../publisher/text/index.ts';
import type { AttemptDeps } from './attempt.types.ts';
import { describeUnit } from './describe.ts';
import type { UnitView } from './unit-view.ts';

/** Причина неизвестного факта — в текст ожидания или отказа. */
export const why = (f: Fact<unknown>): string => ('unknown' in f ? f.unknown : 'absent');

/**
 * Байты предмета отказа: строка условия идёт в бриф правки как `- requirements <предмет> — the
 * requirement has no proven change` под `UNMET_LINE_BYTES`. Предел в знаках (160) на настоящей причине
 * real6 оставлял одну шапку (id ревью и цитату требования), а кириллица цитаты — два байта на знак.
 */
const SUBJECT_BYTES =
  UNMET_LINE_BYTES -
  Buffer.byteLength('- requirements  — the requirement has no proven change', 'utf8');

/** Шапка опровержения ревью: в предмете хватает первых 8 знаков id — полный uuid съедал 28 знаков. */
const REFUTED_BY = /^(refuted by review [0-9a-f]{8})[0-9a-f-]*:/i;

/**
 * `<номер> (<вердикт>; <тело><хвост>)` в `SUBJECT_BYTES`: режется только тело. `;` внутри предмета
 * заменяет на запятую `refusalUnmet` — для строк всех условий, байт в байт.
 */
function fitSubject(row: OpenRow, body: string, tail: string): string {
  const head = `${row.ref} (${row.verdict}; `;
  const room = SUBJECT_BYTES - Buffer.byteLength(`${head}${tail})`, 'utf8');
  return `${head}${clipBytes(body, room)}${tail})`;
}

/**
 * Предмет отказа по открытому требованию: номер плюс причина вердикта (у опровержения ревью это
 * «refuted by review …: файл:строка …» — открытый вердикт доказательств не несёт). Нет причины —
 * первое доказательство и сколько ещё их; нет и его — голый номер, как был.
 */
export function unmetSubject(row: OpenRow): string {
  if (row.reason) return fitSubject(row, row.reason.replace(REFUTED_BY, '$1:'), '');
  const [first, ...rest] = row.evidence;
  if (first === undefined) return row.ref;
  return fitSubject(row, `evidence: ${first}`, rest.length > 0 ? ` +${rest.length}` : '');
}

/**
 * Текст коммита для готовности. Отказ называет коммит, который переписать: короткий sha (12 знаков
 * — не форма id записи, её сито ловит у 64 знаков) и тема у снятой подписи (в ней нет ничего, что
 * сито отказывает); у отказанного — только sha, отказанный текст в отказ не копируется.
 */
function commitText(
  c: UnitCommit,
  verdict: PublishReadyInput['texts'][number]['verdict'],
): PublishReadyInput['texts'][number] {
  const sha = c.sha.slice(0, 12);
  if (verdict === 'stripped')
    return { kind: 'commit', verdict, ref: `${sha} "${c.message.split('\n')[0]}"` };
  if (verdict === 'refused') return { kind: 'commit', verdict, ref: sha };
  return { kind: 'commit', verdict };
}

export async function readyInput(
  deps: AttemptDeps,
  task: LiveTask,
  view: UnitView,
  route: PushRoute,
  compositionId: string,
  composedFp: string,
  mrExists: boolean,
  ownWrite?: CoreWrite,
): Promise<
  { input: PublishReadyInput; head: string; destructive: string[] } | { unknown: string }
> {
  let head = await revParse(view.copyDir, 'HEAD', deps.git);
  const base = await fetchBase(view.copyDir, route, view.baseBranch, deps.git);
  let mergeTree: PublishReadyInput['mergeTree'] = { unknown: 'base on the server unread' };
  if ('value' in base) {
    const git0 = gitSyncDeps(view.copyDir, deps.git);
    // Перебазировка на базу — своя запись ядра: в скобке исполнителя (правка человека до неё названа).
    const syncDeps = ownWrite
      ? { ...git0, rebase: (b: string) => ownWrite(() => git0.rebase(b)) }
      : git0;
    const sync = await syncWithBase(syncDeps, {
      baseSha: base.value.sha,
      head,
      mrExists,
    });
    if (sync.kind === 'rebased') head = sync.head;
    mergeTree =
      sync.kind === 'unknown'
        ? { unknown: sync.reason }
        : sync.kind === 'conflict'
          ? 'conflict'
          : 'clean';
  }
  const rows = await treeRows(view.copyDir, head, deps.git);
  if (!('value' in rows)) return { unknown: `outgoing tree: ${why(rows)}` };
  const outgoing = await collectOutgoing(view.copyDir, view.base, head, view.ownedPaths, deps.git);
  if (!('value' in outgoing)) return { unknown: `outgoing diff: ${why(outgoing)}` };
  const config = await loadPublishTextConfig(deps.coreHome);
  if (!('value' in config)) return { unknown: `publish text config: ${why(config)}` };
  const history = await readCommitMessages(view.sourceRepo, view.base, deps.git);
  const convention = 'value' in history ? detectConvention(history.value) : null;
  const tctx = {
    config: config.value,
    convention,
    localRoots: [deps.coreHome, view.copyDir, view.sourceRepo],
  };
  // Все уходящие коммиты, слияния и боковые ветки тоже; коммиты, уже лежащие в базе на сервере
  // (пришли слиянием базы), не публикуются и не судятся.
  const known = 'value' in base ? [view.base, base.value.sha] : [view.base];
  const commits = await outgoingCommits(view.copyDir, head, known, deps.git);
  // Сита — один проход: разрушающие файлы из тех же находок идут в описание, которое судит сито текста.
  const sieves = scanOutgoing(outgoing.value);
  const destructive = disclosedFiles(sieves);
  const described = describeUnit(task, view.unitId, destructive);
  const texts: PublishReadyInput['texts'] = [
    ...commits.map((c) => commitText(c, sieveText('commit', c.message, tctx).kind)),
    { kind: 'mr-title', verdict: sieveText('mr-title', described.title, tctx).kind },
    { kind: 'mr-body', verdict: sieveText('mr-body', described.body, tctx).kind },
  ];
  // Единица деления держит только свои требования (`unitRequirementScope`): соседняя, ещё
  // работающая единица её публикацию не закрывает.
  const open = openInScopeRows(
    task.state,
    unitRequirementScope(task.state, readJournalLines(task.dir, task.taskId).lines, view.unitId),
  ).map(unmetSubject);
  return {
    head,
    destructive,
    input: {
      unitId: view.unitId,
      compositionId,
      compositionTreeFp: composedFp,
      outgoingTreeFp: treeFp(rows.value),
      baseOnServer: 'value' in base ? base.value : { unknown: why(base) },
      mergeTree,
      requirements: open.length === 0 ? 'met' : { unmet: open },
      // Покрытие уже судила финальная проверка (её отказ состава не дал бы); здесь не повторяется.
      coverage: { policy: 'warn', gaps: [] },
      sieves,
      texts,
      // Вопрос пункта 9 о комментарии назад в тикет (W2-D) — о записи ВНЕ MR: публикацию он не держит.
      openHumanPoints: Object.values(task.state.asks)
        .filter((a) => a.state === 'open' && a.source !== 'tracker-write')
        .map((a) => a.point),
    },
  };
}
