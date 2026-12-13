import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type {
  ProjectTestFailedTest,
  ProjectTestGroup,
  ProjectTestImportResult,
  ProjectTestPointResult,
  ProjectTestRunRecord,
  ProjectTestRunTally,
  ProjectTestStatus,
} from '@agentdeck/contracts';
import { pointId, summarize, toStatus } from '@agentdeck/contracts/test-format';
import { ProjectFileError, resolveProjectPath } from '../../project-files/paths.ts';
import { ProjectTestsError } from '../files.ts';
import { stampsOf } from '../content-stamp/content-stamp.ts';
import { gitContext } from '../impact/impact.ts';
import { findElements, textContent } from '../import-xml/import-xml.ts';
import { writeRun } from '../runs-store/runs-store.ts';
import { applyResults, readGroups, type CaseResultPatch } from '../store/store.ts';
import { coded } from '../../../lib/server-text/server-text.ts';
import { suiteKeysOf } from '../suites/suites.ts';

/**
 * Результаты автотестов из CI — в статусы кейсов.
 *
 * Зачем это здесь. Кейс, который уже автоматизирован, никто не проходит руками,
 * и без импорта его статус в панели навсегда остаётся «не гоняли»: человек
 * смотрит на список, где половина строк серая, и не понимает, что именно эта
 * половина как раз и проверяется каждым пушем. Импорт закрывает разрыв — CI
 * прогнал, панель показала.
 *
 * Форматов три, и это не прихоть:
 *   - JUnit XML — общий знаменатель: его умеют Playwright, vitest, jest, pytest
 *     и сам JUnit, поэтому один разбор закрывает почти любой проект;
 *   - JSON-репортёр Playwright — там есть то, чего в JUnit нет: разбивка по
 *     файлам, повторы и признак нестабильного теста;
 *   - каталог результатов Allure (`*-result.json`) — по файлу на тест, так его
 *     кладут прогоны, ещё не собранные в отчёт.
 *
 * Сопоставление результата с кейсом идёт по правилам подряд, от точного к
 * догадке: `automation.externalId` (свойство junit, метка allure, аннотация
 * Playwright или маркер `@TC-14` в имени) → `automation.testName` совпал с именем
 * теста → маркер `[gui-001]` внутри имени → точное совпадение с названием кейса.
 * Не сошлось — имя уходит в `unmatched`, а НЕ в чей-нибудь чужой кейс: ложно
 * зелёный кейс хуже серого.
 *
 * Ключ идёт первым не из вкуса: имя теста меняется при первом рефакторинге, и
 * сопоставление по нему обрывает историю кейса молча, без единой ошибки.
 *
 * Импорт всегда оставляет след: запись прогона `runs/<id>.run.json` с
 * `mode:'import'` и `actor:'ci'`. Без неё в истории был бы разрыв — статусы
 * поменялись, а прогона, который их поменял, не существует.
 */

/** Один результат из чужого отчёта, приведённый к нашему виду. */
export interface ImportedTestResult {
  /** Имя теста, как его назвал прогон, — оно же уходит в `unmatched`. */
  name: string;
  /** Другие написания того же имени: с классом, с файлом, с сюитами. */
  aliases?: string[];
  /**
   * Голый classname — общий у всех тестов одного файла, поэтому слабее метки
   * `[id]` в имени и проверяется после неё (точные написания — до).
   */
  owner?: string;
  /**
   * Устойчивый ключ теста, если отчёт его принёс: свойство junit, метка allure,
   * аннотация Playwright. Сильнее любого имени и проверяется первым.
   */
  externalId?: string;
  status: ProjectTestStatus;
  durationMs?: number;
  /** Текст падения — он ложится в заметку кейса. */
  message?: string;
  /** Упавшие попытки перед зелёной (повторы раннера); только у `passed`. */
  flakyAttempts?: number;
}

/** Что и откуда импортировать. Либо содержимое, либо путь внутри проекта. */
export interface ImportResultsInput {
  format: 'junit' | 'playwright' | 'allure';
  content?: string;
  /** Путь от корня проекта: файл, а для Allure — каталог с `*-result.json`. */
  file?: string;
  environmentId?: string;
  /** Момент импорта; передаётся снаружи, чтобы тест был воспроизводим. */
  now?: string;
  /** Чей отчёт: `e2e` — прогон тестов папки (`tests-cli run`), иначе сборка. */
  origin?: ProjectTestRunRecord['origin'];
  /** Что именно запускали — строка истории; без неё «Импорт результатов». */
  scope?: string;
  /** Код выхода команды, чей это отчёт: красный набор и упавший раннер — не одно. */
  exitCode?: number;
  /**
   * Только кейсы этих групп. Ключ набора от корня пакета (`src/entities/models`)
   * в монорепозитории есть у двух пакетов и на весь проект двусмыслен — импорт
   * его пропускал, и группа переписывала classname отчёта своим скриптом
   * (19.10.2026). Внутри группы одного пакета тот же ключ однозначен.
   */
  groups?: string[];
  /**
   * Отпечатки содержимого кейсов, снятые на СТАРТЕ прогона (`content-stamp`):
   * в запись ложатся отпечатки кейсов с результатом. Снятые после прогона
   * закрыли бы правку, которой прогон не видел.
   */
  stamps?: ReadonlyMap<string, string>;
  /** Отпечаток дерева на старте прогона (`treeFingerprint`) — в запись как есть. */
  tree?: string;
}

/** Насколько результат «хуже»: при двух результатах на кейс побеждает худший. */
const SEVERITY: Record<string, number> = {
  unknown: 0,
  running: 1,
  passed: 2,
  skipped: 3,
  blocked: 4,
  failed: 5,
};

/**
 * Кейс-набор каталога: пропуск теста (`it.skip`, `t.Skip`) — решение автора, а
 * не итог каталога. Прошёл хоть один — набор прошёл; «пропущен» — только когда
 * пропущено всё (16.10: 8 зелёных наборов agentdeck стояли «пропущенными»).
 */
const SUITE_SEVERITY: Record<string, number> = { ...SEVERITY, skipped: 2, passed: 3 };

/** Хвост чужого текста падения: полный стек в заметке кейса не нужен. */
const MAX_MESSAGE = 400;
/** Провал — длиннее: в нём ожидание, полученное и место в коде. */
const MAX_FAILURE = 1200;
const FAILURE_LINES = 12;

/** Слова Playwright, которых нет в общем словаре статусов. */
const PLAYWRIGHT_WORDS: Record<string, string> = {
  expected: 'passed',
  unexpected: 'failed',
  // Нестабильный тест В ИТОГЕ зелёный: он упал и прошёл на повторе. Красить
  // такой кейс красным значит врать — но и молчать нельзя, поэтому причина
  // уезжает в заметку.
  flaky: 'passed',
  timedout: 'failed',
  interrupted: 'failed',
};

/** Исходы попытки Playwright, которые считаются упавшей попыткой. */
const RED_ATTEMPTS = new Set(['failed', 'timedout', 'interrupted']);

/** Ссылка на кейс: группа плюс идентификатор внутри неё. */
interface CaseRef {
  groupId: string;
  caseId: string;
  /** Кейс-набор каталога: на него ложатся все тесты каталога. */
  suite?: boolean;
}

export function parseJUnit(xml: string): ImportedTestResult[] {
  const results: ImportedTestResult[] = [];
  for (const suite of findElements(xml, 'testsuite')) {
    const suiteName = suite.attributes.name ?? '';
    for (const item of findElements(suite.body, 'testcase')) {
      results.push(junitCase(item.attributes, item.body, suiteName));
    }
  }
  // Отчёт без обёртки `<testsuite>` — редкость, но встречается у самодельных
  // репортёров; тогда берём случаи напрямую, иначе импорт молча пуст.
  if (results.length === 0) {
    for (const item of findElements(xml, 'testcase')) {
      results.push(junitCase(item.attributes, item.body, ''));
    }
  }
  return results;
}

function junitCase(
  attributes: Record<string, string>,
  body: string,
  suiteName: string,
): ImportedTestResult {
  const name = (attributes.name ?? '').trim();
  const className = (attributes.classname ?? attributes.class ?? '').trim();
  // `<error>` — провал, а не «заблокирован»: тест запустился и упал на
  // неожиданном исключении. «Заблокирован» значит «не удалось запустить», и
  // так его понимают инструменты JUnit; иначе падение прятало бы дефект.
  const failure = findElements(body, 'failure')[0] ?? findElements(body, 'error')[0];
  const externalId = junitProperty(body) ?? markerIn(name);
  const skipped = findElements(body, 'skipped')[0];

  let status: ProjectTestStatus = 'passed';
  if (failure) status = 'failed';
  // `status="blocked"` с `<skipped message>` (стенд не ответил, `tests-cli run --health`):
  // чужие инструменты JUnit видят пропуск, мы — «заблокирован» с причиной, не «пропущен».
  else if (skipped && toStatus(attributes.status) === 'blocked') status = 'blocked';
  else if (skipped) status = 'skipped';
  else if (attributes.status) status = toStatus(attributes.status) as ProjectTestStatus;

  const seconds = Number(attributes.time);
  const detail = failure ?? skipped;
  // Повторы Playwright (`includeRetries`): упавшие попытки зелёного теста лежат
  // `<flakyFailure>`/`<flakyError>` рядом с ним. Без их счёта кейс, спасённый
  // повтором, выглядел в истории честно зелёным, и карантин о нём не знал.
  const flakyAttempts =
    status === 'passed'
      ? findElements(body, 'flakyFailure').length + findElements(body, 'flakyError').length
      : 0;
  // Зелёный на повторе заметки не получает: признак — число `flakyAttempts`,
  // слова к нему каждая сторона берёт из своего словаря (F-355).
  let message: string | undefined;
  if (failure) message = failureText(failure);
  else if (detail) message = (detail.attributes.message ?? '').trim() || textContent(detail.body);

  return {
    name,
    aliases: nameAliases(name, className, suiteName),
    ...(className ? { owner: className } : {}),
    externalId,
    status,
    durationMs: Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : undefined,
    message: message ? message.slice(0, failure ? MAX_FAILURE : MAX_MESSAGE) : undefined,
    flakyAttempts: flakyAttempts > 0 ? flakyAttempts : undefined,
  };
}

/** Управляющие последовательности цвета терминала: в заметке они — мусор. */
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

/**
 * Текст провала: заголовок и первые строки тела. Одного заголовка мало —
 * Playwright кладёт в `message` «expect(locator).toHaveText(expected) failed», а
 * ожидание и полученное (`Expected:`/`Received:`) — в тело; без них заметка
 * кейса не говорит, ЧТО сломалось.
 */
function failureText(failure: { attributes: Record<string, string>; body: string }): string {
  const headline = (failure.attributes.message ?? '').replace(ANSI, '').trim();
  const lines = textContent(failure.body)
    .replace(ANSI, '')
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() && line.trim() !== headline)
    .slice(0, FAILURE_LINES);
  return [headline, ...lines].filter(Boolean).join('\n').trim();
}

/**
 * Имена свойств junit, которыми адаптеры TMS помечают тест. Их несколько,
 * потому что единого стандарта нет: pytest пишет `test_id`, JUnit 5 — `testId`,
 * адаптеры Zephyr и Xray — `tms` и `externalId`.
 */
const ID_PROPERTIES = new Set([
  'externalid',
  'testid',
  'test_id',
  'tms',
  'tms_id',
  'case_id',
  'id',
  'allure_id',
]);

/** Ключ теста из `<properties>` случая junit. */
function junitProperty(body: string): string | undefined {
  for (const element of findElements(body, 'property')) {
    const name = (element.attributes.name ?? '').trim().toLowerCase();
    const value = (element.attributes.value ?? '').trim();
    if (value && ID_PROPERTIES.has(name)) return value;
  }
  return undefined;
}

/**
 * Ключ из имени теста: `@TC-14` или `[TC-14]`.
 *
 * Так помечают тест там, где репортёр своих полей не даёт, — а это самый частый
 * случай: приписать `@QA-42` к названию может кто угодно и в любом фреймворке.
 */
function markerIn(name: string): string | undefined {
  const at = name.match(/@([A-Za-z][\w-]{1,40})/);
  if (at?.[1]) return at[1];
  const bracket = name.match(/\[([^\]]{1,60})]/);
  return bracket?.[1]?.trim() || undefined;
}

/** Форма отчёта Playwright ровно в тех полях, которые нам нужны. */
interface PlaywrightResult {
  status?: string;
  duration?: number;
  error?: { message?: string };
  errors?: { message?: string }[];
}
interface PlaywrightAnnotation {
  type?: string;
  description?: string;
}
interface PlaywrightTest {
  status?: string;
  results?: PlaywrightResult[];
  annotations?: PlaywrightAnnotation[];
}
interface PlaywrightSpec {
  title?: string;
  file?: string;
  ok?: boolean;
  tests?: PlaywrightTest[];
  annotations?: PlaywrightAnnotation[];
}
interface PlaywrightSuite {
  title?: string;
  file?: string;
  specs?: PlaywrightSpec[];
  suites?: PlaywrightSuite[];
}

export function parsePlaywrightJson(content: string): ImportedTestResult[] {
  const report = safeJson(content) as { suites?: PlaywrightSuite[] } | undefined;
  if (!report || !Array.isArray(report.suites)) return [];
  const results: ImportedTestResult[] = [];
  for (const suite of report.suites) walkPlaywrightSuite(suite, [], '', results);
  return results;
}

function walkPlaywrightSuite(
  suite: PlaywrightSuite,
  titles: string[],
  file: string,
  out: ImportedTestResult[],
): void {
  const nextFile = suite.file ?? file;
  // Заголовок корневой сюиты — это имя файла; в путь названий он не идёт,
  // иначе алиас получался бы вида `chat.spec.ts > chat.spec.ts > тест`.
  const nextTitles =
    suite.title && suite.title !== nextFile ? [...titles, suite.title] : [...titles];

  for (const spec of suite.specs ?? []) out.push(playwrightSpec(spec, nextTitles, nextFile));
  for (const nested of suite.suites ?? []) walkPlaywrightSuite(nested, nextTitles, nextFile, out);
}

function playwrightSpec(spec: PlaywrightSpec, titles: string[], file: string): ImportedTestResult {
  const name = (spec.title ?? '').trim();
  const attempts = spec.tests ?? [];
  const last = attempts[attempts.length - 1];
  const word = last?.status ?? last?.results?.[last.results.length - 1]?.status;
  const status = toStatus(
    PLAYWRIGHT_WORDS[String(word).toLowerCase()] ?? word,
  ) as ProjectTestStatus;

  const duration = attempts
    .flatMap((attempt) => attempt.results ?? [])
    .reduce((sum, item) => sum + (Number(item.duration) || 0), 0);
  const failed = attempts
    .flatMap((attempt) => attempt.results ?? [])
    .find((item) => item.error?.message ?? item.errors?.[0]?.message);
  // Повторы одного теста — `results` его попытки; упавшие до зелёной и есть
  // признак нестабильности, который статус «flaky» → passed иначе стирает.
  const redAttempts =
    status === 'passed'
      ? attempts
          .flatMap((attempt) => attempt.results ?? [])
          .filter((item) => RED_ATTEMPTS.has(String(item.status).toLowerCase())).length
      : 0;
  // Слово «flaky» без приложенных попыток — хотя бы одна упавшая была: иначе
  // раннер не назвал бы тест так. Текст ошибки упавшей попытки зелёному кейсу в
  // заметку не идёт — признак несёт число, слова даёт словарь стороны (F-355).
  const namedFlaky = String(word).toLowerCase() === 'flaky' ? 1 : 0;
  const flakyAttempts = redAttempts > 0 ? redAttempts : namedFlaky;
  const note =
    flakyAttempts > 0 ? undefined : (failed?.error?.message ?? failed?.errors?.[0]?.message);

  const path = [...titles, name].filter(Boolean).join(' › ');
  return {
    name,
    aliases: [path, file ? `${file} › ${path}` : '', spec.file ? `${spec.file} › ${name}` : ''],
    // Аннотация спека и аннотация прогона — одно и то же поле в разных версиях
    // репортёра; берём ту, что есть, иначе метку из имени.
    externalId:
      annotationId(spec.annotations) ??
      attempts.map((attempt) => annotationId(attempt.annotations)).find(Boolean) ??
      markerIn(name),
    status,
    durationMs: duration > 0 ? Math.round(duration) : undefined,
    message: note ? note.slice(0, MAX_MESSAGE) : undefined,
    flakyAttempts: flakyAttempts > 0 ? flakyAttempts : undefined,
  };
}

/** Ключ теста из аннотаций Playwright. */
function annotationId(annotations?: PlaywrightAnnotation[]): string | undefined {
  for (const annotation of annotations ?? []) {
    const type = (annotation.type ?? '').trim().toLowerCase();
    const value = (annotation.description ?? '').trim();
    if (value && ID_PROPERTIES.has(type)) return value;
  }
  return undefined;
}

/** Одна запись Allure (`*-result.json`) — тоже только нужные поля. */
interface AllureResult {
  name?: string;
  fullName?: string;
  status?: string;
  statusDetails?: { message?: string };
  start?: number;
  stop?: number;
  labels?: { name?: string; value?: string }[];
  links?: { type?: string; name?: string; url?: string }[];
}

/**
 * Ключ теста из Allure: метка (`as_id`, `tms`, `testId`) или ссылка типа `tms`.
 * У ссылки берётся имя, а не адрес: адрес ведёт в сам TMS, а сопоставляемся мы
 * с ключом, который в этом имени и записан.
 */
function allureId(record: AllureResult): string | undefined {
  for (const label of record.labels ?? []) {
    const name = (label.name ?? '').trim().toLowerCase();
    const value = (label.value ?? '').trim();
    if (value && (ID_PROPERTIES.has(name) || name === 'as_id')) return value;
  }
  const link = (record.links ?? []).find((item) => (item.type ?? '').toLowerCase() === 'tms');
  return link?.name?.trim() || undefined;
}

export function parseAllure(contents: string[]): ImportedTestResult[] {
  const results: ImportedTestResult[] = [];
  for (const content of contents) {
    const data = safeJson(content);
    const items: unknown[] = Array.isArray(data) ? data : [data];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const record = item as AllureResult;
      const name = (record.name ?? '').trim();
      if (!name) continue;
      const suite = record.labels?.find((label) => label.name === 'suite')?.value ?? '';
      const started = Number(record.start);
      const stopped = Number(record.stop);
      const durationMs =
        Number.isFinite(started) && Number.isFinite(stopped) && stopped >= started
          ? stopped - started
          : undefined;
      results.push({
        name,
        aliases: nameAliases(name, record.fullName ?? '', suite),
        ...(record.fullName ? { owner: record.fullName } : {}),
        externalId: allureId(record) ?? markerIn(name),
        status: toStatus(record.status) as ProjectTestStatus,
        durationMs,
        message: record.statusDetails?.message?.slice(0, MAX_MESSAGE),
      });
    }
  }
  return results;
}

/**
 * Импорт результатов: разобрать, разложить по кейсам, записать прогон.
 *
 * Порядок важен: статусы кладутся ПОСЛЕ записи прогона, чтобы `lastRunId` в
 * кейсе всегда указывал на существующий файл истории.
 */
export function importResults(root: string, input: ImportResultsInput): ProjectTestImportResult {
  const runId = randomUUID();
  const { result, points, now, apply, tests } = prepareResultsForRun(root, input, runId);
  const record: ProjectTestRunRecord = {
    id: runId,
    mode: 'import',
    actor: 'ci',
    origin: input.origin ?? 'ci',
    environmentId: input.environmentId,
    ...gitContext(root),
    scope: input.scope ?? `Импорт результатов (${input.format})`,
    ...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}),
    status: 'done',
    startedAt: now,
    finishedAt: now,
    ...stampsOf(input.stamps, points),
    ...(input.tree ? { tree: input.tree } : {}),
    results: points,
    summary: summarize(points),
    tests,
  };
  writeRun(root, record);
  return { ...result, matched: apply() };
}

/** Разобранный отчёт, ещё не записанный в кейсы. */
export interface PreparedRunResults {
  result: ProjectTestImportResult;
  points: ProjectTestPointResult[];
  now: string;
  /** Проставить статусы в кейсы — ТОЛЬКО после записи прогона `runId`. Возвращает, сколько легло. */
  apply: () => number;
  /** Результаты без кейса целиком (по одному на имя) — из них заводятся кейсы. */
  unmatchedResults: ImportedTestResult[];
  /** Счёт тестов отчёта для записи прогона (`ProjectTestRunRecord.tests`). */
  tests: ProjectTestRunTally;
}

/**
 * Результаты отчёта — на кейсы, под чужим `runId` и БЕЗ своей записи в истории:
 * её пишет тот, кому результаты принадлежат (генерация с кодом тестов, прогон
 * автотестов панелью). Так один запуск — одна строка истории, а не две.
 *
 * Статусы кладутся сразу — годится, только когда запись прогона `runId` уже
 * лежит на диске (прогон агента пишет её на старте). Кто пишет запись сам и
 * позже — берёт `prepareResultsForRun` и зовёт `apply` после `writeRun`.
 */
export function importResultsIntoRun(
  root: string,
  input: ImportResultsInput,
  runId: string,
): { result: ProjectTestImportResult; points: ProjectTestPointResult[]; now: string } {
  const { result, points, now, apply } = prepareResultsForRun(root, input, runId);
  return { result: { ...result, matched: apply() }, points, now };
}

/**
 * Разобрать отчёт и сопоставить с кейсами, ничего не записывая: сбой записи
 * прогона после `applyResults` оставлял кейсы с `lastRunId` на прогон, которого
 * нет в истории.
 */
export function prepareResultsForRun(
  root: string,
  input: ImportResultsInput,
  runId: string,
): PreparedRunResults {
  const now = input.now ?? new Date().toISOString();
  const sources = readSources(root, input);
  const parsed = parseByFormat(input.format, sources);

  const scope = input.groups?.length ? new Set(input.groups) : undefined;
  const library = readGroups(root);
  const seen = new Map<string, boolean>();
  const exists = (path: string): boolean => {
    let known = seen.get(path);
    if (known === undefined) {
      known = existsSync(join(root, path));
      seen.set(path, known);
    }
    return known;
  };
  const index = buildIndex(
    library.filter((group) => !scope || scope.has(group.id)),
    exists,
  );
  // Один файл тестов несёт кейсы нескольких групп, а прогон берёт только просимые: тест кейса
  // чужой группы — не «без кейса» и не повод завести дубликат (25.10: «без кейса 2» в зелёном прогоне).
  const elsewhere = scope ? buildIndex(library, exists) : undefined;
  const matched = new Map<string, { ref: CaseRef; result: ImportedTestResult }>();
  // Счёт тестов кейса-набора: «упало 3 из 40» — первое, что спрашивают о каталоге.
  const tally = new Map<string, SuiteTally>();
  // Упавшие тесты кейса — для `run --base`, что гоняет на развилке только их.
  const reds = new Map<string, ProjectTestFailedTest[]>();
  const unmatched: string[] = [];
  const unmatchedResults: ImportedTestResult[] = [];
  // Счёт тестов, а не кейсов (F-12): «2117 passed» строки сита сверяют с ним.
  const tests: ProjectTestRunTally = { passed: 0, failed: 0, skipped: 0 };

  for (const result of parsed) {
    // Весь отчёт, как его итог печатает `tests-cli run` («упало 0 / прошло 21»): группа
    // переписывает в строку сита именно эти числа, и тест чужой группы в них тоже есть.
    if (result.status === 'passed') tests.passed += 1;
    else if (result.status === 'skipped') tests.skipped += 1;
    else if (result.status === 'failed' || result.status === 'blocked') tests.failed += 1;
    const ref = matchCase(result, index);
    if (!ref && elsewhere && matchCase(result, elsewhere)) continue;
    if (!ref) {
      if (result.name && !unmatched.includes(result.name)) {
        unmatched.push(result.name);
        unmatchedResults.push(result);
      }
      continue;
    }
    const key = `${ref.groupId}/${ref.caseId}`;
    if (result.status === 'failed') {
      const list = reds.get(key) ?? [];
      list.push({ name: result.name, ...(result.owner ? { owner: result.owner } : {}) });
      reds.set(key, list);
    }
    if (ref.suite) {
      const count = tally.get(key) ?? { total: 0, failed: 0, skipped: 0 };
      count.total += 1;
      if (result.status === 'failed') count.failed += 1;
      if (result.status === 'skipped') count.skipped += 1;
      tally.set(key, count);
    }
    const previous = matched.get(key);
    // Один кейс мог получить несколько результатов (параметризованный тест,
    // прогон на нескольких браузерах). Побеждает худший: «где-то упало» — это
    // падение, а не «в одном месте прошло».
    // При равной тяжести сохраняется тот, что прошёл на повторе: «где-то
    // спасал только повтор» — сведение о нестабильности, терять его нельзя.
    const rank = ref.suite ? suiteSeverity : severity;
    const heavier = !previous || rank(result.status) > rank(previous.result.status);
    const sameButFlakier =
      previous &&
      rank(result.status) === rank(previous.result.status) &&
      (result.flakyAttempts ?? 0) > (previous.result.flakyAttempts ?? 0);
    if (heavier || sameButFlakier) matched.set(key, { ref, result });
  }

  const points: ProjectTestPointResult[] = [...matched].map(([key, { ref, result }]) => ({
    pointId: pointId(ref.groupId, ref.caseId, input.environmentId),
    groupId: ref.groupId,
    caseId: ref.caseId,
    environmentId: input.environmentId,
    status: result.status,
    note: ref.suite ? suiteNote(tally.get(key), result) : result.message,
    startedAt: now,
    finishedAt: now,
    durationMs: result.durationMs,
    flakyAttempts: result.flakyAttempts,
    ...failedTestsOf(result.status, reds.get(key)),
  }));

  const patches: CaseResultPatch[] = points.map((point) => ({
    groupId: point.groupId,
    caseId: point.caseId,
    status: point.status,
    note: point.note,
    runId,
    at: now,
    flakyAttempts: point.flakyAttempts,
  }));

  return {
    result: {
      format: input.format,
      read: parsed.length,
      matched: patches.length,
      created: 0,
      unmatched,
      runId,
    },
    points,
    now,
    apply: () => applyResults(root, patches, now),
    unmatchedResults,
    tests,
  };
}

/**
 * Больше упавших тестов на кейс — `failedTests` не пишется, и прогон развилки
 * (`run --base`) идёт кейсом целиком: длинный список — уже не «пара красных», а
 * строка команды из сотни node id длиннее, чем терпит cmd.
 */
export const RED_TESTS_LIMIT = 40;

function failedTestsOf(
  status: ProjectTestStatus,
  reds: readonly ProjectTestFailedTest[] | undefined,
): { failedTests?: ProjectTestFailedTest[] } {
  if (status !== 'failed' || !reds?.length || reds.length > RED_TESTS_LIMIT) return {};
  return { failedTests: [...reds] };
}

/**
 * Заметка кейса-набора: счёт и худший тест. Знаки, а не слова: заметка уходит
 * в файл кейса как есть, а словарь у каждой стороны свой.
 */
function suiteNote(count: SuiteTally | undefined, worst: ImportedTestResult): string {
  const total = count?.total ?? 1;
  // «✓ N» — сколько прошло на деле: пропущенный автором тест не засчитан.
  if (worst.status === 'passed') return `✓ ${total - (count?.skipped ?? 0)}`;
  if (worst.status !== 'failed') return worst.message ?? '';
  const head = `✗ ${count?.failed ?? 1}/${total} · ${worst.name}`;
  return worst.message ? `${head}: ${worst.message}` : head;
}

function parseByFormat(
  format: ImportResultsInput['format'],
  sources: string[],
): ImportedTestResult[] {
  if (format === 'junit') return sources.flatMap((source) => parseJUnit(source));
  if (format === 'playwright') return sources.flatMap((source) => parsePlaywrightJson(source));
  if (format === 'allure') return parseAllure(sources);
  throw coded(
    new ProjectTestsError(`Неизвестный формат результатов: ${String(format)}.`),
    'import-results-format-unknown',
    { format: String(format) },
  );
}

/** Содержимое отчёта: из тела запроса или из файла (каталога) внутри проекта. */
function readSources(root: string, input: ImportResultsInput): string[] {
  if (typeof input.content === 'string' && input.content.trim()) return [input.content];
  const file = input.file?.trim();
  if (!file) {
    throw coded(
      new ProjectTestsError('Нечего импортировать: нет ни содержимого, ни пути к файлу.'),
      'import-results-nothing',
    );
  }

  let path: string;
  try {
    path = resolveProjectPath(root, file);
  } catch (error) {
    if (error instanceof ProjectFileError) throw new ProjectTestsError(error.message);
    throw error;
  }
  if (!existsSync(path))
    throw coded(
      new ProjectTestsError(`Файл результатов не найден: ${file}`),
      'import-results-file-missing',
      { file },
    );

  if (statSync(path).isDirectory()) {
    const names = readdirSync(path).filter((name) => name.endsWith('-result.json'));
    if (names.length === 0) {
      throw coded(
        new ProjectTestsError(`В каталоге «${file}» нет файлов *-result.json.`),
        'import-results-dir-empty',
        { file },
      );
    }
    return names.map((name) => readFileSync(join(path, name), 'utf8'));
  }
  return [readFileSync(path, 'utf8')];
}

/** Указатели на кейсы — по одному на каждое правило сопоставления. */
interface CaseIndex {
  byExternalId: Map<string, CaseRef>;
  byTestName: Map<string, CaseRef>;
  byId: Map<string, CaseRef>;
  byTitle: Map<string, CaseRef>;
  /** Ключ набора → кейс; `null` — ключ у двух кейсов, и гадать между ними нельзя. */
  bySuite: Map<string, CaseRef | null>;
  /** Каталоги кейсов-наборов (от корня проекта) — для `suiteByFile`. */
  suiteDirs: { ref: CaseRef; dir: string }[];
  /** testName кейсов как пути describe — для `describeMatch`; `file` — файл кейса. */
  describes: { key: string; ref: CaseRef; file?: string }[];
  /** Есть ли файл (путь от корня проекта); нет — сверки по файлу не будет. */
  exists?: (path: string) => boolean;
}

function buildIndex(groups: ProjectTestGroup[], exists?: (path: string) => boolean): CaseIndex {
  const index: CaseIndex = {
    byExternalId: new Map(),
    byTestName: new Map(),
    byId: new Map(),
    byTitle: new Map(),
    bySuite: new Map(),
    suiteDirs: [],
    describes: [],
    ...(exists ? { exists } : {}),
  };
  for (const group of groups) {
    if (group.error) continue;
    for (const item of group.cases) {
      const ref: CaseRef = { groupId: group.id, caseId: item.id };
      // Первый победил: одинаковые названия в разных группах — не повод
      // переписывать уже найденный кейс более поздним.
      remember(index.byId, item.id, ref);
      remember(index.byTitle, item.title, ref);
      if (item.automation?.externalId) {
        remember(index.byExternalId, item.automation.externalId, ref);
      }
      const testName = item.automation?.testName;
      if (testName) {
        remember(index.byTestName, testName, ref);
        const file = item.automation?.file?.trim();
        index.describes.push({
          key: normalize(testName),
          ref: { ...ref, suite: true },
          ...(file ? { file: filePath(file) } : {}),
        });
      }
      const suite = item.automation?.suite?.trim();
      if (suite) {
        // Набор JS (ключ — путь от корня пакета, без точек) узнаётся и по каталогу
        // от корня проекта: прогон из корня (workspace vitest) пишет classname так,
        // и одинаковые `src/app` пяти пакетов там уже не двусмысленны.
        const dir = item.automation?.file?.replace(/\/$/, '');
        const keys = new Set([suite]);
        if (dir && dir !== '.' && (suite === '.' || !suite.includes('.'))) keys.add(dir);
        for (const key of keys) {
          const known = index.bySuite.get(key);
          index.bySuite.set(key, known === undefined ? { ...ref, suite: true } : null);
        }
        // Путь кейса пишет и агент: каталог вне проекта файлом не сверяется.
        if (dir && dir !== '.' && !dir.split('/').includes('..') && !/^([a-z]:|\/)/i.test(dir)) {
          index.suiteDirs.push({ ref: { ...ref, suite: true }, dir });
        }
      }
    }
  }
  return index;
}

function remember(map: Map<string, CaseRef>, key: string, ref: CaseRef): void {
  const normalized = normalize(key);
  if (normalized && !map.has(normalized)) map.set(normalized, ref);
}

function matchCase(result: ImportedTestResult, index: CaseIndex): CaseRef | undefined {
  const names = [result.name, ...(result.aliases ?? [])].filter(Boolean);

  // Ключ первым: он и заведён ради того, чтобы пережить переименование теста.
  if (result.externalId) {
    const hit = index.byExternalId.get(normalize(result.externalId));
    if (hit) return hit;
  }
  // Точное имя теста — раньше метки: pytest пишет набор данных как `test_x[1]`,
  // а id из CSV бывают числами — хвост параметров не должен уводить провал на
  // ручной кейс «1», когда у автотеста testName совпал целиком.
  for (const name of names) {
    const hit = index.byTestName.get(normalize(name));
    if (hit) return hit;
  }
  const dotted = dottedSuffixMatch(result, index);
  if (dotted) return dotted;
  // Явная метка `[id]` — раньше голого classname: он у двух кейсов одного файла
  // общий. Когда testName кейса g-001 равнялся файлу, провал `[g-002] …` из того
  // же файла ложился на g-001 — метка, поставленная ради точности, проигрывала догадке.
  for (const name of names) {
    for (const marker of name.matchAll(/\[([^\]]{1,60})]/g)) {
      const hit = index.byId.get(normalize(marker[1] ?? ''));
      if (hit) return hit;
    }
  }
  const nested = describeMatch(result, names, index);
  if (nested) return nested;
  const loose = result.owner ? [...names, result.owner] : names;
  if (result.owner) {
    const hit = index.byTestName.get(normalize(result.owner));
    if (hit) return hit;
  }
  // Набор каталога — после всех точных правил: кейс на сам тест сильнее
  // кейса на каталог. От точного ключа к общему; двусмысленный ключ обрывает
  // поиск — уйти к предку значило бы отдать результат чужому набору.
  for (const key of suiteKeysOf(result.owner ?? '')) {
    const hit = index.bySuite.get(key);
    if (hit === null) break;
    if (hit) return hit;
  }
  // Ошибка сбора pytest пишет модуль в имя при пустом classname: файл каталога не
  // собрался — набор красный, а не «прошло 1953» без этого файла.
  const byFile = suiteByFile(result.owner || result.name, index);
  if (byFile) return byFile;
  for (const name of loose) {
    const hit = index.byTitle.get(normalize(name));
    if (hit) return hit;
  }
  return undefined;
}

/**
 * Набор pytest по файлу теста (#g0:105, 25.10). pytest ≥ 8.1 считает classname от
 * ближайшего pyproject.toml даже без раздела pytest, а ключ набора — от корня проекта
 * или от папки с разделом pytest: `tests.test_x` модуля gateway-module не равен ключу
 * `gateway-module.tests`, а `tests` у пяти модулей общий. Хвост каталога набора —
 * начало classname, следующая часть — файл теста прямо в этом каталоге
 * (`gateway-module/tests/test_x.py`); набор владеет только своими файлами, как и по ключу.
 * Подходят два набора — догадка, её не делаем.
 */
function suiteByFile(owner: string, index: CaseIndex): CaseRef | undefined {
  const { exists } = index;
  if (!exists || !owner || owner.includes('/')) return undefined;
  const parts = owner.split('.').filter(Boolean);
  const hits = new Set<CaseRef>();
  for (const { ref, dir } of index.suiteDirs) {
    const segments = dir.split('/').filter(Boolean);
    for (let size = Math.min(segments.length, parts.length - 1); size >= 1; size -= 1) {
      if (segments.slice(-size).join('.') !== parts.slice(0, size).join('.')) continue;
      if (exists(`${dir}/${parts[size]}.py`)) {
        hits.add(ref);
        break;
      }
    }
  }
  return hits.size === 1 ? [...hits][0] : undefined;
}

/**
 * `classname.name` против testName с точностью до префикса модуля. pytest пишет
 * classname от своей корневой папки — ближайшего pytest.ini/pyproject.toml, — а
 * testName кейса считан от корня проекта: ini внутри e2e даёт classname короче
 * (`test_checkout`), ini над проектом — длиннее (`shop.tests.e2e.test_checkout`).
 * Совпадение — только по границе точки и только единственное: два кандидата —
 * догадка, её не делаем.
 */
function dottedSuffixMatch(result: ImportedTestResult, index: CaseIndex): CaseRef | undefined {
  if (!result.owner) return undefined;
  const bare = result.name.replace(/\[[^\]]*\]$/, '');
  const wanted = [...new Set([`${result.owner}.${result.name}`, `${result.owner}.${bare}`])].map(
    normalize,
  );
  const hits = new Set<CaseRef>();
  for (const [key, ref] of index.byTestName) {
    if (wanted.some((name) => key.endsWith(`.${name}`) || name.endsWith(`.${key}`))) hits.add(ref);
  }
  return hits.size === 1 ? [...hits][0] : undefined;
}

/**
 * testName кейса — путь describe: он покрывает каждый тест под собой (`a > b` →
 * `a > b > it`), как обещают подсказки группе и `junit-run.mjs`; худший из них —
 * результат кейса, счёт — как у набора. Только тесты файла кейса; из вложенных путей
 * побеждает длинный, два кейса на один путь — догадка, её не делаем (g9 27.10:
 * кейс `getLockReason` остался «без результата», хотя оба его теста прошли).
 */
function describeMatch(
  result: ImportedTestResult,
  names: readonly string[],
  index: CaseIndex,
): CaseRef | undefined {
  const keys = names.map(normalize);
  const owner = result.owner ? filePath(result.owner) : '';
  let best: CaseRef[] = [];
  let size = 0;
  for (const entry of index.describes) {
    if (entry.key.length < size) continue;
    if (entry.file && !(owner && sameFile(entry.file, owner))) continue;
    if (!keys.some((name) => name.startsWith(`${entry.key} > `))) continue;
    if (entry.key.length > size) {
      size = entry.key.length;
      best = [];
    }
    if (!best.some((ref) => ref.groupId === entry.ref.groupId && ref.caseId === entry.ref.caseId)) {
      best.push(entry.ref);
    }
  }
  return best.length === 1 ? best[0] : undefined;
}

/** Путь файла для сравнения: прямые слеши, без `./` и регистра. */
function filePath(value: string): string {
  return value.trim().replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
}

/** Один файл: пути от разных корней (пакет и проект) сходятся хвостом по границе папки. */
function sameFile(a: string, b: string): boolean {
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

/** Написания одного имени, по которым стоит попробовать сопоставление. */
function nameAliases(name: string, owner: string, suite: string): string[] {
  // pytest пишет параметризованный тест как `test_add[1-2]`: у кейса одно имя
  // на все наборы данных, и сравнивается оно без хвоста параметров.
  const bare = name.replace(/\[[^\]]*\]$/, '');
  return [
    owner && name ? `${owner}.${name}` : '',
    owner && bare && bare !== name ? `${owner}.${bare}` : '',
    owner && name ? `${owner} › ${name}` : '',
    suite && name ? `${suite} › ${name}` : '',
  ].filter(Boolean);
}

/** Ключ сравнения: регистр, пробелы и разные тире именами теста не считаются. */
function normalize(value: string): string {
  return value.trim().toLowerCase().replace(/[›»>]/g, '>').replace(/\s+/g, ' ');
}

function severity(status: string): number {
  return SEVERITY[status] ?? 0;
}

function suiteSeverity(status: string): number {
  return SUITE_SEVERITY[status] ?? 0;
}

interface SuiteTally {
  total: number;
  failed: number;
  skipped: number;
}

function safeJson(content: string): unknown {
  try {
    return JSON.parse(content) as unknown;
  } catch (error) {
    throw coded(
      new ProjectTestsError(`Файл результатов не разобрался: ${(error as Error).message}`),
      'import-results-unparsed',
      { reason: (error as Error).message },
    );
  }
}
