/**
 * Схема путеводителя «Интеграции». Источник — этот генератор, `.drawio` — его вывод:
 *
 *   node docs/diagrams/integrations-guide/generate.mjs <абсолютный путь>.drawio
 *
 * Правку вносят СЮДА и перегенерируют; XML руками не трогают — высота карточки
 * считается по её тексту, а место подписи ребра подбирается перебором свободных
 * коридоров. Ни то, ни другое в рукописном XML не держится.
 *
 * Служебный слой — тот же, что в `docs/diagrams/history-guide/generate.mjs`: это
 * принятая в репозитории форма схемы справки. Общей библиотеки у наборов нет
 * намеренно — набор читается одним файлом.
 *
 * Страниц три: кто кому звонит, Telegram и ядро задач, кто пишет в Telegram.
 * Главное, что объясняет первая: наружу ходит ТОЛЬКО сервер панели —
 * ни браузер, ни агент: токен лежит в зашифрованном хранилище и в ответ, промпт
 * или конфиг MCP не попадает.
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';

const geom = await import(
  pathToFileURL(join(homedir(), '.claude/skills/drawio-architect/scripts/geom.mjs')).href
);
const { labelSize, placeLabel, orthogonalize } = geom;

const OUT = process.argv[2];
if (!OUT) throw new Error('нужен абсолютный путь к .drawio первым аргументом');

const G = 10;
const r10 = (n) => Math.round(n / G) * G;
const safe = (s) => String(s).replace(/[<>&]/g, ' ');
const esc = (s) =>
  String(s)
    .replace(/&(?![a-z#]+;)/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/** Палитра: один смысл — один цвет, и каждый цвет попадает в легенду. */
const C = {
  human: { tint: '#E8F5E9', line: '#43A047', ink: '#1B5E20' },
  panel: { tint: '#EDE7F6', line: '#7E57C2', ink: '#4527A0' },
  cli: { tint: '#FCE4EC', line: '#EC407A', ink: '#AD1457' },
  group: { tint: '#E3F2FD', line: '#42A5F5', ink: '#1565C0' },
  check: { tint: '#E0F2F1', line: '#26A69A', ink: '#00695C' },
  store: { tint: '#FFF3E0', line: '#FB8C00', ink: '#EF6C00' },
  note: { tint: '#FFFDE7', line: '#F9A825', ink: '#EF6C00' },
  warn: { tint: '#FFEBEE', line: '#E53935', ink: '#B71C1C' },
};
const FLOW = { fwd: '#1565C0', back: '#78909C', data: '#6D4C41', human: '#2E7D32' };

const cardStyle = (pal, weight = 2) =>
  `rounded=1;arcSize=12;fillColor=${pal.tint};strokeColor=${pal.line};strokeWidth=${weight};` +
  'html=1;whiteSpace=wrap;align=left;verticalAlign=top;spacing=6;fontSize=9;fontColor=#37474F;';
const iconStyle = (shape, pal) =>
  `${shape};fillColor=#FFFFFF;strokeColor=${pal.line};html=1;whiteSpace=wrap;align=center;` +
  `verticalAlign=bottom;fontSize=7;fontColor=${pal.ink};informational=1;`;
const textStyle = (size, colour, bold) =>
  `text;html=1;whiteSpace=wrap;align=left;verticalAlign=middle;fontSize=${size};` +
  `fontColor=${colour};${bold ? 'fontStyle=1;' : ''}`;
const edgeStyle = (colour, dashed) =>
  'edgeStyle=orthogonalEdgeStyle;rounded=1;html=1;fontSize=9;fontColor=#37474F;' +
  `labelBackgroundColor=#FFFFFF;endArrow=blockThin;endFill=1;jettySize=auto;strokeWidth=2;strokeColor=${colour};` +
  (dashed ? 'dashed=1;dashPattern=6 4;' : '');

/** Одна страница = свой набор ячеек и свой указатель. */
function newPage(name, id) {
  return { name, id, cells: [], V: new Map(), edges: [], solids: [] };
}

function put(p, id, value, style, rect, parent) {
  const r = { x: r10(rect.x), y: r10(rect.y), w: r10(rect.w), h: r10(rect.h) };
  const base = parent ? p.V.get(parent) : null;
  // Значение уезжает в атрибут XML целиком экранированным: разметка карточки —
  // это HTML ВНУТРИ атрибута, и незакрытый по правилам XML `<div>` ломает файл
  // на разборе, хотя в редакторе выглядит нормально.
  p.cells.push(
    `        <mxCell id="${id}" value="${esc(value)}" style="${style}" vertex="1" parent="${parent ?? '1'}">\n` +
      `          <mxGeometry x="${r.x - (base?.x ?? 0)}" y="${r.y - (base?.y ?? 0)}" width="${r.w}" height="${r.h}" as="geometry"/>\n` +
      '        </mxCell>',
  );
  const v = { id, ...r, cx: r.x + r.w / 2, cy: r.y + r.h / 2 };
  p.V.set(id, v);
  return v;
}

/** Символов в строке при ширине w и кегле fs — метрика та же, что в скилле. */
const cpl = (w, fs) => Math.max(10, Math.floor((w - 22) / (fs * 0.5)));
const linesH = (arr, w, fs) =>
  arr.reduce((a, l) => a + Math.max(1, Math.ceil(safe(l).length / cpl(w, fs))) * (fs + 4), 0);
const bodyHtml = (title, lines, ink) =>
  `<div style="font-size:10px;font-weight:600;color:${ink};text-align:left">${title}</div>` +
  lines.map((l) => `<div style="font-size:9px;text-align:left;margin-top:4px">${l}</div>`).join('');

/** Высота карточки считается по тексту, а не назначается на глаз. */
const cardH = (spec, w) =>
  Math.max(
    spec.icon ? 70 : 40,
    Math.ceil((12 + 16 + linesH(spec.lines, w - (spec.icon ? 56 : 12), 9) + 10) / G) * G,
  );

function card(p, id, x, y, w, spec) {
  const pal = spec.pal;
  const h = spec.h ?? cardH(spec, w);
  const style =
    cardStyle(pal, spec.weight) + (spec.icon ? 'spacingLeft=50;' : '') + 'informational=1;';
  const v = put(p, id, bodyHtml(spec.title, spec.lines, pal.ink), style, { x, y, w, h });
  if (spec.icon) {
    put(p, `${id}:icon`, spec.iconText ?? '', iconStyle(spec.icon, pal), {
      x: x + 10,
      y: y + 10,
      w: 36,
      h: 46,
    });
    // Иконка — ребёнок карточки: иначе проверка увидит две коробки, лежащие
    // одна на другой, и будет права.
    p.cells[p.cells.length - 1] = p.cells[p.cells.length - 1].replace(
      `parent="1"`,
      `parent="${id}"`,
    );
    const iv = p.V.get(`${id}:icon`);
    p.cells[p.cells.length - 1] = p.cells[p.cells.length - 1].replace(
      /<mxGeometry x="\d+" y="\d+"/,
      `<mxGeometry x="${iv.x - v.x}" y="${iv.y - v.y}"`,
    );
  }
  if (!spec.soft) p.solids.push(v);
  return v;
}

/** Нижний край всего, что уже стоит на странице: под ним начинается легенда. */
const bottomOf = (p) => Math.max(...[...p.V.values()].map((v) => v.y + v.h));

function link(p, from, to, label, opts = {}) {
  p.edges.push({ from, to, label, ...opts });
}

/**
 * Легенда строгой сеткой: плашка 50×20, подпись на той же строке, шаг 30.
 * Каждая ячейка помечена `sample=1` — это и есть признак ключа для проверки.
 */
function legend(p, x, y, items) {
  const capW = Math.max(...items.map((it) => safe(it.caption).length)) * 5.6 + 16;
  put(p, `${p.id}:legend:title`, 'Обозначения', textStyle(11, '#37474F', true), {
    x,
    y,
    w: 60 + capW,
    h: 20,
  });
  items.forEach((it, i) => {
    const ry = y + 30 + i * 30;
    if (it.edgeColour) {
      p.cells.push(
        `        <mxCell id="${p.id}:legend:sw${i}" value="" style="${edgeStyle(it.edgeColour, it.dashed)}sample=1;" edge="1" parent="1">\n` +
          `          <mxGeometry relative="1" as="geometry">\n` +
          `            <mxPoint x="${x}" y="${ry + 10}" as="sourcePoint"/>\n` +
          `            <mxPoint x="${x + 50}" y="${ry + 10}" as="targetPoint"/>\n` +
          `          </mxGeometry>\n` +
          '        </mxCell>',
      );
    } else if (it.stage) {
      // Ключ колонки показывает ДВЕ плашки: заливку рамки и её акцент. Оба
      // цвета на странице есть, и проверка требует ключ на каждый.
      put(
        p,
        `${p.id}:legend:sw${i}`,
        '',
        `rounded=1;arcSize=12;fillColor=${it.stage.tint};strokeColor=${it.stage.line};strokeWidth=2;html=1;sample=1;`,
        { x, y: ry, w: 30, h: 20 },
      );
      put(
        p,
        `${p.id}:legend:sw${i}b`,
        '',
        `rounded=0;fillColor=${it.stage.line};strokeColor=none;html=1;sample=1;`,
        { x: x + 30, y: ry, w: 20, h: 20 },
      );
    } else {
      put(
        p,
        `${p.id}:legend:sw${i}`,
        '',
        `rounded=1;arcSize=12;fillColor=${it.fill};strokeColor=${it.stroke};strokeWidth=2;html=1;sample=1;`,
        { x, y: ry, w: 50, h: 20 },
      );
    }
    put(
      p,
      `${p.id}:legend:cap${i}`,
      it.caption,
      `${textStyle(9, '#546E7A')}verticalAlign=middle;sample=1;`,
      { x: x + 60, y: ry, w: capW, h: 20 },
    );
  });
  return y + 30 + items.length * 30;
}

/** Заголовок страницы. */
function heading(p, x, y, title, subtitle, w) {
  put(p, `${p.id}:title`, title, textStyle(20, '#1A237E', true), { x, y, w, h: 30 });
  put(p, `${p.id}:sub`, subtitle, textStyle(11, '#546E7A'), { x, y: y + 34, w, h: 30 });
}

/**
 * Маршруты и подписи: сначала ВСЕ маршруты, и только потом подписи.
 *
 * Порядок здесь не косметический. Подпись обязана обходить не только коробки и
 * уже поставленные подписи, но и каждую линию страницы — включая те, которых в
 * момент её постановки ещё не существовало бы, считай мы рёбра по одному.
 */
function routeEdges(p) {
  const placed = [];
  const laid = p.edges.map((e) => {
    const s = p.V.get(e.from);
    const t = p.V.get(e.to);
    const start = { x: s.x + (e.exit?.[0] ?? 0.5) * s.w, y: s.y + (e.exit?.[1] ?? 1) * s.h };
    const end = { x: t.x + (e.entry?.[0] ?? 0.5) * t.w, y: t.y + (e.entry?.[1] ?? 0) * t.h };
    return { e, route: orthogonalize([start, ...(e.points ?? []), end], e.startDir) };
  });

  for (const { e, route } of laid) {
    // Препятствия — ВСЕ коробки страницы, включая концы самого ребра: подпись,
    // залезшая на свою же карточку, читается ничуть не лучше чужой.
    const obstacles = [...p.V.values()]
      .map((v) => (v.container ? { id: v.id, x: v.x, y: v.y, w: v.w, h: 34 } : v))
      .concat(placed);
    const others = laid.filter((other) => other.route !== route).map((other) => other.route);
    let pick = null;
    for (const width of [34, 26, 20, 15]) {
      const text = wrap(e.label, width);
      const size = labelSize(text.split('\n').join('<br>'), 9);
      const spot = placeLabel(route, size, { rects: obstacles, lines: others });
      if (spot?.clear) {
        pick = { text, spot };
        break;
      }
      if (!pick) pick = { text, spot };
    }
    placed.push({ id: `label:${e.from}`, ...pick.spot.rect });
    const points = route
      .slice(1, -1)
      .map((q) => `            <mxPoint x="${Math.round(q.x)}" y="${Math.round(q.y)}"/>`)
      .join('\n');
    const style =
      edgeStyle(e.colour ?? FLOW.fwd, e.dashed) +
      `exitX=${e.exit?.[0] ?? 0.5};exitY=${e.exit?.[1] ?? 1};exitDx=0;exitDy=0;` +
      `entryX=${e.entry?.[0] ?? 0.5};entryY=${e.entry?.[1] ?? 0};entryDx=0;entryDy=0;`;
    p.cells.push(
      `        <mxCell id="edge:${e.from}:${e.to}" value="${esc(pick.text).replace(/\n/g, '&lt;br&gt;')}" style="${style}" edge="1" parent="1" source="${e.from}" target="${e.to}">\n` +
        `          <mxGeometry relative="1" x="${pick.spot.x}" y="${pick.spot.y}" as="geometry">\n` +
        (points ? `            <Array as="points">\n${points}\n            </Array>\n` : '') +
        '          </mxGeometry>\n' +
        '        </mxCell>',
    );
    if (!pick.spot.clear) {
      console.error(`подпись «${e.label}» поставлена с наложением — поправь коридор`);
    }
  }
}

function wrap(text, width) {
  const words = String(text).split(' ');
  const lines = [''];
  for (const word of words) {
    const line = lines[lines.length - 1];
    if (line && (line + ' ' + word).length > width) lines.push(word);
    else lines[lines.length - 1] = line ? `${line} ${word}` : word;
  }
  return lines.join('\n');
}
// ─── Страница: три направления одной вкладки ───────────────────────────────

const p1 = newPage('Кто кому звонит', 'p1');
heading(
  p1,
  60,
  30,
  'Кто кому звонит',
  'Наружу ходит сервер панели. Браузер и агент — никогда: у них нет токена, и получить его им неоткуда.',
  1240,
);

const AX = 60;
const AW = 400;
const BX = 540;
const BW = 460;
const CX = 1080;
const CW = 430;

const human = card(p1, 'i:human', AX, 150, AW, {
  pal: C.human,
  icon: 'shape=card',
  iconText: 'вы',
  title: 'Вы в панели',
  lines: [
    'Заполняете карточку, нажимаете «Проверить связь», заводите дефект, публикуете отчёт. Каждое действие — явное нажатие.',
  ],
});

const agent = card(p1, 'i:agent', AX, human.y + human.h + 55, AW, {
  pal: C.cli,
  icon: 'shape=process',
  iconText: 'агент',
  title: 'Агент в разговоре',
  lines: [
    'Получает доступ отдельной кнопкой «Подключить MCP Atlassian»: в разделе MCP появляется сервер-прокси, который ходит в ЭТУ ЖЕ панель. Ключа у агента нет.',
  ],
});

card(p1, 'i:token', AX, agent.y + agent.h + 55, AW, {
  pal: C.store,
  icon: 'shape=note;size=14',
  iconText: 'enc',
  title: 'Токены',
  lines: [
    'agentdeck/provider-keys.enc, ключи int: плюс идентификатор карточки. Наружу — ни в ответе, ни в журнале, ни в промпте, ни в конфиге MCP: только маска вида abc…4f21.',
  ],
});

const server = card(p1, 'i:server', BX, 150, BW, {
  pal: C.panel,
  icon: 'shape=hexagon',
  iconText: 'сервер',
  title: 'Сервер панели — единственная дверь наружу',
  lines: [
    'Берёт токен из хранилища, собирает заголовок и делает запрос. Диалект Atlassian (облако или Server/DC) определяется живой пробой и запоминается.',
    'Выключенная или незаполненная карточка отвечает 404 «не подключена» — до всякого обращения в сеть.',
  ],
});

const read = card(p1, 'i:read', BX, server.y + server.h + 55, BW, {
  pal: C.check,
  icon: 'shape=hexagon',
  iconText: 'чтение',
  title: 'Чтение — когда открыт экран',
  lines: [
    'Поиск задач, страница требований, состояние дефекта. Фоновых опросов и локальной копии задач нет: запрос уходит по открытию экрана или по кнопке.',
  ],
});

card(p1, 'i:write', BX, read.y + read.h + 55, BW, {
  pal: C.check,
  icon: 'shape=hexagon',
  iconText: 'запись',
  title: 'Запись — только по нажатию',
  lines: [
    'Дефект, комментарий, отчёт страницей. Удаления и слияния нет вовсе: всё, что панель умеет наружу, — создать и прокомментировать.',
  ],
});

const ext = card(p1, 'i:ext', CX, 150, CW, {
  pal: C.group,
  title: 'Внешние системы',
  lines: [
    'Jira и Confluence, GitHub или GitLab по токену, тест-менеджмент, отчёты CI. Каждая включается своей карточкой и своим ключом.',
  ],
});

const out = card(p1, 'i:out', CX, ext.y + ext.h + 55, CW, {
  pal: C.note,
  title: 'Уведомления — в обратную сторону',
  lines: [
    'Вебхук: один POST с JSON на ваш адрес, с подписью X-AgentDeck-Signature, если задан секрет. Telegram: сообщение боту в чат.',
    'Уходит только заголовок события: вид, текст и имя папки проекта — ни промпта, ни ответа агента, ни путей.',
  ],
});

card(p1, 'i:not', CX, out.y + out.h + 55, CW, {
  pal: C.warn,
  title: 'Чего не бывает',
  lines: [
    'Мёртвая интеграция не роняет ни прогон, ни разговор, ни старт панели: отказ виден состоянием карточки.',
    'Входа по SSO или паролю нет — только токен.',
  ],
});

link(p1, 'i:human', 'i:server', 'кнопка', { colour: FLOW.human, exit: [1, 0.3], entry: [0, 0.3] });
link(p1, 'i:agent', 'i:server', 'через MCP-прокси, без ключа', {
  colour: FLOW.fwd,
  exit: [1, 0.4],
  entry: [0, 0.7],
});
link(p1, 'i:token', 'i:server', 'заголовок запроса', {
  colour: FLOW.data,
  exit: [1, 0.3],
  entry: [0, 0.9],
});
link(p1, 'i:server', 'i:read', 'что забрать', {
  colour: FLOW.fwd,
  exit: [0.5, 1],
  entry: [0.5, 0],
});
link(p1, 'i:read', 'i:write', 'и что отдать', {
  colour: FLOW.fwd,
  exit: [0.5, 1],
  entry: [0.5, 0],
});
link(p1, 'i:read', 'i:ext', 'запрос наружу', {
  colour: FLOW.fwd,
  exit: [1, 0.3],
  entry: [0, 0.6],
});
link(p1, 'i:write', 'i:out', 'события прогона', {
  colour: FLOW.data,
  exit: [1, 0.4],
  entry: [0, 0.5],
});

routeEdges(p1);
legend(p1, 60, bottomOf(p1) + 60, [
  { caption: 'человек и его нажатие', fill: C.human.tint, stroke: C.human.line },
  { caption: 'агент и его CLI', fill: C.cli.tint, stroke: C.cli.line },
  { caption: 'сервер панели', fill: C.panel.tint, stroke: C.panel.line },
  { caption: 'работа панели', fill: C.check.tint, stroke: C.check.line },
  { caption: 'файл на диске', fill: C.store.tint, stroke: C.store.line },
  { caption: 'внешние системы', fill: C.group.tint, stroke: C.group.line },
  { caption: 'что уходит наружу', fill: C.note.tint, stroke: C.note.line },
  { caption: 'границы', fill: C.warn.tint, stroke: C.warn.line },
  { caption: 'значок — чья это коробка', fill: '#FFFFFF', stroke: C.panel.line },
  { caption: 'порядок', edgeColour: FLOW.fwd },
  { caption: 'действие человека', edgeColour: FLOW.human },
  { caption: 'кто что читает', edgeColour: FLOW.data },
]);

// ─── Страница 2: Telegram и ядро задач ─────────────────────────────────────

const p2 = newPage('Telegram и ядро задач', 'p2');
heading(
  p2,
  60,
  30,
  'Telegram и ядро задач',
  'Бот ответов говорит с ядром, пока включено «Отвечать ядру из Telegram»: вопросы — кнопками, задачи — уведомлениями, новая задача — /task. Шире вопроса — только панель или телефон.',
  1570,
);

const TW = 330;
const TGAP = 90;
const tx = (i) => 60 + i * (TW + TGAP);
/** Ряд карточек одной высоты. */
function row(p, y, entries) {
  const h = Math.max(...entries.map(([, , spec]) => cardH(spec, TW)));
  return entries.map(([id, col, spec]) => card(p, id, tx(col), y, TW, { ...spec, h }));
}

const [tHuman] = row(p2, 150, [
  [
    't:human',
    0,
    {
      pal: C.human,
      icon: 'shape=card',
      iconText: 'вы',
      title: 'Вы в Telegram',
      lines: [
        'Кнопка варианта, reply своим текстом.',
        '«🔁 На доработку», «⏹ Стоп», «▶️ В работу», /task.',
      ],
    },
  ],
  [
    't:bot',
    1,
    {
      pal: C.panel,
      icon: 'shape=hexagon',
      iconText: 'панель',
      title: 'Бот ответов панели',
      lines: [
        'Показывает только варианты, которые ядро примет; скрытые — строка «🔒».',
        'Тихие часы копят уведомления в сводку «🌙».',
      ],
    },
  ],
  [
    't:core',
    2,
    {
      pal: C.check,
      icon: 'shape=hexagon',
      iconText: 'ядро',
      title: 'Ядро задач',
      lines: [
        'Узнаёт чат по отпечатку привязки.',
        'Ответ из Telegram судит своей областью: шире — отказ.',
      ],
    },
  ],
  [
    't:board',
    3,
    {
      pal: C.group,
      title: 'Доска и задачи',
      lines: [
        '/task — запись во «Входящие» с источником Telegram.',
        'С репозиториями — «В работу» прямо из чата.',
      ],
    },
  ],
]);

const T2 = tHuman.y + tHuman.h + 110;
row(p2, T2, [
  [
    't:notice',
    1,
    {
      pal: C.note,
      title: 'Что уходит наружу',
      lines: [
        'Имя задачи и одна строка сути под маской секретов.',
        'Ни кода, ни путей, ни промпта; ссылка в панель — текстом.',
      ],
    },
  ],
  [
    't:panel',
    2,
    {
      pal: C.warn,
      title: 'Только панель или телефон',
      lines: [
        'Право шире вопроса, маршрут, настройка, перехват, публикация.',
        'Разрешение записи в тикет.',
      ],
    },
  ],
]);

rowLink(p2, 't:human', 't:bot', 'нажатие', FLOW.human);
rowLink(p2, 't:bot', 't:core', 'команда', FLOW.fwd);
rowLink(p2, 't:core', 't:board', 'запись', FLOW.fwd);
link(p2, 't:core', 't:panel', 'шире — отказ', {
  colour: FLOW.back,
  dashed: true,
  exit: [0.5, 1],
  entry: [0.5, 0],
});
link(p2, 't:bot', 't:notice', 'уведомления', {
  colour: FLOW.data,
  exit: [0.5, 1],
  entry: [0.5, 0],
});

routeEdges(p2);
legend(p2, 60, bottomOf(p2) + 60, [
  { caption: 'человек и его нажатие', fill: C.human.tint, stroke: C.human.line },
  { caption: 'сервер панели', fill: C.panel.tint, stroke: C.panel.line },
  { caption: 'ядро задач', fill: C.check.tint, stroke: C.check.line },
  { caption: 'доска ядра', fill: C.group.tint, stroke: C.group.line },
  { caption: 'что уходит наружу', fill: C.note.tint, stroke: C.note.line },
  { caption: 'границы', fill: C.warn.tint, stroke: C.warn.line },
  { caption: 'порядок', edgeColour: FLOW.fwd },
  { caption: 'действие человека', edgeColour: FLOW.human },
  { caption: 'кто что читает', edgeColour: FLOW.data },
  { caption: 'отказ', edgeColour: FLOW.back, dashed: true },
]);

/** Стрелка вправо по ряду. */
function rowLink(p, from, to, label, colour) {
  link(p, from, to, label, { colour, exit: [1, 0.3], entry: [0, 0.3] });
}

// ─── Страница 3: кто пишет в Telegram ──────────────────────────────────────

const p3 = newPage('Кто пишет в Telegram', 'p3');
heading(
  p3,
  60,
  30,
  'Кто пишет в Telegram',
  'Вопрос сессии вне панели идёт одним путём: хук → панель → бот ответов. Свой мост агента спрашивает панель, что она доставляет сама, и уступает; задачи ядра идут через ядро.',
  1570,
);

const [wHook] = row(p3, 150, [
  [
    'w:hook',
    0,
    {
      pal: C.cli,
      icon: 'shape=process',
      iconText: 'хук',
      title: 'Хук сессии вне панели',
      lines: [
        'Терминал и VS Code; его вписывает «Агент на компьютере».',
        'Вопрос субагента — из его собственной записи.',
      ],
    },
  ],
  [
    'w:panel',
    1,
    {
      pal: C.panel,
      icon: 'shape=hexagon',
      iconText: 'панель',
      title: 'Панель',
      lines: [
        'Вопрос и разрешение — сразу, каждый своим сообщением.',
        'Ответ в окне на компьютере сворачивает сообщение за один обход.',
        'Перезапустилась посреди вопроса — хук регистрирует его заново.',
      ],
    },
  ],
  [
    'w:bot',
    2,
    {
      pal: C.note,
      title: 'Бот ответов',
      lines: [
        'Кнопки, «✍️ Свой ответ», итог одной строкой.',
        'Секреты под маской, пути — до имени файла.',
      ],
    },
  ],
  [
    'w:you',
    3,
    {
      pal: C.human,
      icon: 'shape=card',
      iconText: 'вы',
      title: 'Вы в Telegram',
      lines: ['Засчитывается первый ответ — из Telegram, панели или окна на компьютере.'],
    },
  ],
]);

const W2 = wHook.y + wHook.h + 110;
row(p3, W2, [
  [
    'w:core',
    0,
    {
      pal: C.check,
      icon: 'shape=hexagon',
      iconText: 'ядро',
      title: 'Задачи ядра',
      lines: ['Хук их пропускает: вопросы и концы ходов идут через ядро и его привязку чата.'],
    },
  ],
  [
    'w:contract',
    1,
    {
      pal: C.store,
      icon: 'shape=note;size=14',
      iconText: 'GET',
      title: 'GET /api/outside/relay → enabled',
      lines: [
        'enabled — вопросы шлёт панель: бот ответов правда слушает; switchedOn — переключатель.',
        'Ответ из памяти, быстрее 800 мс, которые ждёт мост.',
        'Без токена и id чата.',
      ],
    },
  ],
  [
    'w:bridge',
    2,
    {
      pal: C.cli,
      icon: 'shape=process',
      iconText: 'мост',
      title: 'Свой мост агента',
      lines: [
        'Telegram-канал, MCP или свой хук.',
        'enabled false или нет ответа за 800 мс — шлёт сам.',
        '«Агент ждёт вас» о ходе вне панели — его заметка; промолчал — пишет панель.',
      ],
    },
  ],
  [
    'w:both',
    3,
    {
      pal: C.warn,
      title: 'Когда пишут оба',
      lines: [
        '«Агент ждёт тебя» включено, ответы панели выключены: уведомление от панели и кнопки от моста.',
      ],
    },
  ],
]);

rowLink(p3, 'w:hook', 'w:panel', 'вопрос', FLOW.fwd);
rowLink(p3, 'w:panel', 'w:bot', 'сразу', FLOW.fwd);
rowLink(p3, 'w:bot', 'w:you', 'сообщение', FLOW.fwd);
link(p3, 'w:hook', 'w:core', 'сессия ядра — мимо', {
  colour: FLOW.back,
  dashed: true,
  exit: [0.5, 1],
  entry: [0.5, 0],
});
link(p3, 'w:panel', 'w:contract', 'что доставляет сама', {
  colour: FLOW.data,
  exit: [0.5, 1],
  entry: [0.5, 0],
});
link(p3, 'w:bridge', 'w:contract', 'читает', {
  colour: FLOW.data,
  exit: [0, 0.4],
  entry: [1, 0.4],
});

routeEdges(p3);
legend(p3, 60, bottomOf(p3) + 60, [
  { caption: 'человек и его нажатие', fill: C.human.tint, stroke: C.human.line },
  { caption: 'агент и его CLI', fill: C.cli.tint, stroke: C.cli.line },
  { caption: 'сервер панели', fill: C.panel.tint, stroke: C.panel.line },
  { caption: 'ядро задач', fill: C.check.tint, stroke: C.check.line },
  { caption: 'ответ панели мосту', fill: C.store.tint, stroke: C.store.line },
  { caption: 'что уходит наружу', fill: C.note.tint, stroke: C.note.line },
  { caption: 'границы', fill: C.warn.tint, stroke: C.warn.line },
  { caption: 'значок — чья это коробка', fill: '#FFFFFF', stroke: C.panel.line },
  { caption: 'порядок', edgeColour: FLOW.fwd },
  { caption: 'кто что читает', edgeColour: FLOW.data },
  { caption: 'мимо', edgeColour: FLOW.back, dashed: true },
]);

// ─── Вывод ─────────────────────────────────────────────────────────────────

function pageXml(p, width, height) {
  return (
    `  <diagram id="${p.id}" name="${esc(p.name)}">\n` +
    `    <mxGraphModel dx="0" dy="0" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="1" pageScale="1" pageWidth="${width}" pageHeight="${height}" math="0" shadow="0">\n` +
    '      <root>\n' +
    '        <mxCell id="0"/>\n' +
    '        <mxCell id="1" parent="0"/>\n' +
    `${p.cells.join('\n')}\n` +
    '      </root>\n' +
    '    </mxGraphModel>\n' +
    '  </diagram>'
  );
}

const bounds = (p) => {
  let w = 0;
  let h = 0;
  for (const v of p.V.values()) {
    w = Math.max(w, v.x + v.w);
    h = Math.max(h, v.y + v.h);
  }
  return { w: w + 60, h: h + 60 };
};

const sized = [p1, p2, p3].map((p) => ({ p, ...bounds(p) }));
const xml =
  '<mxfile host="app.diagrams.net" version="24.7.7">\n' +
  sized.map(({ p, w, h }) => `${pageXml(p, w, h)}\n`).join('') +
  '</mxfile>\n';

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, xml, 'utf8');
console.log(`записано ${OUT}: ${sized.map(({ w, h }) => `${w}×${h}`).join(', ')}`);
