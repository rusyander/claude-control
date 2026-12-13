import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ContentBlock, Record } from '../ChatRecords/ChatRecords.ts';
import { findTranscript, readTailRecords } from '../ChatTranscriptFile/ChatTranscriptFile.ts';

/**
 * Чьё решение применил CLI — телефона или окна (ревью F2, 15.11.2026).
 *
 * Окно и Telegram ответили разом: CLI берёт первое, а сервис уже записал в
 * сообщение решение телефона, и владелец читал «⛔ Запрещено», пока вызов шёл.
 * Хук этого не видит: он отдаёт решение и выходит, а применил ли его CLI, знает
 * только транскрипт — результат вызова. Отказ хука CLI пишет сразу ошибкой с
 * текстом отказа; разрешённый вызов идёт и кладёт свой результат; отказ в окне —
 * ошибка со словами CLI «The user doesn't want to proceed with this tool use».
 * Ответ на вопрос (AskUserQuestion) CLI повторяет в результате парами
 * `"<вопрос>"="<ответ>"`: нет пары телефона — применён ответ окна (повторная
 * проверка R-2, 15.11.2026).
 */

/** Решение телефона: о праве — разрешить или запретить; на вопрос — ответы по тексту вопроса. */
export type PhoneDecision = 'allow' | 'deny' | { answers: { [question: string]: string } };

/** Результат вызова в транскрипте: ошибка ли и его текст. */
export interface ToolResultSeen {
  isError: boolean;
  text: string;
}

/** Где искать результат вызова сессии вне панели. */
export interface DecidedAsk {
  sessionId: string;
  toolUseId: string;
  /** Вызов субагента лежит в его собственном файле. */
  agentId?: string;
}

/**
 * Отказ хука CLI применяет сразу; дольше результата нет — вызов идёт, значит его
 * разрешили в окне (или хук не донёс отказ, и решало окно). Риск: CLI применяет
 * решение, только когда вышли все хуки PermissionRequest; застрянь соседний хук
 * дольше этого срока — результата нет, хотя отказ телефона ещё победит. Здесь
 * отправитель — панель, а глобальный мост при этом отступает сразу
 * (`skip:panel-sends`), так что соседа, ждущего ответа, нет; мост-отправитель
 * считает этот срок только после ответа панели на снятие своего вопроса.
 */
export const DENY_PROOF_MS = 15_000;
/** Дольше разрешённого вызова не ждём: долгая команда кладёт результат минутами. */
export const DECIDED_KEEP_MS = 2 * 60_000;
/** Слова CLI в результате отказа в окне (claude 2.1.x, терминал и VS Code). */
const WINDOW_REJECTED = /doesn't want to proceed with this tool use/i;
const TAIL_BYTES = 512 * 1024;

/**
 * Проиграло ли решение телефона окну. `true` — CLI применил ответ окна;
 * `false` — решение телефона применено (или проверить нечем); `undefined` —
 * пока не видно, спросить позже.
 */
export function decisionLost(
  phone: PhoneDecision,
  seen: ToolResultSeen | null | undefined,
  ageMs: number,
): boolean | undefined {
  // Транскрипт не прочли — исправлять нечем: остаётся записанное решение.
  if (seen === undefined) return false;
  if (seen === null) {
    if (phone === 'deny' && ageMs >= DENY_PROOF_MS) return true;
    return ageMs >= DECIDED_KEEP_MS ? false : undefined;
  }
  if (typeof phone === 'object') return answersLost(phone.answers, seen);
  // Известная неточность: окно разрешило, а сам вызов упал (ошибка не словами
  // отказа CLI) — читается как применённый отказ телефона, и строка итога
  // остаётся «⛔ Запрещено». Отличить можно было бы по тексту отказа хука в
  // результате, но дословно ли CLI его кладёт, не проверено — ложное «на
  // компьютере» на каждом отказе с телефона хуже редкой гонки с падением.
  if (phone === 'deny') return !seen.isError;
  return seen.isError && WINDOW_REJECTED.test(seen.text);
}

/**
 * Ответы окна, которых телефон дать не может: телефон передаёт CLI только
 * `answers`, а просьба о новых вопросах, свободный ответ, уход в простой и «не
 * ответил» рождаются в самом окне (claude 2.1.322,
 * mapToolResultToToolResultBlockParam: «The user asked for more questions …»,
 * «The user responded: …», «Before going idle the user had selected: …», «The
 * user did not answer the questions.»).
 */
const WINDOW_ONLY =
  /^The user asked for more questions|^The user responded: |\n\nBefore going idle the user had selected: |^The user did not answer the questions\./;

/**
 * Ответ телефона на вопрос проиграл: окно отклонило вопрос, результат одного из
 * видов, которые даёт только окно, или CLI назвал хоть один вопрос телефона, но
 * пары `"<вопрос>"="<ответ телефона>"` хоть для одного вопроса нет. Ответ
 * телефона CLI повторяет дословно для каждого вопроса («Your questions have been
 * answered: …» или «The user answered: …»; кавычки внутри не экранируются), так
 * что полный набор пар значит, что применён телефон. Не назван ни один вопрос
 * телефона и вид незнакомый — решение телефона остаётся (повторная проверка 3,
 * 15.11.2026: уточнение без ответа на второй вопрос, «responded» и «не ответил»
 * раньше читались как победа телефона).
 */
function answersLost(answers: { [question: string]: string }, seen: ToolResultSeen): boolean {
  if (WINDOW_REJECTED.test(seen.text) || WINDOW_ONLY.test(seen.text)) return true;
  const entries = Object.entries(answers);
  if (!entries.some(([question]) => seen.text.includes(`"${question}"=`))) return false;
  return entries.some(([question, answer]) => !seen.text.includes(`"${question}"="${answer}"`));
}

/** Результат вызова в записях транскрипта; нет — `null`. */
export function toolResultIn(records: readonly Record[], toolUseId: string): ToolResultSeen | null {
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const content = records[i]?.message?.content;
    if (!Array.isArray(content)) continue;
    const block = content.find(
      (part) => part.type === 'tool_result' && part.tool_use_id === toolUseId,
    );
    if (block) return { isError: block.is_error === true, text: textOf(block.content) };
  }
  return null;
}

/**
 * Результат вызова сессии вне панели: файл субагента первым, потом сессии.
 * `undefined` — транскрипта нет или он не читается; `null` — результата пока нет.
 */
export function readToolResult(
  projectsDir: string,
  ask: DecidedAsk,
): ToolResultSeen | null | undefined {
  try {
    const main = findTranscript(projectsDir, ask.sessionId);
    if (!main) return undefined;
    const agent = (ask.agentId ?? '').replace(/[^\w-]/g, '');
    const own = agent
      ? join(main.replace(/\.jsonl$/i, ''), 'subagents', `agent-${agent}.jsonl`)
      : undefined;
    for (const path of own && existsSync(own) ? [own, main] : [main]) {
      const seen = toolResultIn(readTailRecords(path, TAIL_BYTES), ask.toolUseId);
      if (seen) return seen;
    }
    return null;
  } catch {
    return undefined;
  }
}

function textOf(content: string | ContentBlock[] | undefined): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => (typeof part.text === 'string' ? part.text : '')).join('\n');
}
