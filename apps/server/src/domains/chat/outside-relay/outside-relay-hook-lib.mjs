// Чистая часть хука панели: разбор хвоста транскрипта и ответы CLI. Отдельно от
// самого хука, чтобы её проверяли тесты, — хук запускается голым node, без
// сборки, поэтому .mjs.
import { existsSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Транскрипты, где может лежать вызов: сначала собственный файл субагента,
 * потом тот, что CLI передал хуку. Вызов субагента в транскрипте родителя не
 * пишется — без его файла вопрос субагента не находился и не доходил до
 * телефона и Telegram. Раскладка `<транскрипт без .jsonl>/subagents/agent-<id>.jsonl`
 * взята у личного моста владельца, проверенного на живых сессиях.
 */
export function transcriptsOf(input) {
  const path = String(input?.transcript_path || '');
  const agent = String(input?.agent_id || '').replace(/[^\w-]/g, '');
  const own =
    agent && path ? join(path.replace(/\.jsonl$/i, ''), 'subagents', `agent-${agent}.jsonl`) : '';
  return [own, path].filter(
    (p, i, all) => p && all.indexOf(p) === i && (i === all.length - 1 || existsSync(p)),
  );
}

/**
 * Записи хвоста транскрипта: вызовы инструментов и их результаты. Первая
 * строка хвоста обычно обрезана посередине — её и любую битую строку
 * пропускаем.
 */
export function scanTranscript(text) {
  const uses = [];
  const results = new Set();
  for (const line of text.split('\n')) {
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    const content = record?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block?.type === 'tool_use' && typeof block.id === 'string') {
        uses.push({ id: block.id, name: block.name, input: block.input });
      }
      if (block?.type === 'tool_result' && typeof block.tool_use_id === 'string') {
        results.add(block.tool_use_id);
      }
    }
  }
  return { uses, results };
}

/**
 * Какой вызов ждёт решения. Во входе `PermissionRequest` нет id вызова (замер
 * 11.10.2026, claude 2.1.286), а запись о вызове уже лежит в транскрипте к
 * старту хука. Среди вызовов того же инструмента без результата берём тот, чей
 * ввод совпал; не совпал ни один — последний.
 */
export function findToolUseId(text, toolName, input) {
  const { uses, results } = scanTranscript(text);
  const open = uses.filter((use) => use.name === toolName && !results.has(use.id));
  const wanted = JSON.stringify(input ?? {});
  const exact = open.filter((use) => JSON.stringify(use.input ?? {}) === wanted);
  return (exact.at(-1) ?? open.at(-1))?.id;
}

/** Ответили ли на вызов в окне: его результат уже в транскрипте. */
export function hasToolResult(text, toolUseId) {
  return scanTranscript(text).results.has(toolUseId);
}

/**
 * Отказ для CLI. Владелец ответил своим текстом вместо «разрешить» — агент
 * получает этот текст и продолжает с ним, а не упирается в голое «нет»
 * (формулировка личного моста владельца, на ней агенты уже работают).
 */
function denyOf(message) {
  const text = typeof message === 'string' ? message.trim() : '';
  if (!text) return { behavior: 'deny', message: 'Пользователь запретил это действие с телефона.' };
  return {
    behavior: 'deny',
    message: `Владелец ответил из Telegram вместо разрешения: «${text}». Учти ответ и продолжай.`,
  };
}

/** Решение с телефона в форме, которую CLI ждёт от хука `PermissionRequest`. */
export function permissionOutput(result, toolInput) {
  if (result?.state === 'answered') {
    return {
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'allow', updatedInput: { ...toolInput, answers: result.answers } },
      },
    };
  }
  if (result?.state === 'decided') {
    return {
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: result.behavior === 'allow' ? { behavior: 'allow' } : denyOf(result.message),
      },
    };
  }
  return undefined;
}

/** Текст для агента: что человек написал с телефона, пока тот работал. */
function phoneMessagesText(texts) {
  const body = texts.map((text) => text.trim()).join('\n\n---\n\n');
  return (
    'Пользователь написал с телефона, пока ты работал. Прочитай и учти это сейчас, ' +
    `не дожидаясь конца задачи:\n\n${body}`
  );
}

/**
 * Сообщения в ход: после шага — контекстом к результату (`PostToolUse`), в
 * конце хода — отказом остановиться с причиной (`Stop`), и ход продолжается.
 */
export function messagesOutput(event, texts) {
  if (texts.length === 0) return undefined;
  const text = phoneMessagesText(texts);
  if (event === 'PostToolUse') {
    return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: text } };
  }
  if (event === 'Stop') return { decision: 'block', reason: text };
  return undefined;
}
