/**
 * Сценарий «делегирование» над `@agentdeck/stub-model` (этап 18, S1–S8): две модели за одним
 * сервером — делегат на маршруте своей модели (`local:*`) и верхний выбор провайдера по умолчанию.
 * Шаг сеанса узнаётся по метке `[[step <stepDefId>:<round>]]` в реплике (её кладёт стенд ядра);
 * что делает модель на шаге — по плану: `pass` — ответ с расходом, `stall` — поток встаёт до
 * `release()`/ухода клиента (исхода нет), `busy` — 503 «слот занят», как у llama-server без места.
 * Расход ответа — по модели (`usage`): из него стенд пишет `turn.usage`, по нему считается счёт
 * экономии (S8). Диалект — тот, которым ходит CLI вызывающего: Claude — Anthropic messages, Qwen
 * Code на своей модели — openai-chat, на своём входе — диалект его поставщика (P2); сервер пакета
 * отвечает на каждый по своему пути. Своего кода SSE здесь нет: ответ собирает пакет.
 */

import { startStubModel } from '../index.mjs';
import { own } from './own.mjs';

/**
 * Диалекты, которыми делегаты ходят на заглушку: Claude — Anthropic messages; Qwen Code, Goose,
 * Kimi Code и OpenCode на своей модели — OpenAI chat; Codex — OpenAI responses; Gemini CLI —
 * Google generateContent. Модель и метка шага берутся из запроса каждого (у Google модель — в
 * пути), план и расход общие; проверка сценария гоняет все действия во всех четырёх.
 */
export const DELEGATION_DIALECTS = Object.freeze([
  'anthropic-messages',
  'openai-chat',
  'openai-responses',
  'google-genai',
]);

/** Метка шага в реплике сеанса. */
export const STEP_MARK = /\[\[step ([^\]\s]+)\]\]/;

/** Метка шага для реплики: `[[step work:0]]`. */
export function stepMark(key) {
  return `[[step ${key}]]`;
}

const DEFAULT_USAGE = { input: 1000, output: 200 };

/**
 * Шаг сценария: план `model → (stepKey | '*') → действие`, расход `model → { input, output }`.
 * Нет строки плана — `pass`.
 */
export function delegationStep(plan = {}, usage = {}) {
  return (ctx) => {
    const model = ctx.info.model ?? '';
    const key = STEP_MARK.exec(ctx.info.userTexts.join('\n'))?.[1] ?? '';
    const row = own(plan, model);
    const act = own(row, key) ?? own(row, '*') ?? 'pass';
    // Текст после остановки не уходит, пока поток стоит: клиент, ушедший раньше, исхода не видит.
    if (act === 'stall') return { text: `${model} ${key} late`, stallMs: Infinity };
    if (act === 'busy') return { error: { status: 503, message: 'no free slot' } };
    if (act !== 'pass') throw new Error(`delegation scenario: unknown action ${act}`);
    return { text: `${model} ${key} done`, usage: own(usage, model) ?? DEFAULT_USAGE };
  };
}

/** Сервер сценария: модели — делегат и верхний выбор (их отдаёт `GET …/models`). */
export async function startDelegationStub(options = {}) {
  const stub = await startStubModel({
    ...(options.port === undefined ? {} : { port: options.port }),
    ...(options.trace ? { trace: options.trace } : {}),
    models: options.models ?? ['stub-model'],
    script: delegationStep(options.plan, options.usage),
  });
  return { stub, url: stub.baseUrl, close: () => stub.close() };
}
