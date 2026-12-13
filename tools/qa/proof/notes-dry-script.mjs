/**
 * Сухая модель прогона вмешательств цепочки B с заметками к правкам (P9 + P10): та же
 * `proofDryScript` ядра, но чат перехвата отвечает как у ноги заметок — на первое слово («человек
 * взял единицу вручную») готовностью, на сообщение «Заметки к правкам» правками файлов копии и
 * «заметки приняты». Всё прочее (шаги ведущего, работы, ревью, боковые запросы CLI) — внутренний
 * сценарий как есть, поэтому темп `paceMs` и удержание `holdFile` его по-прежнему держат.
 *
 * Ходы заметок и готовность — `notesReply` / `takeoverReply` из `live/model.mjs`, те же, что у ноги
 * заметок: своей копии логики разбора заметок здесь нет.
 *
 * Модуль грузят и сервер маршрута-заглушки ядра (`routes.stub[].script.module`), и вход CLI стенда
 * в процессе драйвера — под strip-types, как `pair-dry-script.mjs`.
 */
import { proofDryScript } from '../../../apps/core/src/stub-tasks/__fixtures__/proof/dry-script.ts';
import { notesReply, takeoverReply } from './live/model.mjs';

/** Сценарий для `routes.stub[].script`: `{ module: <этот файл>, export: 'proofNotesDryScript', args: [{ refFile, paceMs?, holdFile? }] }`. */
export function proofNotesDryScript(input) {
  const inner = proofDryScript(input);
  return (ctx) => {
    const body = ctx.request.body ?? {};
    return notesReply(body) ?? takeoverReply(body) ?? inner(ctx);
  };
}
