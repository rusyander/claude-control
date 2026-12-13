/**
 * Сценарий «дорожки ревью» над `@agentdeck/stub-model`: модель сеанса ревью ядра, которая читает
 * метку режима моделей ревью в брифе (`[review-mode …]`, контракты `reviewModeTag`) и зовёт
 * субагентов так, как их позвал бы оркестратор deep-review этого режима, — по одному Agent за ход:
 * дорожки `deep-review r1 lane Z<i>`, близнец `deep-review r1 Z<k> twin` (если он в режиме есть),
 * проверяющие `deep-review verify F<j> <важность>` (🔴🟡❓ — моделью проверяющих, 🟢 — моделью
 * зелёных; нет её — 🟢 без проверяющего), а в быстром — один `deep-review merge`. Opus — субагент без
 * поля `model`: он наследует модель сеанса.
 *
 * Модель без памяти: сколько субагентов уже позвано, видно по вызовам Agent в истории запроса.
 * Все позваны — шаг `null`, ход дальше ведёт остальной сценарий; `null` и тогда, когда Agent не
 * предложен (боковой запрос CLI). Запрос субагента (первая реплика несёт метку `SUB_MARK`)
 * получает `DONE`; запрос без метки режима — текст `NO_REVIEW_MODE`.
 * Только Anthropic messages — сеанс ревью ядра идёт через Claude. Своего кода SSE здесь нет.
 */

/** Метка в вводной субагента: по ней заглушка узнаёт запрос субагента. */
export const SUB_MARK = 'REVIEW_LANE_TASK';
/** Ответ на запрос без метки режима. */
export const NO_REVIEW_MODE = 'NO_REVIEW_MODE';
/** Инструменты запуска субагента у Claude Code: новое имя и старое. */
const AGENT_TOOLS = ['Agent', 'Task'];

/** Тот же разбор, что `parseReviewModeTag` контрактов: пакет без зависимостей держит свою копию. */
const TAG =
  /\[review-mode (mixed|strict|fast) lanes=(sonnet|opus) twin=(sonnet|opus|none) provers=(sonnet|opus) green=(sonnet|opus|none)\]/;

const orNull = (v) => (v === 'none' ? null : v);

/** Метка режима в тексте; нет — `null`. */
export function parseReviewTag(text) {
  const m = TAG.exec(String(text ?? ''));
  if (!m) return null;
  return { mode: m[1], lanes: m[2], twin: orNull(m[3]), provers: m[4], green: orNull(m[5]) };
}

/** Находки по умолчанию: одна важная и одна мелкая — видно обе модели проверяющих. */
const DEFAULT_FINDINGS = [
  { id: 'F1', sev: '🔴' },
  { id: 'F2', sev: '🟢' },
];

/** Модель в аргументах Agent: Opus — без поля. */
const withModel = (model) => (model && model !== 'opus' ? { model } : {});

/**
 * Последовательность субагентов режима: `{ description, model }` по порядку (`model: null` — без
 * поля). `plan.lanes` — число дорожек (2), `plan.twinOf` — номер дорожки утверждений (1),
 * `plan.findings` — находки с важностью.
 */
export function reviewLanesSequence(tag, plan = {}) {
  const lanes = plan.lanes ?? 2;
  const twinOf = plan.twinOf ?? 1;
  const findings = plan.findings ?? DEFAULT_FINDINGS;
  const one = (description, model) => ({ description, model: model === 'opus' ? null : model });
  const out = [];
  for (let i = 1; i <= lanes; i += 1) out.push(one(`deep-review r1 lane Z${i}`, tag.lanes));
  if (tag.twin) out.push(one(`deep-review r1 Z${twinOf} twin`, tag.twin));
  if (tag.mode === 'fast') {
    out.push(one('deep-review merge', tag.provers));
    return out;
  }
  for (const f of findings) {
    const model = f.sev === '🟢' ? tag.green : tag.provers;
    if (model) out.push(one(`deep-review verify ${f.id} ${f.sev}`, model));
  }
  return out;
}

const textsOf = (message) =>
  typeof message?.content === 'string'
    ? [message.content]
    : (Array.isArray(message?.content) ? message.content : [])
        .filter((part) => part?.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text);

/**
 * Шаг сеанса ревью по метке режима. Позванных субагентов считает по вызовам Agent в истории,
 * следующего зовёт по `reviewLanesSequence`; все позваны — `null`.
 */
export function reviewLanesStep(ctx, plan = {}) {
  const messages = Array.isArray(ctx.request.body?.messages) ? ctx.request.body.messages : [];
  const first = messages.find((message) => message?.role === 'user');
  if (textsOf(first).some((text) => text.includes(SUB_MARK))) return 'DONE';
  const tag = parseReviewTag(ctx.request.raw);
  if (!tag) return NO_REVIEW_MODE;
  const offered = ctx.info?.tools?.map((tool) => tool.name) ?? [];
  const name = AGENT_TOOLS.find((tool) => offered.includes(tool));
  // Метка есть, а запускать субагента нечем: боковой запрос CLI (заголовок, сводка) — его ведёт
  // остальной сценарий.
  if (!name) return null;
  const spawned = messages
    .filter((message) => message?.role === 'assistant' && Array.isArray(message.content))
    .flatMap((message) => message.content)
    .filter((part) => part?.type === 'tool_use' && AGENT_TOOLS.includes(part.name)).length;
  const next = reviewLanesSequence(tag, plan)[spawned];
  if (!next) return null;
  return {
    tool: {
      name,
      args: {
        description: next.description,
        prompt: `${SUB_MARK} ${next.description}: answer DONE.`,
        subagent_type: 'general-purpose',
        ...withModel(next.model),
      },
    },
  };
}
