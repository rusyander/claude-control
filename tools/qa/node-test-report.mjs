/**
 * Репортёр `node --test` для `junit-run.mjs`: по строке JSON на каждый тест и описание —
 * `{ name, nesting, status, message, seconds }`. Раннер отдаёт результаты ребёнка раньше родителя,
 * `nesting` — глубина; по ним запускатель собирает полный путь «описание > тест» (`parseNodeTestReport`).
 * Свой репортёр, а не `junit`: тот теряет перевод строки в имени и дважды экранирует кавычки, а имя
 * теста — ключ, по которому кейс находит свой тест.
 *
 *   node --test --test-reporter=<этот файл> --test-reporter-destination=<отчёт> <тест>
 */
export default async function* report(source) {
  for await (const event of source) {
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue;
    const { name, nesting, skip, todo, details } = event.data;
    const fell = event.type === 'test:fail';
    // `todo`-тест раннер не считает провалом: файл остаётся зелёным, значит и кейс не красный.
    const failed = fell && !todo;
    const error = details?.error;
    // Провал теста обёрнут в ERR_TEST_FAILURE: настоящее сообщение (ассерт) лежит в `cause`.
    const reason = String(error?.cause?.message ?? error?.message ?? 'провал').slice(0, 2000);
    yield `${JSON.stringify({
      name,
      nesting,
      status: failed ? 'failed' : skip || todo ? 'skipped' : 'passed',
      message: failed ? reason : fell ? `todo: ${reason}` : undefined,
      // Ребёнка отменил упавший родитель (хук `before`): причина — у родителя.
      cancelled: failed && error?.failureType === 'cancelledByParent' ? true : undefined,
      seconds: typeof details?.duration_ms === 'number' ? details.duration_ms / 1000 : undefined,
    })}\n`;
  }
}
