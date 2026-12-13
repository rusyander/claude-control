/**
 * Сторож панели: следит, что обе половины `pnpm dev` живы, и поднимает упавшую.
 *
 * Зачем он вообще нужен. Панель — единственный dev-стенд, который на этой
 * машине живёт постоянно, а всё вокруг считает долгоживущий dev-сервер мусором:
 * дерево `pnpm dev` растёт из шелла, который давно закрылся, поэтому для любого
 * уборщика процессов оно выглядит сиротой. Убили родителя — половина стенда
 * осталась без надзора: dev-сторож (`dev-watch.mjs`) уже не поднимет упавший API, а vite без
 * своего `cmd` просто исчезает. Снаружи это и выглядит как «панель сама
 * выключилась»: то фронт молчит, то API, то всё сразу.
 *
 * Что делает. Раз в 20 секунд стучится в 127.0.0.1:5178 и 127.0.0.1:8888 —
 * именно TCP-коннектом, а не HTTP-запросом: при включённом гейте токена живая
 * панель отвечает 401, и считать это смертью было бы враньём. Две тишины подряд
 * (после стартовой паузы) — перезапуск ровно той половины, которая молчит,
 * с нарастающей паузой, чтобы не долбиться в цикле по мёртвому порту.
 *
 * Шлюз контуров (по умолчанию 5179) показывается в `status`, но перезапуска не
 * вызывает: с этапа 10 его держит ядро AgentDeck — свой процесс, за которым этот
 * сторож не следит. Перезапуск серверной половины молчащий шлюз не поднял бы,
 * а лишь гонял бы здоровую панель по кругу.
 *
 * Живую панель НЕ трогает: если порт отвечает уже на старте, сторож просто
 * берёт её под наблюдение — иначе он подрался бы за порт с запущенным `pnpm dev`.
 *
 *   pnpm keepalive           запустить в этом окне (Ctrl+C — выход, стенд гасится)
 *   pnpm keepalive:install   автозапуск: «Автозагрузка» + подхват раз в 5 минут
 *   pnpm keepalive:app       то же + окно панели как приложения при старте Windows
 *   pnpm keepalive:app:off   окно при старте больше не открывать (сторож остаётся)
 *   pnpm keepalive:off       снять автозапуск
 *   pnpm keepalive:status    что сейчас живо
 *
 * Автозапуск — запись ОС на вход ЭТОГО пользователя, тем же модулем, что ставит автозапуск
 * ядра (`apps/core/src/platform/keepalive.ts`, P57): задача Планировщика (Windows), юнит
 * systemd (Linux), LaunchAgent (macOS); своего построителя XML у сторожа больше нет. На Windows
 * сверху ещё два слоя без UAC: ярлык в «Автозагрузке» — запасной путь, если задачу не дала
 * завести политика, и задача раз в 5 минут, поднимающая сторож, если он умер. Окна не будет —
 * все точки Windows идут через `keepalive-hidden.vbs`. Дублей не будет: pid-файл в
 * %LOCALAPPDATA%\agentdeck\ заставляет лишний экземпляр молча выйти.
 *
 * Ядро задач сторож не трогает: его поднимает и перезапускает сама панель (надзор, этап 10),
 * а при входе без панели — автозапуск ядра (переключатель в разделе «Задачи ядра»).
 */
// Первым: починка fs.rmSync (Node 23.0–24.13, Windows) до загрузки остального кода — пути
// %APPDATA%, temp и проекта с нелатинскими буквами иначе молча остаются на диске.
import '../packages/fs-repair/src/install.mjs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { connect } from 'node:net';
import { homedir, platform, uptime } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  appDataDirOf,
  BRAND_SLUG,
  LEGACY_BRAND_PASCAL,
  LEGACY_BRAND_SLUG,
  legacyAppDataDirOf,
  resolveBrandDir,
} from '../apps/server/src/lib/brand.mjs';
import { describeRecord, listenerPid, watchHops } from '../apps/server/src/lib/hop-recorder.mjs';
import {
  killChildProcessTree,
  killChildProcessTreeAsync,
  killProcessTree,
  killProcessTreeAsync,
  PATIENT_SNAPSHOT_TIMEOUT_MS,
  readProcessTableAsync,
} from '../apps/server/src/lib/kill-tree.mjs';
import { BASE_GRACE_MS, withinGrace } from './keepalive-grace.mjs';
import {
  beginLaunch,
  dropStaleListener as dropStaleListenerOf,
  ownTreeOf,
  recordOnAnswer,
  restartHalf,
  shouldStartTick,
  stopUnitAsync,
  stopUnitSync,
} from './keepalive-restart.mjs';
import {
  bootTime,
  launchApp,
  openAppEnabled,
  openedThisBoot,
  readMarker,
  resolveAppLaunch,
  setOpenApp,
  writeMarker,
} from './keepalive-app.mjs';

const WIN = platform() === 'win32';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Системные утилиты берём по полному пути: без расширения spawn на Windows
// отдаёт EPERM, а PATH под Git Bash до них не всегда доводит.
const SYSTEM32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
const SCHTASKS = WIN ? join(SYSTEM32, 'schtasks.exe') : 'schtasks';
const WSCRIPT = join(SYSTEM32, 'wscript.exe');

/** Половины стенда. Порт — единственный надёжный признак жизни. */
const UNITS = [
  { id: 'server', port: Number(process.env.PORT ?? 5178), filter: '@agentdeck/server' },
  { id: 'web', port: Number(process.env.WEB_PORT ?? 8888), filter: '@agentdeck/web' },
];

/**
 * Шаг опроса и сжатие времени паузы — только для проверки сторожа отдельным процессом
 * (`keepalive-wiring.process.test.ts`): сутки пауз и 20-секундных опросов там не ждут. В работе
 * переменных нет: опрос 20 с, пауза настоящая.
 */
const PROBE_MS = Number(process.env.AGENTDECK_KEEPALIVE_PROBE_MS) || 20_000;
const TIME_SCALE = Number(process.env.AGENTDECK_KEEPALIVE_TIME_SCALE) || 1;
/** Опрос, идущий дольше, считается потерянным: зависший `await` не должен останавливать сторож навсегда. */
const TICK_STUCK_MS = 600_000;
/**
 * Обычная стартовая пауза (холодный старт vite и dev-сторожа API — секунды, на занятой
 * машине десятки). Перезапуск решает `withinGrace`: сразу после загрузки системы и пока
 * свой процесс жив, но ни разу не ответил, пауза длиннее (`keepalive-grace.mjs`).
 */
const GRACE_MS = BASE_GRACE_MS;
const FAILS_TO_RESTART = 2;
const BACKOFF_MIN_MS = 15_000;
const BACKOFF_MAX_MS = 300_000;
/** Столько прожил без падений — прошлые неудачи больше не в счёт. */
const HEALTHY_RESET_MS = 600_000;

// Прежнее имя каталога (`LEGACY_BRAND_SLUG`) переезжает копией: pid-файл едет
// вместе с журналом, и сторож, запущенный ещё старым кодом, по-прежнему
// удерживает единственный экземпляр.
const STATE_DIR = WIN
  ? resolveBrandDir(
      join(process.env.LOCALAPPDATA ?? homedir(), LEGACY_BRAND_SLUG),
      join(process.env.LOCALAPPDATA ?? homedir(), BRAND_SLUG),
    )
  : resolveBrandDir(join(homedir(), `.${LEGACY_BRAND_SLUG}`), join(homedir(), `.${BRAND_SLUG}`));
const LOG_PATH = join(STATE_DIR, 'keepalive.log');
const PID_PATH = join(STATE_DIR, 'keepalive.pid');
const LOG_MAX_BYTES = 2 * 1024 * 1024;

const TASK_MAIN = 'AgentDeckKeepalive';
const TASK_WATCH = 'AgentDeckKeepaliveWatch';
const TASK_LOGON = 'AgentDeckKeepaliveLogon';
/** Имя записи автозапуска вне Windows (юнит systemd, метка LaunchAgent). */
const UNIT_NAME = `${BRAND_SLUG}-keepalive`;
/** Задачи и ярлык под прежним именем продукта: снимаются и при установке, и при снятии. */
const LEGACY_TASKS = [`${LEGACY_BRAND_PASCAL}Keepalive`, `${LEGACY_BRAND_PASCAL}KeepaliveWatch`];
const LEGACY_STARTUP_NAME = `${LEGACY_BRAND_SLUG}-keepalive.vbs`;

function log(line) {
  // Местное время, а не UTC: журнал читает человек и сверяет его со своими
  // «панель отвалилась около полудня», а не с гринвичем.
  const stamp = new Date().toLocaleString('sv-SE');
  const text = `${stamp}  ${line}\n`;
  process.stdout.write(text);
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    // Обрезаем целиком, а не половину: это журнал перезапусков, а не улика.
    if (existsSync(LOG_PATH) && statSync(LOG_PATH).size > LOG_MAX_BYTES)
      writeFileSync(LOG_PATH, '');
    appendFileSync(LOG_PATH, text);
  } catch {
    // Журнал — удобство, а не условие работы: не пишется, значит не пишется.
  }
}

/** Живой TCP-слушатель на петле. Ответ HTTP не спрашиваем — см. шапку файла. */
function probe(port) {
  return new Promise((done) => {
    const socket = connect({ host: '127.0.0.1', port });
    let settled = false;
    const finish = (alive) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      done(alive);
    };
    socket.setTimeout(2_000);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Погасить дерево процессов целиком: pnpm → cmd → vite/node. Общий помощник
 * сервера (`kill-tree.mjs`), не `taskkill /T`: тот шёл по номерам родителей,
 * которые Windows не чистит, и снимал чужих сирот — 2026-09-27 так уборка
 * тестового прогона сняла самого сторожа. `spawnedAt` — когда номер точно был
 * тем, за кем следим: занявший его позже чужой процесс не трогаем.
 */
async function killTree(pid, spawnedAt) {
  await killProcessTreeAsync(pid, { group: !WIN, spawnedAt, patientSnapshot: true });
}

// Кто слушает порт (`listenerPid`, из `hop-recorder.mjs`) нужен дважды: у стенда, взятого под
// наблюдение, нет дочернего процесса — без номера слушателя его остаток нечем погасить; и
// слушатели обеих половин — звенья пересылки, которые ядру называет надзор (P131).

/**
 * Звенья ядру (P131): слушатели 5178 и 8888 — сервер панели и Vite. Тот же надзор, что у
 * dev-сторожа (`watchHops`): ядро, поднятое позже сторожа, получает звенья само, как только его
 * строка появится в `procs.json`. Файла итога сторож не пишет — его ждёт прокладка сервера, и
 * пишет его dev-сторож, владелец процесса сервера.
 *
 * Раньше запись шла на ближайшем опросе после подъёма (до 20 с): всё это время первая команда
 * через свежий сервер или Vite шла от pid, которого у ядра нет. Теперь сразу после запуска
 * половины сторож ждёт нового слушателя её порта и пишет звенья тут же.
 */
let hopPids = '';
const hopsNow = () => UNITS.map((unit) => listenerPid(unit.port)).filter(Boolean);
/** Надзор звеньев — только в режиме сторожа (`--status`/`--install` его не заводят). */
let hops = null;
function watchStandHops() {
  hops = watchHops({
    pidsOf: () => {
      const pids = hopsNow();
      hopPids = pids.join(',');
      return pids;
    },
    onRecord: (results, pids) => {
      const line = describeRecord(results, pids);
      if (line) log(line);
    },
  });
}

/** Опрос слушателя, пока половина поднимается: чаще опроса порта, иначе ждали бы те же 20 с. */
const HOP_POLL_MS = 250;

/**
 * Записать звенья, как только порт половины займёт НОВЫЙ слушатель (не `stalePid` — остаток
 * прежнего процесса, который ещё не отпустил порт). Новый запуск той же половины отменяет
 * прежнее ожидание; не дождались за стартовую паузу — запишет опрос (`checkHops`).
 */
function hopsAfterStart(unit, stalePid) {
  const ticket = {};
  unit.hopTicket = ticket;
  // Срок — по монотонным часам: откат настенных не растягивает опрос слушателя (F-157).
  const deadline = performance.now() + GRACE_MS / TIME_SCALE;
  const poll = () => {
    if (unit.hopTicket !== ticket || performance.now() > deadline) return;
    const pid = listenerPid(unit.port);
    if (pid && pid !== stalePid) {
      unit.hopTicket = null;
      void hops?.refresh();
      return;
    }
    setTimeout(poll, HOP_POLL_MS).unref?.();
  };
  poll();
}

/** На опросе: набор слушателей сменился (половину подняли руками, вторая встала позже) — переписать. */
function checkHops() {
  if (hopsNow().join(',') !== hopPids) void hops?.refresh();
}

// === Запуск и остановка половины стенда ===

function start(unit, stalePid = 0) {
  // На Windows зовём cmd.exe явной строкой, а не `shell: true` с массивом:
  // на массиве Node пишет DEP0190 и склеивает аргументы без экранирования.
  // Так же запускает свои скрипты и сам pnpm — `cmd /d /s /c vite`.
  const [command, args] = WIN
    ? [join(SYSTEM32, 'cmd.exe'), ['/d', '/s', '/c', `pnpm --filter ${unit.filter} dev`]]
    : ['pnpm', ['--filter', unit.filter, 'dev']];
  const child = spawn(command, args, {
    cwd: ROOT,
    detached: !WIN,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'],
  });

  unit.child = child;
  // Запись дерева прежнего запуска к новому не относится: новая заполнится на первом ответе.
  beginLaunch(unit, Date.now());
  // Новый процесс половины — новый pid звена: записать, как только он займёт порт.
  hopsAfterStart(unit, stalePid);

  // Поток ошибок пишем в журнал, но с потолком: иначе первый же сломанный
  // импорт превратит журнал в лог сборки и утопит в себе историю перезапусков.
  child.stderr?.on('data', (chunk) => {
    for (const line of String(chunk).split(/\r?\n/)) {
      if (!line.trim() || unit.stderrLines >= 20) continue;
      unit.stderrLines += 1;
      log(`${unit.id}: ${line.trim()}`);
    }
  });
  child.once('error', (error) => log(`${unit.id}: не удалось запустить — ${error.message}`));
  child.once('exit', (code, signal) => {
    if (unit.child === child) unit.child = null;
    log(`${unit.id}: процесс завершился (code=${code ?? '—'} signal=${signal ?? '—'})`);
  });

  log(`${unit.id}: запущен, pnpm --filter ${unit.filter} dev (pid ${child.pid})`);
}

/**
 * Гасим ТОЛЬКО то, что запускали сами. Взятый под наблюдение чужой стенд здесь
 * не трогаем: этим же путём идёт выход по Ctrl+C, а забирать с собой живую
 * панель, которую подняли руками, сторож не вправе.
 */
function stop(unit, { patient = false } = {}) {
  // Свой дочерний: номер держит libuv, пока он жив, — время сверять не нужно.
  // При перезапуске ждём снимок дольше: не вышедший за 15 с он оставлял бы внуков
  // (vite, dev-сторож API) живыми, а те занимали порт перед заменой. Ctrl+C ждать не должен.
  // Процесс, который асинхронное снятие ещё не закончило (`unit.stopping`), снимается тоже (F-105).
  stopUnitSync(unit, (child, options) => killChildProcessTree(child, options), {
    group: !WIN,
    patientSnapshot: patient,
  });
}

/**
 * `stop` для перезапуска: снимок и снятие асинхронны, цикл событий сторожа (таймеры, Ctrl+C) не
 * замирает на 15–75 с, пока PowerShell отвечает (F-160, F-367). Выход (`shutdown`) остаётся на
 * синхронном `stop`: после него процесс всё равно кончается.
 */
function stopAsync(unit, { patient = false } = {}) {
  return stopUnitAsync(unit, (child, options) => killChildProcessTreeAsync(child, options), {
    group: !WIN,
    patientSnapshot: patient,
  });
}

/**
 * После снятия дерева порт половины должен быть свободен. Занят — значит, потомок прежнего
 * запуска пережил снятие (снимок так и не вышел): добиваем его, иначе замена упадёт с
 * «порт занят» и сторож закрутится в цикле перезапусков. Зовётся только когда у половины
 * был СВОЙ процесс: чужому слушателю порта стенда, взятого под наблюдение, тут не место.
 */
function dropStaleListener(unit) {
  // Слушатель порта — остаток НАШЕГО запуска, только если снимок дерева, записанный при жизни
  // половины, его называет (потомок записанного процесса с тем же временем создания). Порт мог
  // занять и тот, кого поднял человек руками, пока наша обёртка уже вышла (F-128, F-447).
  return dropStaleListenerOf(unit, {
    listenerPid,
    pidAlive,
    readTable: () => readProcessTableNow(true),
    log,
    killTree,
    wallNow: Date.now,
    selfPid: process.pid,
  });
}

/**
 * Снимок процессов машины или `undefined`; `patient` — ждать дольше (перезапуск, не опрос).
 * Асинхронный: сторож не глохнет на PowerShell (F-160).
 */
function readProcessTableNow(patient = false) {
  return readProcessTableAsync(
    process.platform,
    WIN && patient ? PATIENT_SNAPSHOT_TIMEOUT_MS : undefined,
  );
}

/**
 * Записать дерево СВОЕГО запуска половины (`pid → created`), пока оно живо: после выхода
 * обёртки `pnpm`/`cmd` внуки теряют родителя, и доказать, чьи они, можно только по записи.
 * Записи копятся: у дерева, выросшего после первой записи, новые процессы дописываются.
 */
async function recordTree(unit) {
  const rootPid = unit.child?.pid;
  if (!rootPid) return;
  const table = await readProcessTableNow();
  if (!table) return;
  unit.known ??= new Map();
  for (const [pid, created] of ownTreeOf(table, rootPid)) unit.known.set(pid, created);
  log(`${unit.id}: дерево запуска записано (${unit.known.size} процессов)`);
}

/**
 * Остаток стенда, взятого под наблюдение. Порт уже молчит, но само дерево может
 * быть живо наполовину: уборщик процессов срубает `pnpm`/`cmd`, а dev-сторож API
 * под ними выживает — и на первой же правке файла снова займёт порт, теперь уже
 * дерясь за него со свежим стендом. Поэтому перед подъёмом замены добиваем его.
 */
async function dropAdopted(unit) {
  const pid = unit.adoptedPid;
  unit.adoptedPid = 0;
  if (!pid || !pidAlive(pid)) return;
  log(`${unit.id}: добиваю остаток прежнего стенда (pid ${pid})`);
  await killTree(pid, unit.adoptedAt);
}

function restart(unit) {
  return restartHalf(unit, {
    // Пауза после перезапуска — по монотонным часам: откат настенных не блокирует перезапуск (F-157).
    now: () => performance.now(),
    log,
    listenerPid,
    recordTree,
    stop: stopAsync,
    dropAdopted,
    dropStaleListener,
    start,
    backoffMin: BACKOFF_MIN_MS,
    backoffMax: BACKOFF_MAX_MS,
  });
}

/**
 * Порт шлюза контуров, если человек его включил.
 *
 * Шлюз живёт ВНУТРИ серверной половины, отдельного процесса у него нет — своей
 * единицы наблюдения ему поэтому не заводится: она подняла бы второй сервер.
 * Но молчащий порт шлюза при живом сервере — это CLI без модели, о котором
 * человек узнаёт последним: адрес шлюза давно вписан в конфигурацию CLI, а ключ
 * контура есть только у панели. Поэтому порт добавляется к серверной половине
 * как второе условие жизни, и лечится тем же перезапуском.
 *
 * Настройка читается из состояния панели на каждом опросе: её меняют с экрана,
 * и сторож, запомнивший порт при старте, следил бы за прежним.
 *
 * Порт берётся ДОСТАВШИЙСЯ (`platformGatewayPort`), а не задуманный. Разница
 * не теоретическая: задуманный по умолчанию совпадает с портом прокси защиты
 * данных, и шлюз при включённом прокси сидит на соседнем. Сторож, следящий за
 * задуманным, в этом случае слушал бы ЧУЖОЙ порт (и не заметил бы смерти
 * шлюза), а после выключения прокси — перезапускал бы здоровый стенд из-за
 * молчания порта, который шлюзу никогда не принадлежал.
 */
function gatewayPort() {
  const roots = [];
  const fromEnv = process.env.CLAUDE_CONFIG_DIR?.trim();
  if (fromEnv) roots.push(resolve(fromEnv));
  roots.push(join(homedir(), '.claude'));

  for (const root of roots) {
    const state = readPanelState(root);
    if (!state) continue;
    // Путь, заданный руками, лежит в состоянии по умолчанию и перекрывает всё
    // остальное — как и в самой панели (`detectClaudeLocation`).
    const override = state.settings?.claudeDirOverride?.trim?.();
    const panel = override ? readPanelState(resolve(override)) : state;
    if (!panel?.settings?.platformGateway?.enabled) return 0;
    const port = panel.platformGatewayPort;
    // Шлюз включён, но порта в состоянии нет — он ещё не поднимался в этой
    // версии панели: следить не за чем, и выдумывать порт нельзя.
    return Number.isInteger(port) && port > 0 ? port : 0;
  }
  return 0;
}

/** Состояние панели под новым именем каталога, иначе под прежним — до первого запуска новой версии. */
function readPanelState(root) {
  return (
    readState(join(appDataDirOf(root), 'state.json')) ??
    readState(join(legacyAppDataDirOf(root), 'state.json'))
  );
}

function readState(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    // Нет файла, битый файл, нет прав — сторож молчит про шлюз. Выдуманный порт
    // хуже отсутствия наблюдения: он перезапускал бы стенд из-за чужого порта.
    return null;
  }
}

/** Окно приложения ещё предстоит открыть в эту загрузку (см. `keepalive-app.mjs`). */
let appPending = false;

function openAppOnce() {
  appPending = false;
  // Отметку ставим и тогда, когда открыть нечем: иначе сторож, поднятый
  // подхватом через 5 минут, искал бы браузер заново каждый раз.
  writeMarker(STATE_DIR, bootTime(Date.now(), uptime()));
  const launch = resolveAppLaunch(process.env);
  if (!launch) {
    log('окно приложения: нет ни установленной панели, ни Edge/Chrome — не открываю');
    return;
  }
  try {
    launchApp(launch);
    log(`окно приложения открыто: ${launch.how}`);
  } catch (error) {
    log(`окно приложения не открылось: ${error instanceof Error ? error.message : error}`);
  }
}

async function tick() {
  for (const unit of UNITS) {
    // Какой порт молчит — в журнал (19.10 причину перезапуска по журналу было не различить).
    let silent = 0;
    if (!(await probe(unit.port))) silent = unit.port;
    const alive = silent === 0;
    unit.silentPort = silent;
    if (alive) {
      unit.failures = 0;
      // Первый ответ нового запуска: дерево уже поднялось — записать его, пока обёртка жива;
      // не записалось (снимок не пришёл) — повторить на следующих здоровых опросах (F-158).
      await recordOnAnswer(unit, recordTree);
      if (!unit.healthySince) unit.healthySince = Date.now();
      if (Date.now() - unit.healthySince > HEALTHY_RESET_MS) unit.backoffMs = BACKOFF_MIN_MS;
      continue;
    }
    unit.healthySince = 0;
    // Молодой процесс ещё поднимается — это не смерть, это старт.
    const now = Date.now();
    const young = withinGrace({
      now,
      startedAt: unit.startedAt,
      bootAt: bootTime(now, uptime()),
      childAlive: Boolean(unit.child),
      answered: Boolean(unit.answered),
      speedup: TIME_SCALE,
    });
    if (young) continue;
    unit.failures = (unit.failures ?? 0) + 1;
    if (unit.failures >= FAILS_TO_RESTART) await restart(unit);
  }
  // Окно — только когда отвечают обе половины: раньше оно показало бы ошибку.
  if (appPending && UNITS.every((unit) => unit.silentPort === 0)) openAppOnce();
  checkHops();
}

// === Автозапуск ===

function schtasks(args) {
  // stderr не наследуем: «не удаётся найти файл» при снятии несуществующей
  // прежней задачи читалось как провал установки.
  return execFileSync(SCHTASKS, args, {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function taskArguments() {
  const vbs = join(ROOT, 'tools', 'keepalive-hidden.vbs');
  const script = join(ROOT, 'tools', 'keepalive.mjs');
  return `"${vbs}" "${process.execPath}" "${script}"`;
}

function taskAction() {
  return `"${WSCRIPT}" ${taskArguments()}`;
}

/**
 * Модуль автозапуска ядра (`platform/keepalive.ts`) — TypeScript. Node до 22.18 сам типы не
 * снимает: тогда команда перезапускается с `--experimental-strip-types` (режим сторожа модуль
 * не грузит, поэтому `keepalive-hidden.vbs` и юнит запускают его без флага).
 */
async function coreKeepalive() {
  try {
    return await import('../apps/core/src/platform/keepalive.ts');
  } catch (error) {
    if (process.execArgv.includes('--experimental-strip-types')) throw error;
    const again = spawnSync(
      process.execPath,
      ['--experimental-strip-types', '--no-warnings', ...process.argv.slice(1)],
      { stdio: 'inherit', windowsHide: true },
    );
    process.exit(again.status ?? 1);
  }
}

/**
 * Запись автозапуска сторожа. Windows: задача на вход ЭТОГО пользователя — `schtasks /sc ONLOGON`
 * без пользователя это «любой вход», его планировщик отдаёт только администратору; триггер со
 * своим UserId заводится без UAC, но только через XML. Нужна потому, что «Автозагрузку» Проводник
 * запускает последней и ждёт каждый ключ Run до 30 секунд: 23.10.2026 сторож поднялся через
 * 2 мин 44 с после входа. Вне Windows — юнит systemd / LaunchAgent, `node tools/keepalive.mjs`.
 */
function keepaliveSpec() {
  const script = join(ROOT, 'tools', 'keepalive.mjs');
  return WIN
    ? {
        name: TASK_LOGON,
        description: 'agentdeck keepalive: panel watchdog, started at logon',
        command: WSCRIPT,
        args: [join(ROOT, 'tools', 'keepalive-hidden.vbs'), process.execPath, script],
        cwd: ROOT,
      }
    : {
        name: UNIT_NAME,
        description: 'agentdeck keepalive: panel watchdog, started at logon',
        command: process.execPath,
        args: [script],
        cwd: ROOT,
      };
}

/** Ярлык в «Автозагрузке» текущего пользователя. */
function startupFile(name = `${BRAND_SLUG}-keepalive.vbs`) {
  const base = process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming');
  return join(base, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', name);
}

/** Снять автозапуск под прежним именем: иначе после переустановки сторожей два. */
function removeLegacyAutostart() {
  for (const name of LEGACY_TASKS) {
    try {
      schtasks(['/delete', '/tn', name, '/f']);
    } catch {
      // Задачи нет — цель уже достигнута.
    }
  }
  try {
    rmSync(startupFile(LEGACY_STARTUP_NAME), { force: true });
  } catch {
    // Ярлыка нет — тоже нормально.
  }
}

async function install({ app = false, dry = false } = {}) {
  const { installKeepalive, renderKeepalive } = await coreKeepalive();
  if (dry) {
    // Что будет заведено, без записи в ОС: путь записи и её текст.
    const os = { win32: 'win32', darwin: 'darwin' }[platform()] ?? 'linux';
    const user = process.env.USERDOMAIN
      ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}`
      : (process.env.USER ?? process.env.USERNAME ?? '');
    const file = renderKeepalive(keepaliveSpec(), os, { home: homedir(), user });
    console.log(`${file.path}\n${file.text}`);
    return;
  }
  const got = await installKeepalive(keepaliveSpec());
  if (!WIN) {
    for (const note of got.notes) console.log(`  примечание: ${note}`);
    if (!got.ok) {
      console.error(`\n✕ Автозапуск сторожа не заведён: ${got.reason}\n`);
      process.exit(1);
    }
    console.log(
      `\n✓ Сторож установлен: ${got.path}\n\n  Журнал:  ${LOG_PATH}\n  Снять:   pnpm keepalive:off\n`,
    );
    return;
  }
  const action = taskAction();
  removeLegacyAutostart();
  const logon = got.ok;

  // «Автозагрузка» — запасной вход: поздно, но без планировщика.
  const startup = startupFile();
  mkdirSync(dirname(startup), { recursive: true });
  // Строковый литерал VBScript: кавычка внутри удваивается, обратные слеши
  // не экранируются. JSON.stringify здесь давал \" и \\ — WSH падал с ошибкой
  // компиляции 800A0401 при каждом входе в систему (06.09.2026).
  const vbsString = (s) => `"${s.replace(/"/g, '""')}"`;
  writeFileSync(
    startup,
    `CreateObject("WScript.Shell").Run ${vbsString(action)}, 0, False\r\n`,
    'utf8',
  );

  // Вторая линия: задача раз в 5 минут поднимает САМ сторож, если тот умер
  // (упал, убит уборщиком, снят руками). Лишний экземпляр молча выходит по
  // pid-файлу, так что холостой запуск ничего не стоит и ничего не ломает.
  schtasks(['/create', '/tn', TASK_WATCH, '/tr', action, '/sc', 'MINUTE', '/mo', '5', '/f']);
  mkdirSync(STATE_DIR, { recursive: true });
  if (app) setOpenApp(STATE_DIR, true);
  schtasks(['/run', '/tn', TASK_WATCH]);

  console.log(`\n✓ Сторож установлен.

  ${TASK_LOGON}  — ${logon ? 'сторож сразу после входа в систему' : '✕ планировщик не дал завести, вход только через «Автозагрузку» (позже)'}
  Автозагрузка   ${startup}
  ${TASK_WATCH}  — подхват раз в 5 минут, если сторож умер
  Окно панели при старте Windows: ${openAppEnabled(STATE_DIR) ? 'да (снять: pnpm keepalive:app:off)' : 'нет (включить: pnpm keepalive:app)'}

  Журнал:  ${LOG_PATH}
  Статус:  pnpm keepalive:status
  Снять:   pnpm keepalive:off
`);
}

async function uninstall() {
  const { removeKeepalive } = await coreKeepalive();
  const removed = await removeKeepalive(WIN ? TASK_LOGON : UNIT_NAME);
  if (!removed.ok && !WIN) console.error(`  автозапуск не снят: ${removed.reason}`);
  if (WIN) {
    removeLegacyAutostart();
    setOpenApp(STATE_DIR, false);
  }
  for (const name of WIN ? [TASK_MAIN, TASK_WATCH] : []) {
    try {
      schtasks(['/delete', '/tn', name, '/f']);
    } catch {
      // Задачи нет — цель уже достигнута.
    }
  }
  try {
    if (WIN) rmSync(startupFile(), { force: true });
  } catch {
    // Ярлыка нет — тоже нормально.
  }
  try {
    const pid = Number(readFileSync(PID_PATH, 'utf8').trim());
    if (pid && pidAlive(pid)) {
      // Файл номера пишет сам живой сторож на старте: его время — момент, когда
      // номер точно был сторожем. Файл остался от упавшего, номер занял чужой —
      // дерево не снимается.
      if (WIN) killProcessTree(pid, { spawnedAt: statSync(PID_PATH).mtimeMs });
      else process.kill(pid, 'SIGTERM');
    }
  } catch {
    // Не запущен — тоже нормально.
  }
  console.log('\n✓ Задачи сняты, сторож остановлен. Сама панель продолжает работать.\n');
}

async function status() {
  const lines = [];
  for (const unit of UNITS) {
    const alive = await probe(unit.port);
    lines.push(
      `  ${unit.id.padEnd(7)} 127.0.0.1:${unit.port}  ${alive ? '✓ отвечает' : '✕ молчит'}`,
    );
  }
  // Шлюз показывается только включённым: строка «✕ молчит» о выключенном шлюзе
  // читалась бы как поломка. Держит его ядро — молчит он, смотреть надо ядро, не панель.
  const gateway = gatewayPort();
  if (gateway) {
    const alive = await probe(gateway);
    lines.push(`  шлюз    127.0.0.1:${gateway}  ${alive ? '✓ отвечает' : '✕ молчит'}`);
  }

  let watchdog = '✕ не запущен';
  try {
    const pid = Number(readFileSync(PID_PATH, 'utf8').trim());
    if (pid && pidAlive(pid)) watchdog = `✓ работает (pid ${pid})`;
  } catch {
    // Файла нет — сторож не запускался.
  }
  const app = openAppEnabled(STATE_DIR) ? '✓ открывается при старте Windows' : '— не открывается';
  console.log(
    `\n${lines.join('\n')}\n  сторож  ${watchdog}\n  окно    ${app}\n  журнал  ${LOG_PATH}\n`,
  );
}

// === Точка входа ===

const mode = process.argv[2] ?? '';
if (mode === '--install') {
  await install({ app: process.argv.includes('--app'), dry: process.argv.includes('--dry') });
} else if (mode === '--app-off') {
  setOpenApp(STATE_DIR, false);
  console.log(
    '\n✓ Окно панели при старте Windows больше не открывается. Сторож работает как прежде.\n',
  );
} else if (mode === '--uninstall' || mode === '--off') {
  await uninstall();
} else if (mode === '--status') {
  await status();
} else {
  mkdirSync(STATE_DIR, { recursive: true });
  try {
    const running = Number(readFileSync(PID_PATH, 'utf8').trim());
    if (running && running !== process.pid && pidAlive(running)) {
      // В журнал НЕ пишем: задача-подхват приходит каждые 5 минут, и штатный
      // «уже работает» за сутки утопил бы в себе историю перезапусков.
      process.stdout.write(`сторож уже работает (pid ${running}) — выхожу\n`);
      process.exit(0);
    }
  } catch {
    // Первый запуск.
  }
  writeFileSync(PID_PATH, String(process.pid));
  appPending =
    WIN &&
    openAppEnabled(STATE_DIR) &&
    !openedThisBoot(readMarker(STATE_DIR), bootTime(Date.now(), uptime()));

  log(`сторож поднялся, корень ${ROOT}`);
  watchStandHops();
  for (const unit of UNITS) {
    if (await probe(unit.port)) {
      unit.healthySince = Date.now();
      // Запоминаем владельца порта: своего процесса у такого стенда нет, и без
      // этого его остаток потом нечем будет погасить (см. `dropAdopted`).
      unit.adoptedPid = listenerPid(unit.port);
      unit.adoptedAt = Date.now();
      log(
        `${unit.id}: порт ${unit.port} уже занят${unit.adoptedPid ? ` (pid ${unit.adoptedPid})` : ''} — беру под наблюдение, не перезапускаю`,
      );
    } else {
      start(unit);
    }
  }
  // Стенд, взятый под наблюдение, уже слушает: его звенья — сразу, не через 20 с.
  checkHops();

  // Перезапуск половины асинхронен и может длиться дольше такта: следующий опрос не накладывается —
  // но и не ждёт вечно опроса, застрявшего на не вернувшемся `await` (F-436).
  let tickStartedAt;
  const timer = setInterval(() => {
    const startedAt = performance.now();
    if (!shouldStartTick(tickStartedAt, startedAt, TICK_STUCK_MS)) return;
    if (tickStartedAt !== undefined)
      log('опрос идёт дольше предела — считаю потерянным, начинаю новый');
    tickStartedAt = startedAt;
    void tick().finally(() => {
      if (tickStartedAt === startedAt) tickStartedAt = undefined;
    });
  }, PROBE_MS);

  const shutdown = () => {
    clearInterval(timer);
    hops?.stop();
    for (const unit of UNITS) stop(unit);
    try {
      rmSync(PID_PATH, { force: true });
    } catch {
      // Файл уже убран.
    }
    log('сторож остановлен');
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
