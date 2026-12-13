/**
 * Перезапуск половины стенда сторожем: чистая часть, которую можно проверить без запуска самого сторожа
 * (`keepalive.mjs` — скрипт с побочными эффектами при загрузке).
 *
 * Сторож гасит ТОЛЬКО то, что запустил сам. Остаток прежнего запуска (потомок, переживший вышедшую
 * обёртку `pnpm`/`cmd`) держит порт и валит замену «порт занят» — его добивают; а слушатель порта,
 * которого поднял человек руками, трогать нельзя (F-128). Своё доказывает не «у половины был дочерний
 * процесс», а снимок дерева запуска: `known` (`pid → created`), записанный, пока дерево было живо
 * (`ownTreeOf`). Слушатель — остаток, только если план `planLeftoverKill` (то же правило, что у
 * наблюдения за деревом в сервере) включает его в потомки записанного: номер без совпадения времени
 * создания, процесс старше запуска и чужое дерево в план не попадают.
 */
import { planLeftoverKill, planTreeKill } from '../apps/server/src/lib/kill-tree.mjs';

/** `pid → created` всего дерева `rootPid` в снимке `table`; пусто, если корня в снимке нет. */
export function ownTreeOf(table, rootPid) {
  const { pids } = planTreeKill(table, rootPid);
  const created = new Map(table.map((row) => [row.pid, row.created]));
  return new Map(pids.map((pid) => [pid, created.get(pid)]));
}

/** Слушатель `pid` — потомок записанного запуска (или он сам) и жив с тем же временем создания. */
export function isOwnLeftover(table, known, pid) {
  if (!known || known.size === 0 || !table) return false;
  return planLeftoverKill(table, known).includes(pid);
}

/**
 * Перезапуск одной половины. Всё внешнее — в `deps` (часы, журнал, снимок, снятие, запуск), чтобы тест
 * прошёл ту же последовательность без процессов: слушатель порта и дерево записываются, ПОКА свой
 * процесс жив; остаток добивается, если у половины есть записанный запуск — а не по тому, что обёртка
 * ещё не вышла: её выход обнуляет `unit.child`, и внук, державший порт, оставался (F-447). Взятая под
 * наблюдение чужая половина записанного запуска не имеет — её слушатель не трогается.
 * Возврат — `true`, если перезапуск состоялся; `false` — рано, действует пауза после прошлого.
 *
 * Асинхронна (F-160, F-367): снимок процессов и снятие дерева ждут PowerShell до 15 с, а терпеливые — до
 * 75 с; синхронно это держало сторожа глухим к таймерам и Ctrl+C. Зависимости могут вернуть обещание —
 * замена стартует только после того, как всё прежнее снято.
 */
export async function restartHalf(unit, deps) {
  const wait = unit.backoffMs ?? deps.backoffMin;
  // Пауза, ушедшая в будущее дальше потолка, — след отката часов, а не настоящая пауза: иначе мёртвая
  // половина не перезапускалась бы на весь откат (F-157). Сторож считает паузу монотонными часами,
  // эта защита держит и подставленные настенные.
  if (unit.nextStartAt && unit.nextStartAt - deps.now() > deps.backoffMax) unit.nextStartAt = 0;
  if (unit.nextStartAt && deps.now() < unit.nextStartAt) return false;
  const port = unit.silentPort || unit.port;
  deps.log(`${unit.id}: порт ${port}${port === unit.port ? '' : ' (шлюз)'} молчит — перезапуск`);
  // Молчит шлюз — порт половины ещё слушает прежний процесс: его pid звеном не считается.
  const stalePid = deps.listenerPid(unit.port);
  await deps.recordTree(unit);
  await deps.stop(unit, { patient: true });
  await deps.dropAdopted(unit);
  if (unit.known?.size) await deps.dropStaleListener(unit);
  deps.start(unit, stalePid);
  unit.backoffMs = Math.min(wait * 2, deps.backoffMax);
  unit.nextStartAt = deps.now() + wait;
  return true;
}

/**
 * Начало нового запуска половины: всё, что относится к прежнему запуску, сбрасывается. Запись дерева
 * прежнего запуска к новому не относится — иначе слушатель, поднятый человеком на порту нового, мог бы
 * сойти за «остаток» по старой записи; новая заполнится на первом ответе.
 */
export function beginLaunch(unit, startedAt) {
  unit.known = new Map();
  unit.startedAt = startedAt;
  unit.failures = 0;
  unit.answered = false;
  unit.stderrLines = 0;
}

/**
 * Первый ответ порта нового запуска: дерево уже поднялось — записать его, пока обёртка жива. Пока
 * запись пуста (снимок не пришёл: холодная загрузка, PowerShell дольше предела), ту же попытку
 * повторяет каждый следующий здоровый опрос, пока обёртка жива (F-158): выйди она после неудачного
 * первого снимка с пустой записью, остаток на порту нечем было бы доказать своим.
 */
export async function recordOnAnswer(unit, recordTree) {
  if (unit.child && (!unit.answered || !unit.known?.size)) await recordTree(unit);
  unit.answered = true;
}

/**
 * Остановка половины. Пока асинхронное снятие идёт, процесс остаётся виден как `unit.stopping`:
 * `unit.child` обнуляется до ожидания, а выход сторожа (Ctrl+C) снимает синхронно — без этого
 * Ctrl+C посреди перезапуска оставлял прежнее дерево живым и порт занятым (F-105).
 */
export async function stopUnitAsync(unit, killAsync, options) {
  const child = unit.child;
  unit.child = null;
  if (!child) return;
  unit.stopping = child;
  try {
    await killAsync(child, options);
  } finally {
    if (unit.stopping === child) unit.stopping = null;
  }
}

/** Синхронное снятие своих процессов половины — и живого, и того, что уже снимается асинхронно. */
export function stopUnitSync(unit, kill, options) {
  const children = new Set([unit.child, unit.stopping].filter(Boolean));
  unit.child = null;
  unit.stopping = null;
  for (const child of children) kill(child, options);
}

/**
 * Слушатель порта половины после снятия её дерева. Свободен — ничего; занят — снимается ТОЛЬКО остаток
 * НАШЕГО запуска: тот, кого называет запись `unit.known` (`isOwnLeftover`). Нет снимка процессов или
 * слушатель чужой (поднят человеком руками, пока обёртка вышла, F-128, F-447) — не трогаем. Снятие
 * получает момент сверки: номер, занятый позже, чужой (F-435). `deps` — слушатель порта, живость номера,
 * снимок процессов, журнал, снятие, настенные часы (`wallNow`), собственный номер.
 */
export async function dropStaleListener(unit, deps) {
  const pid = deps.listenerPid(unit.port);
  if (!pid || pid === deps.selfPid || !deps.pidAlive(pid)) return;
  // Настенные часы: время создания процесса в снимке — тоже настенное.
  const verifiedAt = deps.wallNow();
  const table = await deps.readTable();
  if (!table) {
    deps.log(
      `${unit.id}: порт ${unit.port} занят (pid ${pid}), снимок процессов не получен — не трогаю`,
    );
    return;
  }
  if (!isOwnLeftover(table, unit.known, pid)) {
    deps.log(`${unit.id}: порт ${unit.port} держит чужой процесс (pid ${pid}) — не трогаю`);
    return;
  }
  deps.log(`${unit.id}: порт ${unit.port} держит остаток прежнего запуска (pid ${pid}) — добиваю`);
  await deps.killTree(pid, verifiedAt);
}

/**
 * Можно ли начинать опрос. Прежний ещё идёт — нельзя (перезапуск асинхронен и дольше такта), но
 * зависший `await` (снимок процессов с удержанной трубой, снятие, которое не вернулось) не должен
 * навсегда остановить опросы и звенья (F-436): опрос, идущий дольше `stuckMs`, считается потерянным.
 */
export function shouldStartTick(tickStartedAt, now, stuckMs) {
  return tickStartedAt === undefined || now - tickStartedAt > stuckMs;
}
