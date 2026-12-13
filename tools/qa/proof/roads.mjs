/**
 * Дороги входа прогона доказательства (этап 13, P3): как задача библиотеки попадает в ядро стенда.
 * Ход — через API ядра, который панель проксирует (`/v1/estimate`, `/v1/board/entries`), с
 * доказательством человека (номер страницы); клики формы запуска и доски сняты своими проверками
 * (check-core-launch, check-core-board) — здесь судится работа ядра над задачей, а не форма.
 *
 * Подготовка стенда (маршрут-заглушка и модель сухого прогона, остановка) идёт теми же командами,
 * но их `cmdId` копятся в `client.setup`: числа прогона вмешательством человека их не считают.
 */
import { createHash } from 'node:crypto';
import { coreDirect, uuidv7 } from '../core-scenario-stand.mjs';
import { wait } from '../throwaway-stand.mjs';
import { SOLO_PIN, SOLO_PRESET, SOLO_REF } from './solo.mjs';
import { FORGE_REMOTE_PATH, pushMrBranch, ROUTE } from './stand.mjs';

/** Дороги первой волны (план P3 §roads). */
export const ROADS_V1 = new Set(['launch', 'backend-launch', 'queue', 'plan']);
/** Все дороги харнесса: первая волна + group / inbox / review-link. */
export const ROADS = new Set([...ROADS_V1, 'group', 'inbox', 'review-link']);
/** Дороги через запись доски: остановку несёт запись (или умолчание доски), не команда. */
const BOARD_ROADS = new Set(['queue', 'group', 'inbox']);
/** Дорогам, которым нужен трекер стенда. */
export const TRACKER_ROADS = new Set(['group', 'inbox']);

/** Клиент ядра стенда: прямые вызовы, команды с доказательством и учёт команд подготовки. */
export function coreClient(stand) {
  // Адрес ядра перечитывается на каждый вызов: ядро стенда могли снять и поднять заново
  // (вмешательство P9), а новый процесс слушает другой порт.
  const core = () => coreDirect(stand);
  const direct = (...args) => core().direct(...args);
  const proof = () => core().proof();
  const setup = [];
  const command = async (taskId, kind, fields, { asSetup = false } = {}) => {
    const cmdId = uuidv7();
    if (asSetup) setup.push(cmdId);
    const got = await direct('POST', '/v1/commands', {
      cmdId,
      kind,
      target: { taskId },
      fields,
      proof: await proof(),
    });
    return { ...got, cmdId, applied: got.status === 200 && got.body?.status === 'applied' };
  };
  return { ...core(), direct, proof, command, setup };
}

/**
 * Поля оценки — те, что шлёт форма запуска панели. `solo` не пресет, а сценарий библиотеки дома ядра:
 * оценка принимает его ссылкой `{id, version}`, файл кладёт засев стенда (`solo.mjs`).
 */
export function launchFields(prepared, preset) {
  return {
    title: prepared.title,
    request: prepared.prompt,
    repos: [{ path: prepared.repoDir, baseRef: null }],
    scenario: preset === SOLO_PRESET ? { ...SOLO_REF } : { preset },
    launchPolicy: 'confirm',
    ciWait: false,
    lang: 'ru',
  };
}

async function viaEstimate(client, fields) {
  const got = await client.direct('POST', '/v1/estimate', {
    cmdId: uuidv7(),
    fields,
    proof: await client.proof(),
  });
  const taskId = got.body?.taskId;
  if (!taskId) throw new Error(`оценка не создала задачу: ${got.status} ${got.text.slice(0, 800)}`);
  return taskId;
}

/** «В очередь» формы запуска: запись доски со своей остановкой, задача — когда доска её стартует. */
async function viaQueue(client, prepared, preset, fields) {
  const got = await client.direct('POST', '/v1/board/entries', {
    cmdId: uuidv7(),
    to: 'queue',
    entries: [
      {
        stop: prepared.stop,
        preset,
        source: { kind: 'manual', title: prepared.title },
        launch: { kind: 'fields', fields },
      },
    ],
    proof: await client.proof(),
  });
  const entryId = got.body?.created?.[0];
  if (got.status !== 200 || !entryId)
    throw new Error(`запись доски не принята: ${got.status} ${got.text.slice(0, 800)}`);
  for (let i = 0; i < 300; i++) {
    const board = (await client.direct('GET', '/v1/board')).body;
    const entry = (board?.entries ?? []).find((e) => e.entryId === entryId);
    if (entry?.taskId) return entry.taskId;
    if (entry?.state === 'inbox' && entry.reason)
      throw new Error(`запись вернулась во «Входящие»: ${entry.reason}`);
    await wait(1000);
  }
  throw new Error(`доска не стартовала запись ${entryId} за 300 с`);
}

/** Запись доски по id, когда у неё появится задача (старт доской); вернулась во «Входящие» — отказ. */
async function startedEntry(client, find, what, seconds = 300) {
  let last = null;
  for (let i = 0; i < seconds; i++) {
    const board = (await client.direct('GET', '/v1/board')).body;
    const entry = (board?.entries ?? []).find(find);
    last = entry ?? last;
    if (entry?.taskId) return { entry, board };
    if (entry?.state === 'inbox' && entry.reason)
      throw new Error(`${what}: запись вернулась во «Входящие»: ${entry.reason}`);
    await wait(1000);
  }
  throw new Error(`${what}: доска не стартовала запись за ${seconds} с (${JSON.stringify(last)})`);
}

/**
 * Отпечаток источника — тот же канонический порядок полей, что у формы запуска
 * (`features/CoreLaunch/model/launchSource.ts` `sourceDigest`) и снимка трекера на сервере.
 */
export function sourceDigest(source) {
  const canonical = JSON.stringify([
    source.kind,
    source.key ?? null,
    source.title ?? null,
    source.body,
    source.fields ?? null,
    source.acceptance ?? null,
    source.links ?? null,
  ]);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Пункт группы из снимка тикета, который прочитала панель (`/api/core-intake/tracker-snapshot`):
 * вид `group-item` (так форма шлёт пункты «группой»), ключ и ссылка тикета, заголовок «ключ:
 * название», тело — описание тикета. Отпечаток — заново: вид в нём участвует.
 */
export function groupItemOf(snapshot, fetchedAt) {
  const item = {
    kind: 'group-item',
    key: snapshot.key,
    title: `${snapshot.key}: ${snapshot.title ?? ''}`.slice(0, 300),
    body: snapshot.body,
    ...(snapshot.acceptance ? { acceptance: snapshot.acceptance } : {}),
    ...(snapshot.links ? { links: snapshot.links } : {}),
  };
  return { ...item, fetchedAt, digest: sourceDigest(item) };
}

/**
 * Группа тикетов (дорога `group`): панель читает каждый тикет группы у заглушки трекера, форма кладёт
 * их «группой» ОДНОЙ записью в очередь (`QueueRow`), доска стартует задачу на пункт под общим
 * `groupId`. Судимая задача — пункт тикета задачи библиотеки; остальные идут рядом, как у человека.
 */
async function viaGroup({ client, stand, prepared, preset }) {
  const items = [];
  for (const t of prepared.groupTickets) {
    const got = await stand.api(
      `/core-intake/tracker-snapshot?key=${encodeURIComponent(t.ticket)}`,
    );
    if (got.status !== 200 || got.body?.kind !== 'tracker')
      throw new Error(
        `снимок ${t.ticket} не прочитан панелью: ${got.status} ${got.text.slice(0, 400)}`,
      );
    items.push(groupItemOf(got.body, Date.now()));
  }
  const title = `Группа ${prepared.group.id}: ${prepared.groupTickets.map((t) => t.ticket).join(', ')}`;
  const fields = {
    ...launchFields(prepared, preset),
    title,
    request: items.map((i) => i.body).join('\n\n'),
    sources: items,
  };
  const got = await client.direct('POST', '/v1/board/entries', {
    cmdId: uuidv7(),
    to: 'queue',
    entries: [
      {
        stop: prepared.stop,
        preset,
        source: { kind: 'manual', title },
        launch: { kind: 'fields', fields },
      },
    ],
    proof: await client.proof(),
  });
  const entryId = got.body?.created?.[0];
  if (got.status !== 200 || !entryId)
    throw new Error(`запись группы не принята: ${got.status} ${got.text.slice(0, 800)}`);
  await startedEntry(client, (e) => e.entryId === entryId, 'группа');
  // Карточки пунктов приходят по одной: ждём все N под записью группы.
  let cards = [];
  for (let i = 0; i < 120; i++) {
    const board = (await client.direct('GET', '/v1/board')).body;
    cards = (board?.cards ?? []).filter((c) => c.kind === 'task' && c.entryId === entryId);
    if (cards.length >= items.length) break;
    await wait(1000);
  }
  const own = cards.find((c) => String(c.title).includes(prepared.group.ticket));
  if (!own?.taskId)
    throw new Error(
      `пункт ${prepared.group.ticket} не найден среди карточек группы: ${JSON.stringify(cards.map((c) => c.title))}`,
    );
  return {
    taskId: own.taskId,
    taskIds: cards.map((c) => c.taskId),
    facts: {
      entryId,
      items: items.length,
      tasks: cards.map((c) => ({ taskId: c.taskId, title: c.title, groupId: c.groupId ?? null })),
    },
  };
}

/** Источник входящих стенда: Jira панели, метка `agentdeck`, проект PROJ → репозиторий задачи. */
export const INBOX_SOURCE_ID = 'proof-jira';
export const INBOX_LABEL = 'agentdeck';

/**
 * Помеченный тикет (дорога `inbox`): человек включает источник входящих с «Сам в очередь» записью
 * раздела `inbox` (`set-config`, окно источников), опрос ядра читает тикет у заглушки трекера, кладёт
 * запись и сам ставит её в очередь, доска стартует задачу. Ни один ход после записи настройки —
 * не ход харнесса.
 */
async function viaInbox({ client, prepared }) {
  const view = (await client.direct('GET', '/v1/config')).body;
  if (!view?.doc)
    throw new Error(`настройка ядра не прочитана: ${JSON.stringify(view).slice(0, 400)}`);
  const inbox = {
    pollMs: 60_000,
    sources: [
      {
        id: INBOX_SOURCE_ID,
        enabled: true,
        system: 'jira',
        repos: { [prepared.ticket.replace(/-\d+$/, '')]: prepared.repoDir },
        autoQueue: true,
        jira: { labels: [INBOX_LABEL], assignedToMe: false },
      },
    ],
  };
  const saved = await client.direct('POST', '/v1/config', {
    cmdId: uuidv7(),
    doc: { ...view.doc, inbox },
    baseDigest: view.digest,
    proof: await client.proof(),
  });
  if (saved.status !== 200)
    throw new Error(`раздел inbox не записан: ${saved.status} ${saved.text.slice(0, 600)}`);
  const { entry } = await startedEntry(
    client,
    (e) => e.source?.kind === 'tracker' && e.source?.key === prepared.ticket,
    `входящие ${prepared.ticket}`,
    240,
  );
  return {
    taskId: entry.taskId,
    taskIds: [entry.taskId],
    facts: { entryId: entry.entryId, source: entry.source, preset: entry.preset, entry },
  };
}

/**
 * MR коллеги на ревью (дорога `review-link`): ветка с `mr.patch` в `origin`, MR открыт на заглушке
 * форжа учёткой `reviewer` с человеком (`publisher`) в ревьюерах; человек вставляет ссылку в форму
 * «Ревью MR по ссылке» (`POST /v1/review-link`, строгое доказательство человека).
 */
async function viaReviewLink({ client, prepared, extras }) {
  const { forge, bare, workDir } = extras;
  const { mr } = prepared;
  pushMrBranch({
    bare,
    workDir,
    baseBranch: prepared.baseBranch,
    branch: mr.sourceBranch,
    patchFile: mr.patchFile,
    title: mr.title,
  });
  forge.syncPushes('reviewer');
  forge.act('reviewer', {
    type: 'mr-open',
    sourceBranch: mr.sourceBranch,
    targetBranch: prepared.baseBranch,
    title: mr.title,
    body: mr.description,
    reviewers: ['publisher'],
  });
  const opened = forge.state().mrs.find((m) => m.sourceBranch === mr.sourceBranch);
  if (!opened) throw new Error(`MR ${mr.sourceBranch} не открыт на заглушке форжа`);
  const url = `${forge.url}/${FORGE_REMOTE_PATH.replace(/\.git$/, '')}/-/merge_requests/${opened.iid}`;
  const got = await client.direct('POST', '/v1/review-link', {
    cmdId: uuidv7(),
    fields: { url, repo: prepared.repoDir, lang: 'ru' },
    proof: await client.proof(),
  });
  const taskId = got.body?.taskId;
  if (!taskId)
    throw new Error(`ревью по ссылке не создало задачу: ${got.status} ${got.text.slice(0, 800)}`);
  return { taskId, taskIds: [taskId], facts: { mrUrl: url, mrIid: opened.iid } };
}

/**
 * Ставит задачу дорогой `road`; возвращает `{ taskId, taskIds, facts }` — судимую задачу, все задачи
 * дороги (у группы — по пункту) и факты дороги для вердикта. Сухой прогон сразу уводит каждую
 * задачу дороги на маршрут-заглушку `stub:proof` с моделью `stub-model` (первый сеанс до этого
 * ловит заглушка CLI стенда — см. stand.mjs); остановка — командой, у записей доски — самой записью.
 * `extras` — стенд прогона (`stand`, `forge`, `bare`, `workDir`) для дорог, которым нужен не только
 * клиент ядра.
 */
/**
 * Маршрут и модель, на которые подготовка уводит каждую задачу дороги: плечо своей модели (P11) —
 * `local:own` с моделью плеча; сухой прогон — маршрут-заглушка; настоящий вход CLI — ничего.
 *
 * `dryRoute: 'cli'` (сухая пара, `--dry-cli-route`) — ни маршрута, ни модели: задача идёт входом
 * самого CLI, как настоящая, а CLI стенда говорит с заглушкой модели (`ANTHROPIC_BASE_URL` в его
 * доме, stand.mjs). Суд маршрута тогда тот же, что в настоящем прогоне: модель CLI по умолчанию, и
 * механика понижается. На маршруте-заглушке так нельзя: ему нужна модель в адресе (`modelRequired`
 * ядра), а `set-model` задачи — выбор человека, при нём понижения нет вовсе.
 */
export function taskRouteOf({ dry, local = null, dryRoute = 'stub' }) {
  if (local)
    return {
      allowedRoutes: [
        { adapter: 'claude', route: { kind: 'local', id: 'local:own' }, modelPattern: '*' },
      ],
      model: local.modelId,
    };
  if (dry && dryRoute !== 'cli')
    return {
      allowedRoutes: [
        { adapter: 'claude', route: { kind: 'stub', id: `stub:${ROUTE}` }, modelPattern: '*' },
      ],
      model: 'stub-model',
    };
  return null;
}

export async function enter({
  road,
  client,
  prepared,
  preset,
  dry,
  local = null,
  dryRoute = 'stub',
  extras = {},
}) {
  if (!ROADS.has(road)) throw new Error(`дорога ${road} харнессу неизвестна`);
  const fields = launchFields(prepared, preset);
  let entered;
  if (road === 'group') entered = await viaGroup({ client, stand: extras.stand, prepared, preset });
  else if (road === 'inbox') entered = await viaInbox({ client, prepared });
  else if (road === 'review-link') entered = await viaReviewLink({ client, prepared, extras });
  else {
    const taskId =
      road === 'queue'
        ? await viaQueue(client, prepared, preset, fields)
        : await viaEstimate(client, fields);
    entered = { taskId, taskIds: [taskId], facts: {} };
  }
  const setupCmd = async (taskId, kind, f) => {
    const got = await client.command(taskId, kind, f, { asSetup: true });
    if (!got.applied)
      throw new Error(`подготовка ${kind}: ${got.status} ${got.text.slice(0, 600)}`);
  };
  const taskRoute = taskRouteOf({ dry, local, dryRoute });
  for (const taskId of entered.taskIds) {
    if (taskRoute) {
      await setupCmd(taskId, 'set-route', {
        scope: 'task',
        scopeId: taskId,
        allowedRoutes: taskRoute.allowedRoutes,
      });
      await setupCmd(taskId, 'set-model', {
        scope: 'task',
        scopeId: taskId,
        model: taskRoute.model,
        effort: null,
        timing: 'now',
      });
    }
    // Один агент (P7): маршрут не подменён (настоящий вход CLI) — модель и усилие задаёт выбор человека
    // на задаче: Opus на `high`, как шли единицы эталона. Команда подготовки — не вмешательство.
    if (preset === SOLO_PRESET && !taskRoute)
      await setupCmd(taskId, 'set-model', {
        scope: 'task',
        scopeId: taskId,
        model: SOLO_PIN.model,
        effort: SOLO_PIN.effort,
        timing: 'now',
      });
    // Ревью по ссылке: MR уже есть (ядро пишет его `publish.mr` при открытии), остановка — у самого
    // сценария; `set-stop` после `publish.mr` ядро честно отклоняет.
    if (!BOARD_ROADS.has(road) && road !== 'review-link')
      await setupCmd(taskId, 'set-stop', { stop: prepared.stop });
  }
  return entered;
}
