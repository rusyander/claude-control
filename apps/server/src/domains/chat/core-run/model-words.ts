import {
  MODEL_WORD_NAMES,
  MODEL_WORDS_TEXT_MAX,
  recogniseModelWords,
} from '@agentdeck/contracts/model-words';
import { serverText } from '../../../lib/server-texts/server-texts.ts';
import type { ChatEvent } from '../chat-events.ts';
import type { CoreChatBook } from './core-run.types.ts';
import { isClaudeModelId } from './model-fit.ts';

/**
 * Модель словами человека в ходе чата (N5): «возьми Sonnet» в тексте хода шлёт ядру `set-model` на
 * всю задачу со словами (`words: {phrase, text}`) — ядро само сверяет фразу с тем же текстом.
 * Узнаются только модели Claude и только для разговора Claude: имя Claude другому CLI не уходит
 * (`modelForCli`). Текст хода — без вложений (их пути панель отрезает до разбора).
 */

export interface TurnWords {
  model: string;
  phrase: string;
  text: string;
}

const CLAUDE_WORD_MODELS = Object.keys(MODEL_WORD_NAMES).filter(isClaudeModelId);

/** Слова модели в тексте хода; другой CLI, пустой или слишком длинный текст — `null`. */
export function turnWordsOf(cli: string, text: string): TurnWords | null {
  if (cli !== 'claude' || !text.trim() || text.length > MODEL_WORDS_TEXT_MAX) return null;
  const found = recogniseModelWords(text, CLAUDE_WORD_MODELS);
  return found ? { ...found, text } : null;
}

/**
 * Поле `words` команды `set-model`. `turn` — cmdId сообщения шагу, которое несло слова: ядро
 * сверяет фразу ровно с ним (между сообщением и `set-model` могло лечь другое слово).
 */
export const wordsField = (
  w: TurnWords,
  turn?: string,
): { phrase: string; text: string; turn?: string } => ({
  phrase: w.phrase,
  text: w.text,
  ...(turn ? { turn } : {}),
});

/** Модель из слов для новой задачи: слова этого хода (с полем `words`) или перенесённые книгой. */
export interface ChosenWords {
  model: string;
  phrase: string;
  /** Есть — слова этого хода, ядро сверит их; нет — модель слов прежнего хода разговора. */
  words?: { phrase: string; text: string };
  carried: boolean;
}

/**
 * Слова этого хода главнее; без них — модель, которую прежний ход разговора оставил в книге,
 * если шапка с тех пор та же (смена шапки — новый прямой выбор человека) и разговор — Claude.
 */
export function chosenWords(
  heard: TurnWords | null,
  conversation: string | undefined,
  header: string,
  cli: string,
  book: Pick<CoreChatBook, 'wordsOf'>,
): ChosenWords | null {
  if (heard) {
    return { model: heard.model, phrase: heard.phrase, words: wordsField(heard), carried: false };
  }
  if (!conversation || cli !== 'claude') return null;
  const kept = book.wordsOf?.(conversation);
  return kept && kept.header === header
    ? { model: kept.model, phrase: kept.phrase, carried: true }
    : null;
}

/** Причина отказа ядра одной строкой: код и текст. */
export const refusalOf = (out: { code?: string; reason?: string }): string =>
  `${out.code ?? 'rejected'}: ${out.reason ?? ''}`.trim();

/** Заметка ленты: модель новой задачи взята из слов — с этого хода. */
export function wordsNotice(w: Pick<TurnWords, 'model' | 'phrase'>): ChatEvent {
  const textCode = 'chat-model-words-notice';
  const params = { model: w.model, phrase: w.phrase };
  return {
    kind: 'notice',
    code: 'modelWords',
    text: serverText(textCode, params),
    textCode,
    textParams: params,
  };
}

/** Исход смены модели идущей сессии: имя, которым CLI ответил, или причина английской прозой ядра. */
export type LiveSwitchOutcome = { ok: true; model: string } | { ok: false; reason: string };

/**
 * Заметка ленты о модели из слов в живом разговоре (фаза N, раунд 2): CLI сменил модель — со
 * следующего хода отвечает она (имя — как его назвал CLI); не сменил (отказ CLI или его молчание
 * дольше 10 с, маршрут с арендой, другой CLI) — следующие ходы идут прежней, а модель возьмёт
 * следующая задача разговора.
 */
export function liveSwitchNotice(
  w: Pick<TurnWords, 'model' | 'phrase'>,
  outcome: LiveSwitchOutcome,
): ChatEvent {
  const textCode = outcome.ok ? 'chat-model-words-live-notice' : 'chat-model-words-next-notice';
  const params: Record<string, string> = outcome.ok
    ? { model: outcome.model, phrase: w.phrase }
    : { model: w.model, phrase: w.phrase, reason: outcome.reason };
  return {
    kind: 'notice',
    code: 'modelWords',
    text: serverText(textCode, params),
    textCode,
    textParams: params,
  };
}

/**
 * Заметка ленты: исхода смены нет к концу ожидания панели. У ядра срока нет — смену держит
 * открытый инструмент или ещё не виденный конец хода, — поэтому заметка не называет модель
 * следующих ходов: исход придёт заметкой следующего хода разговора.
 */
export function pendingSwitchNotice(w: Pick<TurnWords, 'model' | 'phrase'>): ChatEvent {
  const textCode = 'chat-model-words-pending-notice';
  const params = { model: w.model, phrase: w.phrase };
  return {
    kind: 'notice',
    code: 'modelWords',
    text: serverText(textCode, params),
    textCode,
    textParams: params,
  };
}

/** Заметка ленты: ядро не приняло модель из слов; ход идёт дальше прежней моделью. */
export function wordsRefusedNotice(w: Pick<TurnWords, 'model'>, reason: string): ChatEvent {
  const textCode = 'chat-model-words-refused-notice';
  const params = { model: w.model, reason };
  return {
    kind: 'notice',
    code: 'modelWords',
    text: serverText(textCode, params),
    textCode,
    textParams: params,
  };
}
