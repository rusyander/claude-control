import { GUARD_RULES_DIR } from '@agentdeck/contracts/backend-guard-store';
import type { PermissionAsk } from '../../adapters/adapter.types.ts';
import { sha256OfText } from '../../journal/line.ts';
import { classify, type GuardConfig, type GuardHit } from '../../platform/backend-guard.ts';
import type { GuardFinding, PermitContext } from './permit.types.ts';

/**
 * Защита бэкенда проекта поверх суда права (исключение P04, 06b §Project backend guard): человек сам
 * поставил в проект `.claude/backend-guard.json` — команду или вызов MCP, который она узнаёт, решает
 * только человек. Разрешение судьи с попаданием защиты становится отказом с пунктом 3 (всегда
 * блокирующий; автоподтверждение и Telegram его не открывают), а отказ судьи остаётся как был:
 * защита только добавляет вопрос, ничего не открывает. Нет защиты (`backendGuard` нет или файла
 * нет) — текст команды не читается вовсе.
 *
 * - Ключ вопроса (`guard.callHash`, полный sha256: под маской журнала живут только 40/64 hex) —
 *   хеш ВСЕГО вызова: вид действия, инструмент (Bash и PowerShell — разные), цель (имя
 *   инструмента MCP), весь вход каноническим JSON (все типы значений, ключи по порядку, без
 *   обрезки) и папка, где вызов исполнится. «Разрешить» для `staging … dry_run:true` не открывает
 *   `prod … dry_run:false`, а хвост за любой длиной — новый ключ.
 * - Узнаются все правила, а не первое: карточка называет каждое попадание.
 * - Команда или вызов MCP со словом `backend-guard` в тексте (файл настроек, запись увиденных
 *   правил в доме ядра, маршрут панели `/api/backend-guard/…`) — тоже вопрос человеку: иначе модель
 *   одной командой снимала бы или сужала правила и следующей исполняла то, что они держали. Правка
 *   — по пути: сам файл `backend-guard.json` или файл в `backend-guard-rules/`. Снос обходом (имя
 *   собрано по частям) правил текущего чата не снимает: чат держит увиденное (`permit-sources.ts`).
 */

/** Имя файла настроек защиты: вызов, который его называет, решает человек. */
export const GUARD_FILE = 'backend-guard.json';

/**
 * Слово, по которому команда или вызов MCP держится как правка настроек защиты (без учёта регистра).
 * Узнаёт команды, а не сдерживает модель: имя, собранное кодом по частям, мимо; чат держит увиденные
 * правила и тогда, а отделить исполнение от панели может только песочница.
 */
export const GUARD_WORD = 'backend-guard';

/** Попадание «вызов трогает настройки защиты» — не правило классификатора, а правило ядра. */
export const GUARD_FILE_RULE = 'guard-config';

/**
 * Предел текста вызова, который несёт решение (карточка панели): строка журнала не длиннее 64 КБ.
 * Ключ считается по всему вызову — обрезан только показ, и обрезка названа в самом тексте.
 */
export const GUARD_CALL_SHOWN_MAX = 32_000;

/** Поля входа exec, которые только описывают вызов и не исполняются: в ключ не идут. */
const EXEC_PROSE_FIELDS: ReadonlySet<string> = new Set(['description']);

/** JSON с ключами по порядку на каждом уровне: один вход — одна строка, ничего не отброшено. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
}

/** Все строки входа MCP одним текстом — без предела глубины и длины: SQL прячется где угодно. */
export function mcpFullText(input: unknown): string {
  const parts: string[] = [];
  const walk = (value: unknown): void => {
    if (typeof value === 'string') parts.push(value);
    else if (Array.isArray(value)) for (const item of value) walk(item);
    else if (value && typeof value === 'object')
      for (const item of Object.values(value)) walk(item);
  };
  walk(input);
  return parts.join('\n');
}

/** Каждое правило, которое узнаёт текст: классификатор называет первое — остальные по очереди. */
export function allHits(text: string, config: GuardConfig, kind: 'bash' | 'mcp'): GuardHit[] {
  const hits: GuardHit[] = [];
  const disabled = Array.isArray(config.disabled) ? [...config.disabled] : [];
  for (;;) {
    const hit = classify(text, { ...config, disabled }, kind);
    if (!hit) return hits;
    hits.push(hit);
    disabled.push(hit.rule);
  }
}

function guardFileHit(ask: PermissionAsk, text: string): { rule: string; match: string }[] {
  if (ask.action !== 'edit') {
    // Команда и вызов MCP — по слову: файл, запись правил в доме ядра и маршрут панели
    // `/api/backend-guard/…` (снять защиту, сузить настройки) называют его все.
    return text.toLowerCase().includes(GUARD_WORD)
      ? [{ rule: GUARD_FILE_RULE, match: GUARD_WORD }]
      : [];
  }
  // Правка — по пути: файл защиты или файл записи правил; исходники с этим словом в пути — обычная правка.
  const parts = ask.target.replaceAll('\\', '/').toLowerCase().split('/');
  if (parts.at(-1) === GUARD_FILE) return [{ rule: GUARD_FILE_RULE, match: GUARD_FILE }];
  return parts.slice(0, -1).includes(GUARD_RULES_DIR)
    ? [{ rule: GUARD_FILE_RULE, match: GUARD_RULES_DIR }]
    : [];
}

/** Текст вызова для человека: целиком, а сверх предела — начало и конец с названным пропуском. */
export function shownCall(text: string, max = GUARD_CALL_SHOWN_MAX): string {
  if (text.length <= max) return text;
  const head = Math.floor((max * 3) / 4);
  const tail = max - head;
  const skipped = text.length - head - tail;
  return `${text.slice(0, head)}\n[… ${skipped} chars not shown …]\n${text.slice(-tail)}`;
}

function keyInput(ask: PermissionAsk, input: unknown): unknown {
  if (ask.action !== 'exec' || !input || typeof input !== 'object' || Array.isArray(input)) {
    return input;
  }
  return Object.fromEntries(
    Object.entries(input as Record<string, unknown>).filter(([key]) => !EXEC_PROSE_FIELDS.has(key)),
  );
}

/**
 * Ключ вопроса защиты: весь вызов и папка, где он исполнится (`cwd` хука Claude — папка после
 * `cd`; `workdir` Codex и `directory` Gemini — поля входа, они в ключе вместе с ним).
 */
export function guardCallHash(ask: PermissionAsk, input: unknown, cwd: string | null): string {
  return sha256OfText(
    canonicalJson({
      action: ask.action,
      tool: ask.tool,
      target: ask.target,
      // Текст, который судил классификатор, — тоже в ключе: вход переходника мог его не нести.
      display: ask.display,
      input: keyInput(ask, input),
      cwd,
    }),
  );
}

/**
 * Попадание защиты в вызов, который судья права разрешил, — факты для пункта 3; решение из них
 * делает `decidePermit` (один судья класса `permit`, P01). `null` — защиты нет или она вызов не
 * узнала.
 */
export function guardHoldFor(
  ask: PermissionAsk,
  input: unknown,
  ctx: PermitContext,
  cwd: string | null = null,
): GuardFinding | null {
  if (ask.action !== 'exec' && ask.action !== 'mcp' && ask.action !== 'edit') return null;
  const config = ctx.backendGuard?.();
  if (!config) return null;
  // Оболочка любая (Bash, PowerShell): слова команды те же, классификатор один (R4).
  const text =
    ask.action === 'exec' ? ask.display : ask.action === 'mcp' ? mcpFullText(input) : ask.target;
  const kind = ask.action === 'mcp' ? 'mcp' : 'bash';
  const hits = [
    ...(ask.action === 'edit' ? [] : allHits(text, config, kind)),
    ...guardFileHit(ask, text),
  ];
  const first = hits[0];
  if (!first) return null;
  const call =
    ask.action === 'mcp'
      ? `${ask.target} ${JSON.stringify(input ?? {}, null, 2)}`
      : ask.action === 'exec'
        ? ask.display
        : `${ask.tool} ${ask.target}`;
  return {
    guard: {
      rule: first.rule,
      match: first.match,
      hits,
      callHash: guardCallHash(ask, input, cwd),
      bareHash: guardCallHash(ask, input, null),
      call: shownCall(call),
      cwd,
    },
    reason:
      `project backend guard: ${hits.map((h) => `${h.rule} — ${h.match}`).join('; ')}; ` +
      'the human decides in the panel; an allow opens one run of exactly this call',
  };
}
