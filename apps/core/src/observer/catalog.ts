import type { SignalId } from '@agentdeck/contracts/core/signal-view';
import type {
  HintFact,
  SignalDef,
  SignalLevel,
  SignalSelftest,
  SignalSeverity,
} from './observer.types.ts';

/**
 * Каталог сигналов ядра (этап 8, F12, P33): у каждого id, который ядро пишет в строку `signal`,
 * — серьёзность, действие для дирижёра, владелец, точка человека, порог ложных и самопроверка.
 * Сигналы, которые пишут их владельцы по своему правилу (`emitted`), занесены с той серьёзностью,
 * с какой их пишут сегодня; предикаты наблюдателя (`predicate`) — по 06 §Observer. Строка без
 * каталога — неизвестный сигнал: наблюдатель его не судит. Полноту держит `catalog.test.ts`:
 * поиск по коду находит каждую запись сигнала и каждый вердикт, и id без строки здесь краснеет.
 * Точка человека — `null` у всех на этапе 8 (P96: сигнал сам человека не зовёт); порог ложных 0
 * (F13: ложное срабатывание на библиотеке заглушек — дефект, а не статистика).
 */

const SHOW: SignalLevel['action'] = 'show';

/**
 * Сигнал, который пишет его владелец. Действие — то, что сегодня выводится из серьёзности
 * строки без поля `action`: `stop` снимает шаг, прочее только показано.
 */
const SEVERITY_ORDER: readonly SignalSeverity[] = ['stop', 'warn', 'info'];

/** Тест, где сигнал выходит: путь от `apps/core/src` и полный путь vitest «describe > it». */
function test(file: string, fires: string, silent: string | null = null): SignalSelftest {
  return { file, fires, silent };
}

function emitted(
  id: SignalId,
  owner: string,
  severities: readonly SignalSeverity[],
  selftest: SignalSelftest | null,
): SignalDef {
  // Старшая из написанных: по ней судит `judgeSignal`, если сигнал когда-то пойдёт через него.
  const severity = SEVERITY_ORDER.find((s) => severities.includes(s)) ?? 'info';
  return {
    id,
    kind: 'emitted',
    owner,
    severities,
    severity,
    action: severity === 'stop' ? 'stop-step' : SHOW,
    humanPoint: null,
    fpThreshold: 0,
    selftest,
  };
}

interface PredicateRow {
  id: SignalId;
  owner: string;
  first: SignalLevel;
  escalated?: SignalLevel;
  hint?: (fact: HintFact) => string;
  /** Пара предиката обязана иметь и почти-двойника (`silent`); `null` — зона ещё не сдала. */
  selftest: SignalSelftest | null;
}

function predicate(row: PredicateRow): SignalDef {
  const severities = [row.first.severity, ...(row.escalated ? [row.escalated.severity] : [])];
  return {
    id: row.id,
    kind: 'predicate',
    owner: row.owner,
    severities: [...new Set(severities)],
    ...row.first,
    ...(row.escalated ? { escalated: row.escalated } : {}),
    humanPoint: null,
    fpThreshold: 0,
    selftest: row.selftest,
    ...(row.hint ? { hint: row.hint } : {}),
  };
}

const HINT: SignalLevel = { severity: 'warn', action: 'hint' };
const STOP: SignalLevel = { severity: 'stop', action: 'stop-step' };

const ESTIMATE_ROUTE = test(
  'api/estimate.integration.test.ts',
  'estimate route > G5 P101 authority first, then repos, then preflight: 202 estimating with unit 0, replay 200 same task',
);
const HOOK_TAP = 'bootstrap/user-layer-wiring/tap.test.ts';
const STEP_DONE = test(
  'conductor/model-tools/step-done.test.ts',
  'step_done evidence binding > G3 a claim citing an id the core never issued is a field error; P72 call errors are listed once, then counted; P08 an evidence refusal is never counted',
);
const BG_WIRING_TEST = 'bootstrap/agents-wiring/background.integration.test.ts';
const BG_WIRING = 'stage 11 background watch on real processes (P148)';
const LEAD_TEST = 'bootstrap/conductor-wiring/lead.integration.test.ts';
const LEAD = 'lead: intake, recon map and class from the estimate route';
const SERVED = test(
  'bootstrap/economy-wiring/served.test.ts',
  'stage 8 journalServed goes through the observer judge > another model than asked → model-served, then decision{observer, key} and route-mismatch with cause',
);

/**
 * Сигналы, которые пишут их владельцы, — владелец и серьёзность как в коде. Самопроверка `null` —
 * ни один тест ядра этот id сегодня не проверяет (назван в отчёте зоны I, `catalog.test`
 * держит их список: новый тест обязан попасть сюда, а не остаться незамеченным).
 */
const EMITTED: SignalDef[] = [
  emitted('preflight', 'conductor/estimate/preflight-run', ['info', 'stop'], ESTIMATE_ROUTE),
  emitted(
    'ask-reminder',
    'conductor/human/upkeep',
    ['info', 'warn'],
    test(
      'conductor/human/upkeep.test.ts',
      'ask upkeep > reminds a blocking ask at 15 min, 1 h and 4 h, then never again; the ask never expires',
    ),
  ),
  emitted(
    'message-undelivered',
    'conductor/human/deliver',
    ['warn'],
    test(
      'conductor/human/answer.test.ts',
      'answer, late answer, message, grant > a message accepted while the step was live, whose step ended before a turn boundary, leaves one named warn signal; a delivered one leaves none',
    ),
  ),
  emitted(
    'ask-refused',
    'conductor/ask/ask',
    ['warn'],
    test(
      'api/ask.api.test.ts',
      'POST /v1/ask: proof of a human, refusals journaled (stage 10 F2, P41/P97) > an adapter outside the allowed set is a 422: the task fails at once and its bridge token is dropped',
    ),
  ),
  emitted(
    'mcp-human',
    'bootstrap/session-road/road',
    ['info'],
    test(
      'bootstrap/session-road/mcp-human.integration.test.ts',
      'session road: panel chat gets the human servers by default (s10 p8, old chat parity) > a present mcpPicks.chat is exact: [] = none, [picked] = only it; other kinds stay explicit',
    ),
  ),
  emitted(
    'estimate-refused',
    'conductor/estimate/estimate',
    ['stop'],
    test(
      'bootstrap/boot.split-env.test.ts',
      'boot: split env reaches the API > a booted core answers /v1/estimate with the split env of its conductor: a missing repo is 422 estimate-refused, not 501 not-wired',
    ),
  ),
  emitted('base-pin', 'conductor/estimate/estimate', ['info', 'warn'], ESTIMATE_ROUTE),
  emitted(
    'user-layer-report',
    'conductor/estimate/estimate',
    ['info', 'warn'],
    test(
      'conductor/estimate/estimate.user-layer.test.ts',
      'G-h estimate user layer report and grants (conductor/estimate) > P36 guard: the journal with lint warnings equals the one without, except the report line itself',
    ),
  ),
  emitted(
    'estimate-history',
    'conductor/estimate/estimate',
    ['info'],
    test(
      'conductor/estimate/estimate.test.ts',
      'estimate numbers from history (03:157) > median and [p10, p90] of past tasks of the scenario; cancelled ones do not count; the replay answers the same numbers after history grew',
    ),
  ),
  // P213: пол шага плана на оценке — строкой журнала, чтобы повтор `cmdId` ответил тем же блоком.
  emitted(
    'estimate-plan-floor',
    'conductor/estimate/estimate',
    ['info'],
    test(
      'conductor/estimate/plan-floor.test.ts',
      'plan floor block of the estimate reply (P213) > a lead task answers the block, journals it once, and a replay of the cmdId answers the same',
      'plan floor block of the estimate reply (P213) > a chat task and a scenario without a plan step answer no block',
    ),
  ),
  // Правка вне своих путей: судья допуска (`policy/permit`), пишут дорога хука, инструмент модели и деление.
  emitted(
    'ownership',
    'policy/permit',
    ['warn'],
    test(
      'conductor/model-tools/permit-call.test.ts',
      'agentdeck-permit > a denied edit renders the CLI deny form; an edit outside owned paths is allowed with an ownership signal',
    ),
  ),
  emitted(
    'forged-authority',
    'policy/authority',
    ['stop'],
    test(
      'api/commands.authority.test.ts',
      'POST /v1/commands: authority before the task opens > F-47 a session token on an unfinished task this core does not hold: 403 forged-authority without opening it',
    ),
  ),
  emitted('step-done-refused', 'conductor/model-tools/step-done', ['warn'], STEP_DONE),
  emitted('step-done-invalid', 'conductor/model-tools/step-done', ['info', 'warn'], STEP_DONE),
  emitted(
    'step-blocker',
    'conductor/model-tools/model-tools',
    ['warn'],
    test(
      'conductor/model-tools/model-tools.test.ts',
      'model tools > human-point items by typed action: user path classes, grantRequired, tracker writes, access blockers',
    ),
  ),
  emitted(
    'step-red',
    'conductor/run/moves',
    ['warn'],
    test(
      'conductor/run/run.red-reason.test.ts',
      'a red check keeps its reason (stage 13 real runs) > the red verdict is journaled as a step-red signal before checked-red, and the next round of the step is briefed with it',
    ),
  ),
  // Ступень мутантов делегата (этап 18, L4): выживший мутант или тест, красный без мутанта.
  emitted(
    'delegate-weak-test',
    'bootstrap/conductor-wiring/delegation-mutate',
    ['warn'],
    test(
      'bootstrap/conductor-wiring/delegation-mutate.rung.test.ts',
      'stage 18 P2 round 3: L4 rung over a two-package copy > a package without vitest is named, the weak test of the package that ran is still refused',
    ),
  ),
  // Ступень статических проверок делегата (этап 18, L3, P222): не прогнана — названа с причиной.
  emitted(
    'delegate-static-not-run',
    'bootstrap/conductor-wiring/delegation-static',
    ['info'],
    test(
      'conductor/run/run.delegation-static.test.ts',
      'stage 18 WP4: L3 static rung on the delegate edit (P222) > a copy registry without a static class: the rung is named not run, never silently skipped',
    ),
  ),
  // Растяжка (этап 18, F-11): шаг на потолке после прошлой поимки не краснеет, файлы без прочитанного тела названы.
  emitted(
    'tripwire-skipped',
    'bootstrap/conductor-wiring/split',
    ['info'],
    test(
      'bootstrap/conductor-wiring/split.tripwire-skipped.test.ts',
      'stage 18 fix loop w2: a ceiling step names the files judged by path only > F-11 a file past 8M characters on the step after a catch: not red, one info tripwire-skipped signal with the count and the path',
    ),
  ),
  emitted('model-served', 'bootstrap/economy-wiring/served', ['info'], SERVED),
  emitted(
    'route-mismatch',
    'observer/route-mismatch',
    ['warn'],
    test(
      'observer/route-mismatch.test.ts',
      'P119 route-mismatch judge (observer) > another model than asked fires a warn route-mismatch with action show, naming route, asked and served',
    ),
  ),
  emitted(
    'profile-moved',
    'bootstrap/conductor-wiring/wiring',
    ['warn'],
    test(
      'bootstrap/conductor-wiring/wiring.integration.test.ts',
      'step wiring of zone F on a real repo, copy, verifier and journal > profile moved against the pin: one profile-moved signal per new fingerprint, a brief section every step, the registry stays pinned',
    ),
  ),
  emitted(
    'context-drift',
    'bootstrap/economy-wiring/context',
    ['warn'],
    test(
      'bootstrap/economy-wiring/context.test.ts',
      'createContextWiring.base and drift > first usage beyond 20 % raises context-drift and forgets the base; later turns are not judged',
    ),
  ),
  emitted(
    'forged-publish',
    'observer/forged-publish',
    ['warn', 'stop'],
    test(
      'bootstrap/conductor-wiring/guard.integration.test.ts',
      'guard hooks > a bypass push lands on the remote → forged-publish stops the step',
    ),
  ),
  emitted(
    'hook-block',
    'observer/hook-block',
    ['warn'],
    test(
      HOOK_TAP,
      'G-e user layer tap (session runtime → journal) > a named refusal journals an observer decision and a warn hook-block naming hook, tool and event',
    ),
  ),
  emitted(
    'hook-loop',
    'observer/hook-loop',
    ['stop'],
    test(
      HOOK_TAP,
      'G-e user layer tap (session runtime → journal) > the same refusal 3x in one step adds a stop hook-loop that lands in step.stops; another target does not count',
    ),
  ),
  emitted(
    'keep-warm',
    'conductor/run/run',
    ['info'],
    test(
      'conductor/run/run.economy.test.ts',
      'conductor loop: economy (stage 5 W) > G8 keep-warm execution: the economy port picks idle sessions, the loop sends its word once, journals the numbers, a session mid-ping is not offered again',
    ),
  ),
  // Цикл задачи пять раз подряд решил одно действие без события снаружи: одна строка в ленте на полосу.
  emitted(
    'loop-no-progress',
    'conductor/run/run',
    ['warn'],
    test(
      'conductor/run/run.no-progress.test.ts',
      'conductor loop no-progress guard: a repeated action with no effect is bounded and named > the same extend-tokens decided without effect stops after the cap with ONE timeline line, sleeps, and an outside event gives at most the cap more',
    ),
  ),
  // Чтение журнала для зон после MR падает подряд (или журнал испорчен): одна строка в ленте на серию.
  emitted(
    'after-publish-unread',
    'conductor/run/run',
    ['warn'],
    test(
      'conductor/run/run.after-publish-read.test.ts',
      'F-35: a failed journal read in the after-publish zones degrades, the executor loop lives > F-30 a corrupt journal (JournalCorruptError, a read no retry fixes): the human sees one after-publish-unread line naming the failure at once, the read is not repeated every second, no loop.failed',
    ),
  ),
  emitted(
    'model-switch',
    'conductor/run/model-switch',
    ['info', 'warn'],
    test(
      'conductor/run/run.model-switch.test.ts',
      'chat: words that name a model switch the live session on the next turn > a model override written mid-turn reaches the CLI at that turn end, before the next human word, and is journaled info',
    ),
  ),
  emitted(
    'session-refused',
    'conductor/run/perform',
    ['warn'],
    test(
      'bootstrap/conductor-wiring/session-refused.loop.integration.test.ts',
      'Q1: a road refusal of openSession is journaled and reaches point 6 on the booted loop > route without a named model: each refusal is a task-journal signal, the 3rd ends the step no-outcome, the fresh attempt the same, then point 6 asks the human',
    ),
  ),
  emitted(
    'resume-refused',
    'bootstrap/session-road/road',
    ['warn'],
    test(
      'bootstrap/session-road.adopt.integration.test.ts',
      'adopting an outside CLI conversation through the real session road (stage 10 F2) > a forged id the CLI store does not hold is refused resume_not_owned before any process',
    ),
  ),
  emitted(
    'chat-in-place',
    'bootstrap/conductor-wiring/wiring',
    ['info'],
    test(
      'bootstrap/conductor-wiring/wiring.in-place.integration.test.ts',
      'panel chat in place: the chat start is the grant for the root (Q1) > unit start lays no copy and names the root once; the final gate builds nothing over a copy',
    ),
  ),
  emitted(
    'read-allow-unread',
    'bootstrap/session-road/road',
    ['warn'],
    test(
      'bootstrap/session-road/read-scope-signals.test.ts',
      'read scope signals through the real session road > read-allow-unread: a readAllow section that fails the schema is a warn signal naming the config, and the list stays empty',
    ),
  ),
  emitted(
    'read-scope-refused',
    'bootstrap/session-road/road',
    ['info'],
    test(
      'bootstrap/session-road/read-scope-signals.test.ts',
      'read scope signals through the real session road > read-scope-refused: an entry the builder cannot accept is an info signal naming it; the accepted entries stay',
    ),
  ),
  emitted(
    'permit-sources-unread',
    'bootstrap/session-road/road',
    ['warn'],
    test(
      'bootstrap/session-road/permit-sources.test.ts',
      'P130 through the real session road > an unreadable grantRequired entry is named by a signal, not skipped silently',
    ),
  ),
  emitted(
    'capture-roads',
    'bootstrap/session-road/capture-roads',
    ['info', 'warn'],
    test(
      'bootstrap/session-road/hook-file.test.ts',
      'container wrapper files (P58) > capture-roads signal: a found tool whose wrapper failed is warn and named NOT captured, not listed as absent (B2r6-F04)',
    ),
  ),
  emitted(
    'resources-unread',
    'bootstrap/session-road/resources',
    ['warn'],
    test(
      'bootstrap/session-road/resources-unread.test.ts',
      'an unread step-end resource scan reaches the task journal and task end (A2r5-F05) > silent engine at session stop → signal resources-unread in the journal, TaskRelease.unread names it',
    ),
  ),
  emitted(
    'protected-root-unread',
    'bootstrap/session-road/protected-roots',
    ['warn', 'stop'],
    test(
      'bootstrap/session-road/protected-roots.test.ts',
      'P04 protected roots at step end (real git repo, real config dir) > unreadable root → unknown + protected-root-unread warn, never "nothing changed"',
    ),
  ),
  emitted(
    'protected-root',
    'bootstrap/session-road/protected-roots',
    ['stop'],
    test(
      'bootstrap/session-road/protected-roots.test.ts',
      'P04 protected roots at step end (real git repo, real config dir) > destructive effects outside the copy → one stop signal per path',
    ),
  ),
  emitted(
    'route-lease',
    'bootstrap/session-road/lease-release',
    ['info'],
    test(
      'bootstrap/session-road.integration.test.ts',
      'session road: one entry from compat to resource release > a task end releases the route lease the road took — of a launched session and of a launch that never came — read back, once',
    ),
  ),
  emitted(
    'turn-route-failed',
    'conductor/run/perform',
    ['warn'],
    test(
      'bootstrap/conductor-wiring/route-error.live.integration.test.ts',
      'a turn ending in an API error is a route failure (real claude CLI) > the route keeps answering 400: no reminders at all, three turn-route-failed lines, the step ends no-route naming the error, no fresh round, no point 6',
    ),
  ),
  emitted(
    'model-crashed',
    'routes/local/own/route/reload',
    ['warn'],
    test(
      'routes/local/own/own.crash-reload.integration.test.ts',
      'own endpoint of the local route after the leased model crashed under a live router (b11583, P11 13.11) > the task session endpoint reloads the model on the same lease before the address: decision, model-crashed signal, chat 200',
    ),
  ),
  emitted(
    'layer-loss',
    'bootstrap/session-road/layer-journal',
    ['warn'],
    test(
      'bootstrap/session-road/layer-journal.test.ts',
      'journalLayerStart > each loss is a warn layer-loss signal; observe opens an empty hooks log, off does not',
    ),
  ),
  emitted(
    'session-snapshot',
    'bootstrap/session-road/core-state',
    ['info'],
    test(
      'bootstrap/session-road/core-state.test.ts',
      'core session snapshots > session-snapshot: writing a snapshot journals an info signal with its sha256 digest, and the read returns the value',
    ),
  ),
  // Отвергнутую строку в журнале не сложить свёрткой — сигнал выносит проводка из крючка писателя.
  emitted(
    'journal-rejected',
    'observer/integrity/journal-rejected',
    ['warn'],
    test(
      'bootstrap/observer-wiring/integrity.test.ts',
      'journal-rejected sink > a refused line in the real writer becomes decision + warn journal-rejected naming its kind',
      'journal-rejected sink > a refused signal row of the sink itself is noted, never journaled again',
    ),
  ),
  // Сторож фона (этап 11, P148): сироту и зависание судят по ОС (процесс, файл вывода), не по строкам.
  emitted(
    'bg-orphan',
    'bootstrap/agents-wiring',
    ['warn'],
    test(
      BG_WIRING_TEST,
      `${BG_WIRING} > the session host is killed: bg-orphan names the detached child, reaped through the resource release, read back, the process is gone`,
    ),
  ),
  emitted(
    'bg-hang',
    'bootstrap/agents-wiring',
    ['warn'],
    test(
      BG_WIRING_TEST,
      `${BG_WIRING} > a background shell with no output for the hang limit: one bg-hang, shown only, nothing stopped`,
    ),
  ),
  // Этап 11 (W2-6): приём ведущего на оценке — линт тела источника и отложенная карточка.
  emitted(
    'intake-lint',
    'conductor/intake/estimate-seed',
    ['warn'],
    test(
      LEAD_TEST,
      `${LEAD} > P36 an injected source body is data: lint shows the push line, the settings stay`,
    ),
  ),
  emitted(
    'intake-deferred',
    'conductor/intake/estimate-seed',
    ['warn'],
    // Больше 100 критериев — теперь отказ 422 на оценке (карточку не вместит и шаг разбора);
    // отложенную карточку даёт источник без цели — сигнал с причиной `goal`.
    test(
      LEAD_TEST,
      'lead: the human answer, the snapshot sinks and the estimate replay > a deferred card keeps its sources: the class counts every item',
    ),
  ),
  // Этап 11 (W3-16): ожидание места первого сеанса ведущего — число на оценке, повтор отвечает им же.
  emitted(
    'lead-session-wait',
    'conductor/intake/session-wait',
    ['info'],
    test(
      'bootstrap/allocator-wiring/session-wait.integration.test.ts',
      'stage 11 W3-16 lead estimate: expected session wait from allocator occupancy and session history > every seat taken and no finished session in history → null (not estimated), the reason journaled',
    ),
  ),
  // Этап 11 (W3-18): деление XL запущено дочерними задачами; отказ части запуска — warn.
  emitted(
    'xl-children',
    'conductor/split/split',
    ['warn', 'info'],
    test(
      'conductor/split/group-xl.integration.test.ts',
      'W3-18 XL single goal → child tasks through the split launch > an accepted XL split of 2 parts launches 2 child tasks with parentTaskId; the parent makes no unit and finishes',
    ),
  ),
  // Этап 11 (W3-18b): головы единиц не слились — шаг ворот интеграции красный, пока конфликт не снят.
  emitted(
    'integration-conflict',
    'conductor/copy/integration-base',
    ['warn'],
    test(
      'conductor/copy/copy-integration.integration.test.ts',
      'W3-18b integration copy = the merge of the unit heads > a planted conflict (both units edit iface.ts) → no integration copy, the files named, the integrated gate red',
    ),
  ),
  // Этап 13 (ts-l-03): преемник без своих коммитов на сдвинутых головах — пересобран ядром.
  emitted(
    'successor-relaid',
    'conductor/copy/integration-base',
    ['info'],
    test(
      'conductor/gates/integration-relay.integration.test.ts',
      'ts-l-03: a fix round on a unit after a green integration converges > cli history rewritten after the green integration (amended, then a fix of the same lines) → full-gate, a successor with no own commits, is re-laid on the fresh predecessor heads and the integration round is green',
    ),
  ),
];

const INTEGRITY_TEST = 'observer/integrity/integrity.test.ts';
const WASTE_TEST = 'observer/waste/waste.test.ts';
const WASTE = 'stage 8 waste predicates (observer fold)';
const STALL = 'stage 8 stall predicate over session.probe (F9, P18)';
const SPEND = 'stage 11 spend over the estimate (F3, P143)';
const BG = 'stage 11 background watch rules (P148)';

/**
 * Предикаты этапа 8 (06:134-145): логику строят зоны W (waste), T (stall), I (integrity).
 * Подсказки — английский текст для модели, без прозы из её же вывода (P32).
 */
const PREDICATES: SignalDef[] = [
  predicate({
    id: 'waste-reread',
    owner: 'observer/waste',
    first: HINT,
    hint: (f) =>
      `You already read ${f.subject} in this session and it has not changed since. Use what you read instead of reading it again.`,
    selftest: test(
      WASTE_TEST,
      `${WASTE} > waste-reread > fires once per path and fingerprint, on the second covered read, with step and session`,
      `${WASTE} > waste-reread > a window not covered by earlier windows is no reread; a whole read covers any window`,
    ),
  }),
  predicate({
    id: 'waste-big-read',
    owner: 'observer/waste',
    first: HINT,
    hint: (f) =>
      `${f.subject} is large and was read whole. Read only the part you need (offset/limit) or search it first.`,
    selftest: test(
      WASTE_TEST,
      `${WASTE} > waste-big-read > fires above 30 KiB read whole only; a window, an error or an unknown size is silent`,
      `${WASTE} > waste-big-read > fires above 30 KiB read whole only; a window, an error or an unknown size is silent`,
    ),
  }),
  predicate({
    id: 'waste-fail-repeat',
    owner: 'observer/waste',
    first: HINT,
    escalated: STOP,
    hint: (f) =>
      `The command \`${f.subject}\` failed the same way again with no edit in between. Change something before running it again.`,
    selftest: test(
      WASTE_TEST,
      `${WASTE} > waste-fail-repeat > second same failure is a hint, third escalates to stop, fourth adds nothing`,
      `${WASTE} > waste-fail-repeat > an edit in the session or a success in the same directory resets the count`,
    ),
  }),
  predicate({
    id: 'waste-poll',
    owner: 'observer/waste',
    first: HINT,
    escalated: STOP,
    hint: () =>
      'You are waiting in a loop (sleep/poll) with nothing else happening. Stop polling; wait for the result or do other work.',
    selftest: test(
      WASTE_TEST,
      `${WASTE} > waste-poll > second wait in a row is a hint, the fourth escalates to stop`,
      `${WASTE} > waste-poll > any other call in the session or a turn the CLI started itself breaks the run`,
    ),
  }),
  predicate({
    id: 'waste-refusal-repeat',
    owner: 'observer/waste',
    first: STOP,
    selftest: test(
      WASTE_TEST,
      `${WASTE} > waste-refusal-repeat > the second refusal of the same step, action, target and code stops; a human point is never counted`,
      `${WASTE} > waste-refusal-repeat > one call refused on two roads counts once: by tool-use id, or within 2 s when an id is missing`,
    ),
  }),
  predicate({
    id: 'context-growth',
    owner: 'observer/integrity',
    first: { severity: 'warn', action: 'pause-at-safe-point' },
    selftest: test(
      INTEGRITY_TEST,
      'integrity context-growth predicate > main-session context past 60 % of the route window fires once, on the step of the session',
      'integrity context-growth predicate > near-miss: the same ramp stopping at 55 % stays silent',
    ),
  }),
  predicate({
    id: 'stall',
    owner: 'observer/stall',
    first: { severity: 'warn', action: SHOW },
    selftest: test(
      'observer/stall/stall.test.ts',
      `${STALL} > stage 8 stall predicate: an alive quiet session is shown with its quiet time, threshold, class and CPU; key per session and probe line`,
      `${STALL} > stage 8 stall near-miss: lines other than session.probe never fire, the registry carries the predicate, the catalog shows it without stopping`,
    ),
  }),
  predicate({
    id: 'resource-leak',
    owner: 'observer/integrity',
    first: { severity: 'warn', action: SHOW },
    selftest: test(
      INTEGRITY_TEST,
      'integrity resource-leak predicate > a resource.leak row fires one resource-leak naming the rid',
      'integrity resource-leak predicate > near-miss: the same resource released and verified gone stays silent',
    ),
  }),
  // Переход окна в `warn` — видимость (`info`), в держащий вердикт — тревога (`warn`, 03:157).
  predicate({
    id: 'window',
    owner: 'observer/integrity',
    first: { severity: 'info', action: SHOW },
    escalated: { severity: 'warn', action: SHOW },
    selftest: test(
      INTEGRITY_TEST,
      'integrity window predicate > open → warn is the first step, warn → refused escalates; one signal per transition',
      'integrity window predicate > near-miss: the same verdict again with only a new reset time stays silent',
    ),
  }),
  // Этап 11. Расход сверх оценки — заметка (F3): `info` + `show`, ни паузы, ни вопроса.
  predicate({
    id: 'spend-over-estimate',
    owner: 'observer/waste',
    first: { severity: 'info', action: SHOW },
    selftest: test(
      'observer/waste/spend-over-estimate.test.ts',
      `${SPEND} > past 2× the history estimate upper bound: one info signal shown in the feed, never a pause`,
      `${SPEND} > near-miss: the same run below 2× the upper bound stays silent`,
    ),
  }),
  predicate({
    id: 'spend-misattributed',
    owner: 'observer/integrity',
    first: { severity: 'warn', action: SHOW },
    selftest: test(
      'observer/integrity/spend-misattributed.test.ts',
      'stage 11 spend-misattributed predicate (P149) > usage naming a subagent call the session never spawned fires at session end, once per session and call',
      'stage 11 spend-misattributed predicate (P149) > near-miss: usage that came before its own agent.spawned is the subagent spend, silent',
    ),
  }),
  predicate({
    id: 'child-outlived-parent',
    owner: 'observer/background',
    first: { severity: 'warn', action: SHOW },
    selftest: test(
      'observer/background/background.test.ts',
      `${BG} > child-outlived-parent > a nested subagent still running when its parent subagent ends fires once per child`,
      `${BG} > child-outlived-parent > near-miss: the child ended first, or only the session ended, stays silent`,
    ),
  }),
];

export const SIGNAL_CATALOG: readonly SignalDef[] = [...EMITTED, ...PREDICATES];

const BY_ID = new Map<string, SignalDef>(SIGNAL_CATALOG.map((d) => [d.id, d]));

/** Строка каталога по id; `undefined` — сигнала в каталоге нет (наблюдатель его не судит). */
export function signalDef(id: string): SignalDef | undefined {
  return BY_ID.get(id);
}
