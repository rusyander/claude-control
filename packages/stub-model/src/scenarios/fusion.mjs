/**
 * Сценарий «слияние планов» над `@agentdeck/stub-model` (этап 18, P229): несколько моделей за одним
 * сервером — судья (провайдер по умолчанию, Anthropic messages) и планировщики-кандидаты, каждый на
 * своём диалекте (OpenAI chat, OpenAI responses, Google generateContent). Шаг сеанса узнаётся по
 * метке `[[step <stepDefId>:<round>]]` в реплике (её кладёт стенд ядра); ответ модели на шаге — по
 * плану: объект — тело вызова `step_done` текстом JSON (стенд ядра отдаёт его настоящему
 * инструменту, как это сделал бы CLI), `stall` — поток встаёт до ухода клиента (исхода нет),
 * `error` — 500 модели. Своего кода SSE здесь нет: ответ собирает пакет.
 */

import { startStubModel } from '../index.mjs';
import { own } from './own.mjs';

/** Диалект судьи — Claude на своём входе. */
export const FUSION_JUDGE_DIALECT = 'anthropic-messages';

/** Диалекты планировщиков: Qwen Code на своей модели, Codex и Gemini CLI на своих входах. */
export const FUSION_PLANNER_DIALECTS = Object.freeze([
  'openai-chat',
  'openai-responses',
  'google-genai',
]);

/** Метка шага в реплике сеанса. */
export const FUSION_STEP_MARK = /\[\[step ([^\]\s]+)\]\]/;

/** Метка шага для реплики: `[[step plan:0]]`. */
export function fusionStepMark(key) {
  return `[[step ${key}]]`;
}

/** Ответ модели, в котором план не найден: стенд ядра читает его как ход без вызова. */
export const FUSION_NO_CALL = 'no step_done in this turn';

const DEFAULT_USAGE = { input: 1500, output: 400 };

/**
 * Ход с вызовами инструментов перед `step_done`: `{ tools: [{ name, args }], done: тело }` — модель
 * зовёт инструменты (правка файла кандидатом, которому дан только план) и в том же ответе сдаёт план.
 * Поля `tools` тело `step_done` не несёт — форма не спутается с ответом-планом: объект с `tools`
 * без массива или без `done` — ошибка сценария, а не тело плана (как неизвестное действие).
 */
function toolsAct(act) {
  if (act === null || typeof act !== 'object' || !Object.hasOwn(act, 'tools')) return null;
  if (!Array.isArray(act.tools) || !Object.hasOwn(act, 'done'))
    throw new Error('fusion scenario: malformed tools turn (needs tools: [...] and done: {...})');
  return act;
}

/** Ход с вызовами инструментов перед планом (форма `toolsAct`). */
export function fusionWithTools(tools, done) {
  return { tools, done };
}

/**
 * Шаг сценария: план `model → (stepKey | '*') → ответ | 'stall' | 'error'`; расход
 * `model → { input, output }`. Нет строки плана — ответ без вызова (`FUSION_NO_CALL`).
 */
export function fusionStep(plan = {}, usage = {}) {
  return (ctx) => {
    const model = ctx.info.model ?? '';
    const key = FUSION_STEP_MARK.exec(ctx.info.userTexts.join('\n'))?.[1] ?? '';
    const row = own(plan, model);
    const act = own(row, key) ?? own(row, '*');
    if (act === 'stall') return { text: `${model} ${key} late`, stallMs: Infinity };
    if (act === 'error') return { error: { status: 500, message: 'model failed' } };
    // Опечатка в действии (`'stal'`) не читается как «без вызова»: сценарий делегирования бросает так же.
    if (typeof act === 'string') throw new Error(`fusion scenario: unknown action ${act}`);
    const used = own(usage, model) ?? DEFAULT_USAGE;
    const withTools = toolsAct(act);
    if (withTools) {
      const text = JSON.stringify(withTools.done);
      // Запрос уже несёт результат инструмента: вызовы выполнены, дальше — только план, как у
      // настоящей модели; повтор вызовов гнал бы CLI по кругу до предела его ходов.
      return ctx.info.hasToolResult
        ? { text, usage: used }
        : { text, tools: withTools.tools, usage: used };
    }
    const text = act === undefined ? FUSION_NO_CALL : JSON.stringify(act);
    return { text, usage: used };
  };
}

/** Тело вызова `step_done` из текста ответа; `null` — ответ без вызова. */
export function fusionCallOf(text) {
  if (typeof text !== 'string' || !text.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Сервер сценария: модели судьи и планировщиков (их отдаёт `GET …/models`). */
export async function startFusionStub(options = {}) {
  const stub = await startStubModel({
    ...(options.port === undefined ? {} : { port: options.port }),
    ...(options.trace ? { trace: options.trace } : {}),
    models: options.models ?? ['stub-model'],
    script: fusionStep(options.plan, options.usage),
  });
  return { stub, url: stub.baseUrl, close: () => stub.close() };
}
