/**
 * Входящие на триста карточек для проверок и кадров фильтра доски (`check-core-inbox-filter.mjs`,
 * справка `core-inbox-filter.mjs`, пара «до/после» журнала изменений). Детерминированный набор,
 * повторяющий распределение настоящих входящих, но без единого настоящего имени, ключа или
 * текста: ключи `PROJ-`/`OPS-`/`DOC-`, адреса `tracker.example.com`, люди выдуманы.
 *
 * Распределение (сверено с настоящими входящими, только счёт): 297 тикетов Jira (267/26/4 по
 * проектам) и 3 MR на ревью; служебная метка прогона на 68 % записей, остальные метки — на
 * единицах-десятках; статусы, приоритеты и типы в тех же долях; три исполнителя и ровно две
 * неназначенные записи; причина «нет папки репозитория» почти у всех, у двадцати — с пометкой
 * «тикет изменён».
 *
 * `beforeDoc()` — доска, какой ядро отдаёт до блока свойств тикета (`ticket` нет);
 * `afterDoc(lang)` — та же доска с блоком. Оба — `{ config, board: { cards } }`; `lang: 'en'` —
 * английские заголовки, люди и значения тикета для английских кадров справки (по умолчанию `ru`);
 * `installInboxFacts(page, doc)` ставит их подменой поверх `installCoreInboxStub`.
 */
import { BOARD_IDS, boardCards } from './check-core-board.mjs';
import { installCoreInboxStub } from './check-core-inbox.mjs';

/** Служебная метка прогона: на 68 % записей, прячется правилом «есть почти на всех». */
export const SERVICE_LABEL = 'regress-run-07';
export const PEOPLE = Object.freeze(['Анна Петрова', 'Иван Смирнов', 'Олег Ким']);
export const AUTHORS = Object.freeze(['Мария Орлова', 'Дмитрий Лебедев', 'Анна Петрова']);
/** Индексы тикетов без исполнителя — ровно два. */
export const UNASSIGNED = Object.freeze([41, 173]);
export const INBOX_TOTAL = 300;
export const CHANGED_TOTAL = 20;

const AT = Date.UTC(2026, 10, 10, 9, 0, 0);
const JIRA_SOURCE = 'jira';
const GITLAB_SOURCE = 'gitlab';
const NO_REPO = 'no local repository for ';
const CHANGED = 'ticket changed at the source: snapshot refreshed';

/** Редкие метки и на скольких записях каждая (как у настоящих — единицы-десятки). */
const RARE_LABELS = [
  ['frontend', 15],
  ['front', 12],
  ['chat-ui', 8],
  ['found-in-review', 7],
  ['admin-ui', 6],
  ['stage-5', 5],
  ['i18n', 4],
  ['tech-debt', 4],
  ['flaky', 3],
  ['tests', 2],
  ['backend', 2],
  ['devops', 1],
];

const STATUSES = [
  ['Review', 38],
  ['В работе', 35],
  ['Backlog', 23],
  ['Selected', 4],
];
const PRIORITIES = [
  ['Medium', 71],
  ['Low', 18],
  ['High', 11],
];

const SUBJECTS = [
  'Кнопка сохранения не реагирует',
  'Список заказов грузится дважды',
  'Фильтр по дате сбрасывается',
  'Окно входа съезжает на узком экране',
  'Перевод подсказки не совпадает',
  'Экспорт отчёта обрывается',
  'Счётчик уведомлений не обновляется',
  'Поиск не находит по номеру',
  'Таблица теряет сортировку',
  'Неверный формат суммы',
  'Чат не прокручивается вниз',
  'Права администратора не применяются',
];

/** Английские значения для кадров справки на `en`: те же доли, другие слова. */
const EN = {
  subjects: [
    'The save button does not respond',
    'The order list loads twice',
    'The date filter resets',
    'The login window shifts on a narrow screen',
    'The tooltip translation does not match',
    'The report export stops halfway',
    'The notification counter does not update',
    'Search does not find by number',
    'The table loses its sorting',
    'Wrong amount format',
    'The chat does not scroll down',
    'Admin rights are not applied',
  ],
  people: ['Anna Peters', 'Ivan Smith', 'Oleg Kim'],
  authors: ['Maria Orlova', 'Dmitry Lebedev', 'Anna Peters'],
  values: { Задача: 'Task', Ошибка: 'Bug', 'В работе': 'In progress', Платежи: 'Payments' },
  review: 'Review: ',
};
const RU = { subjects: SUBJECTS, people: PEOPLE, authors: AUTHORS, values: {}, review: 'Ревью: ' };
const words = (lang) => (lang === 'en' ? EN : RU);
const say = (w, value) => w.values[value] ?? value;

/** Значение по доле: индекс → строка таблицы долей (сумма долей — 100). */
function byShare(table, n) {
  const at = (n * 37) % 100;
  let edge = 0;
  for (const [value, share] of table) {
    edge += share;
    if (at < edge) return value;
  }
  return table[table.length - 1][0];
}

/** Детерминированный uuidv7-образный id записи: сотни карточек — без случайности. */
function entryId(n) {
  return `01930000-0000-7000-8000-${String(n + 1000).padStart(12, '0')}`;
}

function keyOf(n) {
  if (n < 267) return `PROJ-${1200 + n}`;
  if (n < 293) return `OPS-${300 + n - 267}`;
  return `DOC-${40 + n - 293}`;
}

/** Метки тикета `n`: служебная по доле, редкие — по своим счётчикам на разнесённых индексах. */
function labelsOf(n) {
  const out = [];
  if ((n * 31) % 100 < 68) out.push(SERVICE_LABEL);
  RARE_LABELS.forEach(([label, count], i) => {
    const step = Math.floor(297 / count);
    const offset = (i * 7) % step;
    if (n % step === offset && Math.floor(n / step) < count) out.push(label);
  });
  return out;
}

function jiraCard(n, withTicket, w) {
  const key = keyOf(n);
  const project = key.split('-')[0];
  const title = `${w.subjects[n % w.subjects.length]} (${key})`;
  const labels = labelsOf(n);
  const bug = n % 13 !== 5;
  const noRepo = `${NO_REPO}${project}: add it to repos of inbox source ${JIRA_SOURCE}`;
  const reason = n % 15 === 7 && n < 15 * CHANGED_TOTAL ? `${CHANGED}; ${noRepo}` : noRepo;
  const assignees = UNASSIGNED.includes(n) ? [] : [w.people[n % w.people.length]];
  const ticket = {
    assignees,
    author: w.authors[(n * 5) % w.authors.length],
    labels,
    components: n % 37 === 3 ? [say(w, 'Платежи')] : [],
    status: say(w, byShare(STATUSES, n)),
    priority: byShare(PRIORITIES, n * 3 + 1),
    type: say(w, bug ? 'Ошибка' : 'Задача'),
  };
  return {
    kind: 'entry',
    id: entryId(n),
    entryId: entryId(n),
    column: 'inbox',
    title,
    state: 'inbox',
    stop: 'mr',
    preset: bug ? 'bug-fix' : 'tracker-ticket',
    source: {
      kind: 'tracker',
      system: JIRA_SOURCE,
      key,
      url: `https://tracker.example.com/browse/${key}`,
      title,
    },
    rank: n + 1,
    waiting: false,
    questions: 0,
    takeover: null,
    reason,
    moves: ['queue', 'work', 'rejected', 'inbox', 'set-preset', 'merge', 'group'],
    createdAt: AT + n * 60_000,
    ...(withTicket ? { ticket } : {}),
  };
}

function mrCard(i, withTicket, w) {
  const n = 297 + i;
  const key = `group/app!${51 + i}`;
  const title = `${w.review}${w.subjects[(i * 5) % w.subjects.length].toLowerCase()}`;
  return {
    kind: 'entry',
    id: entryId(n),
    entryId: entryId(n),
    column: 'inbox',
    title,
    state: 'inbox',
    stop: 'mr',
    preset: 'review-link',
    source: {
      kind: 'forge',
      system: GITLAB_SOURCE,
      key,
      url: `https://forge.example.com/group/app/-/merge_requests/${51 + i}`,
      title,
    },
    rank: n + 1,
    waiting: false,
    questions: 0,
    takeover: null,
    reason: `${NO_REPO}group/app: add it to repos of inbox source ${GITLAB_SOURCE}`,
    moves: ['queue', 'work', 'rejected', 'inbox', 'set-preset', 'merge', 'group'],
    createdAt: AT + n * 60_000,
    ...(withTicket
      ? {
          ticket: {
            assignees: [w.people[i % w.people.length]],
            author: w.authors[(i + 1) % w.authors.length],
            labels: i === 0 ? ['frontend'] : [],
            components: [],
          },
        }
      : {}),
  };
}

/** Настройка ядра: как у настоящей — Jira «только мои» без меток, GitLab ревью и задачи. */
function configDoc() {
  return {
    v: 1,
    inbox: {
      pollMs: 300_000,
      commentBack: false,
      sources: [
        {
          id: JIRA_SOURCE,
          system: 'jira',
          enabled: true,
          repos: {},
          jira: { labels: [], assignedToMe: true },
        },
        {
          id: GITLAB_SOURCE,
          system: 'gitlab',
          enabled: true,
          repos: {},
          gitlab: {
            issues: { labels: [], assignedToMe: true },
            reviewerMrs: true,
            ownMrsWithThreads: false,
          },
        },
      ],
    },
  };
}

/**
 * Задача «Починить парсер» выросла из тикета Jira: ядро оставляет на её карточке источник и блок
 * свойств (исполнитель, автор, тип) — плитка начатой задачи показывает их.
 */
function startedFromTicket(cards) {
  return cards.map((c) =>
    c.id === BOARD_IDS.work
      ? {
          ...c,
          source: {
            kind: 'tracker',
            system: JIRA_SOURCE,
            key: 'PROJ-3',
            url: 'https://tracker.example.com/browse/PROJ-3',
            title: c.title,
          },
          ticket: {
            assignees: ['Мария Ёлкина'],
            author: 'Анна Петрова',
            labels: ['parser', 'sprint-42'],
            components: [],
            type: 'Bug',
          },
        }
      : c,
  );
}

function doc(withTicket, lang = 'ru') {
  const w = words(lang);
  const inbox = [
    ...Array.from({ length: 297 }, (_, n) => jiraCard(n, withTicket, w)),
    ...Array.from({ length: 3 }, (_, i) => mrCard(i, withTicket, w)),
  ];
  // Остальные колонки — из набора доски: по ним видно, что фильтр трогает только «Входящие».
  const rest = startedFromTicket(boardCards().filter((c) => c.id !== BOARD_IDS.inbox));
  return { config: configDoc(), board: { cards: [...inbox, ...rest] } };
}

export const beforeDoc = () => doc(false);
export const afterDoc = (lang = 'ru') => doc(true, lang);

/**
 * Смешанные «Входящие» в масштабе настоящих (по умолчанию 870): Jira `PROJ` и `OPS` (типы Bug,
 * Story, Task), задачи GitLab `group/app` (тип из `issue_type`: issue/incident; ошибка по метке —
 * пресет `bug-fix` без типа), MR на ревью `group/app!N`. Люди и тексты выдуманы, адреса
 * `tracker.example.com`/`forge.example.com`. Детерминирован: `n % 10` решает вид записи.
 */
export const MIXED_TOTAL = 870;
const GL_SUBJECTS = SUBJECTS.slice(0, 6);

function mixedCard(n, w) {
  const slot = n % 10;
  const base = {
    kind: 'entry',
    id: entryId(n + 5000),
    entryId: entryId(n + 5000),
    column: 'inbox',
    state: 'inbox',
    stop: 'mr',
    rank: n + 1,
    waiting: false,
    questions: 0,
    takeover: null,
    moves: ['queue', 'work', 'rejected', 'inbox', 'set-preset', 'merge', 'group'],
    createdAt: AT + n * 60_000,
  };
  const assignees = n % 11 === 0 ? [] : [w.people[n % w.people.length]];
  const author = w.authors[(n * 5) % w.authors.length];
  if (slot <= 6) {
    // Jira: PROJ (слоты 0–4), OPS (5–6); тип по n % 3.
    const project = slot <= 4 ? 'PROJ' : 'OPS';
    const key = `${project}-${2000 + n}`;
    const type = ['Bug', 'Story', 'Task'][n % 3];
    const title = `${w.subjects[n % w.subjects.length]} (${key})`;
    return {
      ...base,
      title,
      preset: type === 'Bug' ? 'bug-fix' : 'tracker-ticket',
      source: {
        kind: 'tracker',
        system: JIRA_SOURCE,
        key,
        url: `https://tracker.example.com/browse/${key}`,
        title,
      },
      reason: `${NO_REPO}${project}: add it to repos of inbox source ${JIRA_SOURCE}`,
      ticket: {
        assignees,
        author,
        labels: labelsOf(n),
        components: [],
        status: say(w, byShare(STATUSES, n)),
        priority: byShare(PRIORITIES, n * 3 + 1),
        type,
      },
    };
  }
  if (slot <= 8) {
    // Задача GitLab: тип из `issue_type`; каждая шестая — ошибка по метке (пресет, типа нет).
    const key = `group/app#${100 + n}`;
    const title = `${GL_SUBJECTS[n % GL_SUBJECTS.length]} (${key})`;
    const bug = n % 6 === 0;
    return {
      ...base,
      title,
      preset: bug ? 'bug-fix' : 'tracker-ticket',
      source: {
        kind: 'forge',
        system: GITLAB_SOURCE,
        key,
        url: `https://forge.example.com/group/app/-/issues/${100 + n}`,
        title,
      },
      reason: `${NO_REPO}group/app: add it to repos of inbox source ${GITLAB_SOURCE}`,
      ticket: {
        assignees,
        author,
        labels: bug ? ['bug'] : [],
        components: [],
        ...(bug ? {} : { type: n % 4 === 0 ? 'incident' : 'issue' }),
      },
    };
  }
  const iid = 500 + n;
  const key = `group/app!${iid}`;
  const title = `${w.review}${GL_SUBJECTS[n % GL_SUBJECTS.length].toLowerCase()}`;
  return {
    ...base,
    title,
    preset: 'review-link',
    source: {
      kind: 'forge',
      system: GITLAB_SOURCE,
      key,
      url: `https://forge.example.com/group/app/-/merge_requests/${iid}`,
      title,
    },
    reason: `${NO_REPO}group/app: add it to repos of inbox source ${GITLAB_SOURCE}`,
    ticket: { assignees, author, labels: [], components: [] },
  };
}

/** Доска из `total` смешанных записей и остальных колонок набора; `lang`: `ru` | `en`. */
export function mixedDoc(total = MIXED_TOTAL, lang = 'ru') {
  const w = words(lang);
  const inbox = Array.from({ length: total }, (_, n) => mixedCard(n, w));
  const rest = startedFromTicket(boardCards().filter((c) => c.id !== BOARD_IDS.inbox));
  return { config: configDoc(), board: { cards: [...inbox, ...rest] } };
}

/**
 * Свои счёты набора — по полям, а не фильтром панели: проверка сверяет число на экране с этим.
 * `kind` — `jira` | `gitlab`, `project` — `PROJ` | `OPS` | `group/app`, `type` — как у записи.
 */
export function mixedTally(doc, { source, project, type, defect, mr } = {}) {
  return doc.board.cards.filter((c) => {
    if (c.column !== 'inbox') return false;
    const system =
      c.source?.kind === 'tracker' ? 'jira' : c.source?.kind === 'forge' ? 'gitlab' : '';
    if (source && system !== source) return false;
    if (project && !c.source?.key?.startsWith(project.includes('/') ? `${project}` : `${project}-`))
      return false;
    if (type && c.ticket?.type !== type) return false;
    if (defect && c.preset !== 'bug-fix') return false;
    if (mr && !/![0-9]+$/.test(c.source?.key ?? '')) return false;
    return true;
  }).length;
}

/** Подмена ядра для страницы: настройка и доска этого набора поверх `installCoreInboxStub`. */
export async function installInboxFacts(page, facts) {
  const state = await installCoreInboxStub(page, facts.config);
  state.board.cards = facts.board.cards;
  return state;
}
