import type { BriefPart } from './brief.types.ts';
import type { PlanHandoffRef } from './sections.types.ts';

/**
 * Передача плана исполнителю единицы (D7): шаг работы в новой сессии не видел разговора плана, а
 * договор плана (`PLAN_CONTRACT`) писался для исполнителя без другого контекста. Часть несёт
 * `handoff` шага плана (цель, готово когда, вне рамок, допущения, риски, премортем) и кусок этой
 * единицы — роль, проверку, требования, входы, файлы и интерфейс. Своя корзина
 * (`plan-handoff`, 2000 байт): состояние единицы (находки, прошлая попытка) она не теснит.
 * Длинное режется с пометкой, сколько показано (03:136: «no unmarked truncation»); строки сверх
 * предела части выпадают целиком, и часть называет, сколько их.
 */

const FROM = 'context/brief';

const REQUEST_FIRST =
  "Requirements come from the request and outrank this plan: where the plan's files or interface contradict a requirement's words (names, codes, signatures, fields), meet the requirement and say so in the handoff.";

/** Байты всей части (корзина 2000 минус заголовок блока и запас). */
export const PLAN_PART_BYTES = 1800;
/** Байты текста передачи плана. */
export const PLAN_HANDOFF_BYTES = 900;
/** Байты одной строки куска (интерфейс, список файлов, входы). */
export const PLAN_LINE_BYTES = 400;
/** Сколько элементов списка (файлы, входы, требования) называется; остальные — числом. */
export const PLAN_LISTED = 12;

const bytesOf = (s: string): number => Buffer.byteLength(s, 'utf8');

/** Срез по кодовым точкам с пометкой; влезает — как есть. */
function cut(text: string, max: number, what: string): string {
  const total = bytesOf(text);
  if (total <= max) return text;
  let out = '';
  let used = 0;
  for (const ch of text) {
    const size = bytesOf(ch);
    if (used + size > max) break;
    out += ch;
    used += size;
  }
  return `${out.trimEnd()}… (${what} cut at ${used} of ${total} bytes)`;
}

const list = (items: readonly string[]): string => {
  const head = items.slice(0, PLAN_LISTED).join(', ');
  const more = items.length - PLAN_LISTED;
  return more > 0 ? `${head} (+${more} more)` : head;
};

function pieceLines(piece: NonNullable<PlanHandoffRef['piece']>): string[] {
  const out = [`Your unit in that plan: ${piece.name}${piece.role ? ` (${piece.role})` : ''}`];
  const item = (label: string, value: string) =>
    out.push(cut(`- ${label}: ${value}`, PLAN_LINE_BYTES, label));
  const check = piece.check ?? piece.spec?.check;
  if (check) item('check', check);
  if (piece.acRefs && piece.acRefs.length > 0) item('closes requirements', list(piece.acRefs));
  if (piece.inputs && piece.inputs.length > 0)
    item('takes', list(piece.inputs.map((i) => `${i.iface} from ${i.from}`)));
  if (piece.spec?.files && piece.spec.files.length > 0) item('files', list(piece.spec.files));
  const iface = piece.spec?.interface?.trim();
  if (iface) item('interface', iface);
  return out;
}

export function planHandoffPart(ref: PlanHandoffRef): BriefPart | null {
  const wanted: string[] = [];
  const handoff = ref.handoff?.trim() ?? '';
  if (handoff !== '')
    wanted.push(
      `Plan handoff (plan step ${ref.planStepId}):`,
      cut(handoff, PLAN_HANDOFF_BYTES, 'handoff'),
    );
  if (ref.piece) wanted.push(...pieceLines(ref.piece));
  if (wanted.length === 0) return null;
  // Запрос главнее плана (ts-l-04, этап 13: `gate` пошёл за договором плана против R1/R13): первой
  // строкой, чтобы обрезка по корзине её не отнимала.
  wanted.unshift(REQUEST_FIRST);
  const kept: string[] = [];
  let used = 0;
  let omitted = 0;
  for (const line of wanted) {
    const size = bytesOf(line) + 1;
    if (omitted > 0 || used + size > PLAN_PART_BYTES) {
      omitted++;
      continue;
    }
    kept.push(line);
    used += size;
  }
  if (omitted > 0) kept.push(`(${omitted} more plan lines omitted.)`);
  return { id: 'plan-handoff', text: kept.join('\n'), from: FROM };
}
