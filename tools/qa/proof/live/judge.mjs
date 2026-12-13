/**
 * Суд живых ног этапа 13 (P10) — чистые функции над журналами ядра, следами модели и тем, что
 * драйвер прочёл на экране и на диске. Каждый суд возвращает `{ checks: [{ name, ok, detail }] }`;
 * нога зелёная, только когда все проверки истинны. Ввода/вывода здесь нет — его мутации проверяют
 * `judge.test.mjs` (суд обязан краснеть на двойной отправке и на вызове модели при повторе).
 */

const check = (name, ok, detail = '') => ({ name, ok: Boolean(ok), detail: String(detail) });

/** Строки всех журналов вида `kind`. `journals` — `{ [taskId]: lines[] }`. */
export function linesOf(journals, kind) {
  const out = [];
  for (const [taskId, lines] of Object.entries(journals))
    for (const line of lines) if (line?.kind === kind) out.push({ taskId, line });
  return out;
}

/**
 * Заметки к правкам — ОДНО сообщение: ровно одна принятая команда `message-to-step`, несущая все
 * метки заметок; ровно одна доставка с её id; на диске копии — каждая замена из заметок.
 * `files` — `{ [path]: текст файла после хода }`, `edits` — `[{ path, mark, replace }]`.
 */
export function judgeDiffNotes({ journals, edits, files, sends = null }) {
  const marks = edits.map((e) => e.mark);
  const withMarks = linesOf(journals, 'command.received').filter(
    ({ line }) =>
      line.data?.kind === 'message-to-step' &&
      marks.some((m) => String(line.data?.fields?.text ?? '').includes(m)),
  );
  const carriesAll = withMarks.filter(({ line }) =>
    marks.every((m) => String(line.data.fields.text).includes(m)),
  );
  const ids = new Set(withMarks.map(({ line }) => line.cmdId));
  const delivered = linesOf(journals, 'message.delivered').filter(({ line }) =>
    ids.has(line.data?.ref?.id),
  );
  const checks = [
    check(
      `одна команда message-to-step с метками заметок (${withMarks.length})`,
      withMarks.length === 1,
      withMarks.map(({ line }) => line.cmdId).join(', '),
    ),
    check(
      `она несёт все ${marks.length} заметки`,
      carriesAll.length === 1 && withMarks.length === 1,
      marks.join(', '),
    ),
    check(
      `одна доставка этого сообщения (${delivered.length})`,
      delivered.length === 1 && withMarks.length === 1,
      delivered.map(({ line }) => `${line.data.ref.id}@${line.seq}`).join(', '),
    ),
  ];
  if (sends !== null)
    checks.push(
      check(
        `одна отправка /chat/send с метками (${sends.length})`,
        sends.length === 1,
        sends.map((s) => s.slice(0, 80)).join(' | '),
      ),
    );
  for (const e of edits)
    checks.push(
      check(
        `${e.path}: строка заменена на «${e.replace}»`,
        String(files[e.path] ?? '').includes(e.replace),
        String(files[e.path] ?? '(нет файла)').slice(0, 300),
      ),
    );
  return { checks };
}

/**
 * Повтор записанного сценария — 0 вызовов модели: за время повтора ни одной новой задачи ядра,
 * ни одного `session.started` ни в одном журнале, ни одного запроса у заглушек модели (сухой
 * прогон; в настоящем — `null`, счёт только по журналам). `before`/`after` — снимки
 * `{ tasks: string[], sessions: number, modelCalls: number | null }`.
 */
export function judgeReplayZero({ before, after, outcome }) {
  const fresh = after.tasks.filter((t) => !before.tasks.includes(t));
  const checks = [
    check(
      `повтор прошёл и сказал «модель не вызывалась» (${outcome?.text?.slice(0, 120) ?? 'нет'})`,
      outcome?.ok === true && /модель не вызывалась/.test(outcome?.text ?? ''),
      outcome?.text ?? '',
    ),
    check(`новых задач ядра нет (${fresh.length})`, fresh.length === 0, fresh.join(', ')),
    check(
      `новых сеансов модели нет (session.started ${before.sessions} → ${after.sessions})`,
      after.sessions === before.sessions,
    ),
  ];
  if (before.modelCalls !== null && after.modelCalls !== null)
    checks.push(
      check(
        `запросов к модели нет (${before.modelCalls} → ${after.modelCalls})`,
        after.modelCalls === before.modelCalls,
      ),
    );
  return { checks };
}

/**
 * Расхождение после правки интерфейса: карточка с упавшим шагом и РОВНО одна задача прохода
 * (ссылка на неё и одна новая задача ядра за время повтора).
 */
export function judgeMismatch({ before, after, card }) {
  const fresh = after.tasks.filter((t) => !before.tasks.includes(t));
  return {
    checks: [
      check(`карточка расхождения на экране (${card?.count ?? 0})`, card?.count === 1),
      check(
        `в карточке назван упавший шаг (${card?.step ?? 'нет'})`,
        Boolean(card?.step),
        card?.text ?? '',
      ),
      check(
        `одна ссылка на задачу прохода (${card?.links ?? 0})`,
        card?.links === 1,
        card?.href ?? '',
      ),
      check(
        `одна новая задача ядра — проход расхождения (${fresh.length})`,
        fresh.length === 1,
        fresh.join(', '),
      ),
      check(
        'ссылка ведёт на эту задачу',
        fresh.length === 1 && String(card?.href ?? '').includes(fresh[0]),
        card?.href ?? '',
      ),
    ],
  };
}

/**
 * Карточка лимита: оценка ждёт окна в журнале (`task.transition` событием `window-wait`), вид задачи
 * несёт ожидание с вердиктом и сбросом, карточка видна на экране запуска и в окне задачи доски.
 */
export function judgeLimit({ journal, view, launchCard, boardCard }) {
  const waits = journal.filter(
    (l) => l.kind === 'task.transition' && l.data?.event === 'window-wait',
  );
  const ww = view?.windowWait ?? null;
  return {
    checks: [
      check(`журнал: оценка ждёт окна (window-wait ×${waits.length})`, waits.length >= 1),
      check(
        `вид задачи: ожидание окна (${ww?.verdict ?? 'нет'}, сброс ${ww?.resetAt ?? 'нет'})`,
        ww !== null && Boolean(ww.verdict) && ww.resetAt !== null && ww.resetAt !== undefined,
        JSON.stringify(ww),
      ),
      check(
        `карточка лимита на экране запуска (${launchCard?.count ?? 0})`,
        launchCard?.count === 1,
        launchCard?.text ?? '',
      ),
      check(
        `карточка лимита в окне задачи доски (${boardCard?.count ?? 0})`,
        boardCard?.count === 1,
        boardCard?.text ?? '',
      ),
    ],
  };
}

/**
 * Выбор элемента в окне сайта: модель получила блок элемента одним сообщением, правка легла в
 * `packages/web`, окно сайта показывает новый текст без перезагрузки драйвером.
 */
export function judgePick({ messages, diffFiles, frameText, target, chip }) {
  // Слова человека ядру (`humanTexts`): первое слово чата — файл просьбы, следующие — команды.
  const picked = messages.filter(
    (m) => m.text.includes('Элемент со страницы сайта') && m.text.includes(target),
  );
  return {
    checks: [
      check(`чип выбранного элемента в поле ввода (${chip ?? 'нет'})`, Boolean(chip)),
      check(
        `ядру ушло одно слово: просьба и блок элемента (${picked.length})`,
        picked.length === 1,
      ),
      check(
        `правка в packages/web (${diffFiles.join(', ') || 'нет'})`,
        diffFiles.length > 0 && diffFiles.every((f) => f.startsWith('packages/web/')),
      ),
      check(
        `окно сайта показывает «${target}» (${frameText ?? 'нет'})`,
        String(frameText ?? '').includes(target),
      ),
    ],
  };
}

/** Итог суда: все проверки истинны. */
export const passed = (...verdicts) => verdicts.every((v) => v.checks.every((c) => c.ok));
