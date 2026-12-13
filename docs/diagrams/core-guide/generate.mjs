/**
 * Схемы документа «Ядро задач». Источник — этот генератор, `.drawio` — его вывод:
 *
 *   node docs/diagrams/core-guide/generate.mjs <абсолютный путь>.drawio
 *
 * Правку вносят СЮДА и перегенерируют; XML руками не трогают. Служебный слой — тот же,
 * что в `docs/diagrams/kit-guide/generate.mjs` (общей библиотеки у наборов нет намеренно).
 *
 * Одиннадцать страниц: как страницы панели доходят до ядра (прокладка, звенья), как задача идёт от
 * формы запуска до шагов (оценка, деление, лента), как её ведёт ведущий (класс, единицы, сборка), а
 * дальше доска, ручное вмешательство, окно лимита, полосы групп, входящие, связанные карточки,
 * лестница делегирования и слияние планов (порядок — в `all` внизу файла).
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
} // ─── Страница 1: от панели до ядра ─────────────────────────────────────────

const p1 = newPage('От панели до ядра', 'p1');
heading(
  p1,
  60,
  30,
  'От панели до ядра',
  'Ядро задач — отдельный процесс рядом с панелью. Страницы «Задачи ядра» ходят к нему только через прокладку панели, а команды человека ядро принимает от звена, которое ему записали.',
  1500,
);

const PX = 60;
const PW = 380;
const QX = 560;
const QW = 440;
const RX = 1120;
const RW = 440;

const pages = card(p1, 'c:pages', PX, 150, PW, {
  pal: C.human,
  icon: 'shape=card',
  iconText: 'вы',
  title: 'Страницы «Задачи ядра»',
  lines: [
    'Список задач, лента задачи, экран запуска, сценарии.',
    'Ответы на вопросы ядра, запуск, сохранение сценария — команды человека.',
  ],
});

const proxy = card(p1, 'c:proxy', QX, 150, QW, {
  pal: C.panel,
  icon: 'shape=hexagon',
  iconText: 'панель',
  title: 'Прокладка панели /api/core/*',
  lines: [
    'Находит запущенное ядро по его записи в procs.json и проверяет, что порт держит именно оно.',
    'Добавляет ключ доступа ядра; поток событий отдаёт без буфера и с места обрыва.',
    'Ядра нет — 503 «не запущено»; не подтвердило себя — 503; не отвечает — 502.',
  ],
});

const core = card(p1, 'c:core', RX, 150, RW, {
  pal: C.check,
  icon: 'shape=process',
  iconText: 'ядро',
  title: 'Ядро задач',
  lines: [
    'Свой процесс: pnpm core. pnpm dev его не запускает.',
    'Журнал на задачу, сессии CLI, проверки, решения с причинами, итоговый отчёт.',
  ],
});

const recorder = card(p1, 'c:recorder', QX, proxy.y + proxy.h + 70, QW, {
  pal: C.panel,
  title: 'Запуск панели: pnpm dev или pnpm keepalive',
  lines: [
    'Сразу после старта записывает ядру процессы панели звеньями — по защищённому каналу надзора.',
    'Перезапуск панели — новая запись; прежний процесс ядро больше не признаёт.',
  ],
});

const hops = card(p1, 'c:hops', RX, recorder.y, RW, {
  pal: C.store,
  title: 'Доверенные звенья ядра',
  lines: [
    'Команда через записанное звено принимается как команда человека.',
    'Звено не записано — ядро требует подпись телефона, а страницы показывают плашку «Ядро ещё не знает эту панель».',
  ],
});

card(p1, 'c:limits', PX, recorder.y, PW, {
  pal: C.warn,
  title: 'Границы',
  lines: [
    'Панель не читает файлы ядра сама: всё — через прокладку.',
    'Числа на ленте — те же, что считает ядро: расход по журналу, одним способом с аналитикой.',
  ],
});

link(p1, 'c:pages', 'c:proxy', 'запросы и команды', {
  colour: FLOW.human,
  exit: [1, 0.35],
  entry: [0, (pages.y + pages.h * 0.35 - proxy.y) / proxy.h],
});
link(p1, 'c:proxy', 'c:core', 'с ключом ядра', {
  colour: FLOW.fwd,
  exit: [1, 0.3],
  entry: [0, (proxy.y + proxy.h * 0.3 - core.y) / core.h],
});
link(p1, 'c:core', 'c:proxy', 'поток событий', {
  colour: FLOW.data,
  exit: [0, 0.8],
  entry: [1, (core.y + core.h * 0.8 - proxy.y) / proxy.h],
});
link(p1, 'c:recorder', 'c:hops', 'запись звеньев', {
  colour: FLOW.fwd,
  exit: [1, 0.5],
  entry: [0, (recorder.y + recorder.h / 2 - hops.y) / hops.h],
});
link(p1, 'c:hops', 'c:core', 'кому верить', {
  colour: FLOW.back,
  dashed: true,
  exit: [0.5, 0],
  entry: [0.5, 1],
});

routeEdges(p1);
legend(p1, 60, bottomOf(p1) + 60, [
  { caption: 'человек и его экран', fill: C.human.tint, stroke: C.human.line },
  { caption: 'панель', fill: C.panel.tint, stroke: C.panel.line },
  { caption: 'ядро', fill: C.check.tint, stroke: C.check.line },
  { caption: 'что ядро помнит', fill: C.store.tint, stroke: C.store.line },
  { caption: 'границы', fill: C.warn.tint, stroke: C.warn.line },
  { caption: 'значок — чья это коробка', fill: '#FFFFFF', stroke: C.panel.line },
  { caption: 'действие человека', edgeColour: FLOW.human },
  { caption: 'запрос', edgeColour: FLOW.fwd },
  { caption: 'данные', edgeColour: FLOW.data },
  { caption: 'решает доверие', edgeColour: FLOW.back, dashed: true },
]);

// ─── Страница 2: от запуска до шагов ───────────────────────────────────────

const p2 = newPage('От запуска до шагов', 'p2');
heading(
  p2,
  60,
  30,
  'От запуска до шагов',
  'Экран запуска только спрашивает ядро. Задача рождается оценкой, а работать начинает после того, как человек принял деление на части.',
  1500,
);

const SW = 310;
const GAP = 110;
const sx = (i) => 60 + i * (SW + GAP);

const form = card(p2, 'l:form', sx(0), 150, SW, {
  pal: C.human,
  icon: 'shape=card',
  iconText: 'вы',
  title: 'Форма запуска',
  lines: [
    'Название, требования, репозитории, сценарий.',
    'Ждать CI выключено по умолчанию; файл репозитория включить его не может.',
  ],
});

const estimate = card(p2, 'l:estimate', sx(1), 150, SW, {
  pal: C.check,
  icon: 'shape=hexagon',
  iconText: 'ядро',
  title: 'Оценка',
  lines: [
    'Время, токены и разброс — по истории прогонов; истории нет — «неизвестно», а не выдуманное число.',
    'Проверка дорог: где найден каждый CLI, маршрут, диск, порты, git.',
    'Отвергнутые правки репозитория, предупреждения вашего слоя, доступ к подтверждению.',
  ],
});

const split = card(p2, 'l:split', sx(2), 150, SW, {
  pal: C.human,
  title: 'Деление и запуск',
  lines: [
    'Ядро предлагает части; их можно поправить на экране.',
    'Запуск — принять деление. Пока есть неподтверждённый доступ, кнопка закрыта и причина названа.',
  ],
});

const steps = card(p2, 'l:steps', sx(3), 150, SW, {
  pal: C.check,
  icon: 'shape=process',
  iconText: 'ядро',
  title: 'Шаги задачи',
  lines: [
    'Сессии CLI по маршруту, проверки (полный прогон, повтор записи, узкая), решения с причинами.',
    'Нужен человек — вопрос на ленте.',
  ],
});

const tape = card(p2, 'l:tape', sx(3), steps.y + steps.h + 70, SW, {
  pal: C.panel,
  title: 'Лента задачи',
  lines: [
    'Каждая строка журнала по времени; у решения — заголовок и «детали» с причинами ядра.',
    'Справа — расход и окна; внизу — итоговый отчёт.',
  ],
});

card(p2, 'l:ask', sx(2), tape.y, SW, {
  pal: C.human,
  title: 'Вопрос человеку',
  lines: [
    'Карточка над лентой: ответить, одобрить, выдать доступ. Ответ уходит командой через прокладку.',
  ],
});

card(p2, 'l:scenario', sx(0), tape.y, SW, {
  pal: C.store,
  title: 'Сценарии',
  lines: [
    'Пресет ядра или ваша версия из библиотеки. Версия пишется один раз; правка — новая версия.',
  ],
});

link(p2, 'l:form', 'l:estimate', 'оценить', {
  colour: FLOW.human,
  exit: [1, 0.3],
  entry: [0, (form.y + form.h * 0.3 - estimate.y) / estimate.h],
});
link(p2, 'l:estimate', 'l:split', 'задача создана', {
  colour: FLOW.fwd,
  exit: [1, 0.3],
  entry: [0, (estimate.y + estimate.h * 0.3 - split.y) / split.h],
});
link(p2, 'l:split', 'l:steps', 'запустить', {
  colour: FLOW.human,
  exit: [1, 0.3],
  entry: [0, (split.y + split.h * 0.3 - steps.y) / steps.h],
});
link(p2, 'l:steps', 'l:tape', 'строки журнала', {
  colour: FLOW.data,
  exit: [0.5, 1],
  entry: [0.5, 0],
});
link(p2, 'l:tape', 'l:ask', 'вопрос', {
  colour: FLOW.data,
  exit: [0, 0.5],
  entry: [1, 0.5],
});
link(p2, 'l:scenario', 'l:form', 'выбор сценария', {
  colour: FLOW.back,
  dashed: true,
  exit: [0.5, 0],
  entry: [0.5, 1],
});

routeEdges(p2);
legend(p2, 60, bottomOf(p2) + 60, [
  { caption: 'человек решает', fill: C.human.tint, stroke: C.human.line },
  { caption: 'ядро работает', fill: C.check.tint, stroke: C.check.line },
  { caption: 'что видно на экране', fill: C.panel.tint, stroke: C.panel.line },
  { caption: 'библиотека сценариев', fill: C.store.tint, stroke: C.store.line },
  { caption: 'значок — чья это коробка', fill: '#FFFFFF', stroke: C.check.line },
  { caption: 'действие человека', edgeColour: FLOW.human },
  { caption: 'порядок', edgeColour: FLOW.fwd },
  { caption: 'данные', edgeColour: FLOW.data },
  { caption: 'источник', edgeColour: FLOW.back, dashed: true },
]);

// ─── Страница 3: ведущий ────────────────────────────────────────────────────

const p3 = newPage('Ведущий', 'p3');
heading(
  p3,
  60,
  30,
  'Ведущий: от разведки до публикации',
  'Модель предлагает, решает одна функция ядра; каждое решение с причиной ложится в ленту. Класс задачи выбирает форму, единицы работают в пределах мест сеансов.',
  1500,
);

// Ряд карточек одной высоты — по самой высокой: нижние края ровные, стрелки без ступенек.
function evenRow(p, y, entries) {
  const h = Math.max(...entries.map(([, , spec]) => cardH(spec, SW)));
  return entries.map(([id, col, spec]) => card(p, id, sx(col), y, SW, { ...spec, h }));
}

const [recon, intakeCard, classCard, planCard] = evenRow(p3, 150, [
  [
    'd:recon',
    0,
    {
      pal: C.check,
      icon: 'shape=hexagon',
      iconText: 'ядро',
      title: 'Разведка',
      lines: [
        'Только читает: карта до 20 строк — файлы с причиной, тесты, владельцы.',
        'Тел файлов в карте нет.',
      ],
    },
  ],
  [
    'd:intake',
    1,
    {
      pal: C.check,
      title: 'Разбор',
      lines: [
        'Карточка приёма: цель, пункты приёмки, до 4 развилок с рекомендацией.',
        'Сама принимается только у задачи трекера с полем критериев и без развилок.',
      ],
    },
  ],
  [
    'd:class',
    2,
    {
      pal: C.check,
      title: 'Класс и форма',
      lines: [
        'S — правка без плана; M — одна единица; L — единицы и сборка; XL — дочерние задачи.',
        'Модель класс только поднимает, понижает человек.',
      ],
    },
  ],
  [
    'd:plan',
    3,
    {
      pal: C.check,
      title: 'План',
      lines: [
        'Только M и шире: деление на единицы со своими путями.',
        'Проверка деления называет каждый пробел одним отказом.',
      ],
    },
  ],
]);

const ROW2 = recon.y + recon.h + 110;
const [unitsCard] = evenRow(p3, ROW2, [
  [
    'd:units',
    3,
    {
      pal: C.check,
      icon: 'shape=process',
      iconText: 'единица',
      title: 'Единицы',
      lines: [
        'Своя сессия, копия, место сеанса, права и журнал — на любом CLI.',
        'Субагентов внутри сессии нет: отказ «lead-worker».',
      ],
    },
  ],
  [
    'd:review',
    2,
    {
      pal: C.check,
      title: 'Ревью и правки',
      lines: ['Ревью у каждого класса, у L — у каждой единицы.', 'Ревьюер не слабее автора.'],
    },
  ],
  [
    'd:integrate',
    1,
    {
      pal: C.check,
      title: 'Сборка',
      lines: [
        'От 2 параллельных частей: ветки сливаются локально, общее изменение проверяется и смотрится ревью.',
        'Конфликт останавливает публикацию и называет файлы.',
      ],
    },
  ],
  [
    'd:publish',
    0,
    {
      pal: C.check,
      title: 'Финальная проверка и публикация',
      lines: [
        'Свой MR у каждой части, только после зелёной сборки.',
        'MR частей ссылаются друг на друга.',
      ],
    },
  ],
]);

const ROW3 = unitsCard.y + unitsCard.h + 80;
evenRow(p3, ROW3, [
  [
    'd:ask',
    0,
    {
      pal: C.human,
      icon: 'shape=card',
      iconText: 'вы',
      title: 'Вопросы человеку',
      lines: [
        'Развилки карточки, класс и деление (если «Всегда спрашивать»), предел кругов.',
        'Карточка над лентой; ответ уходит командой.',
      ],
    },
  ],
  [
    'd:slots',
    1,
    {
      pal: C.panel,
      title: 'Места сеансов',
      lines: [
        'Экономно 2, Сбалансировано 4, Максимум качества 6 — на все задачи машины.',
        'Лишние ждут в очереди, отказа нет; чаты не считаются.',
      ],
    },
  ],
  [
    'd:tiers',
    2,
    {
      pal: C.store,
      icon: 'shape=cylinder3',
      iconText: 'память',
      title: 'Ступени',
      lines: [
        'Неудача — следующая попытка ступенью выше: усилие до xhigh, затем модель, до потолка.',
        'Меньше 85 % первых проходов из 20 — вид работы на ступень выше.',
      ],
    },
  ],
  [
    'd:spend',
    3,
    {
      pal: C.warn,
      title: 'Расход',
      lines: [
        'Предела нет намеренно.',
        'Больше двух верхних границ оценки — заметка в ленте, задача идёт дальше.',
      ],
    },
  ],
]);

link(p3, 'd:recon', 'd:intake', 'карта', {
  colour: FLOW.data,
  exit: [1, 0.3],
  entry: [0, (recon.y + recon.h * 0.3 - intakeCard.y) / intakeCard.h],
});
link(p3, 'd:intake', 'd:class', 'карточка', {
  colour: FLOW.fwd,
  exit: [1, 0.3],
  entry: [0, (intakeCard.y + intakeCard.h * 0.3 - classCard.y) / classCard.h],
});
link(p3, 'd:class', 'd:plan', 'M, L, XL', {
  colour: FLOW.fwd,
  exit: [1, 0.3],
  entry: [0, (classCard.y + classCard.h * 0.3 - planCard.y) / planCard.h],
});
link(p3, 'd:plan', 'd:units', 'деление', {
  colour: FLOW.fwd,
  exit: [0.5, 1],
  entry: [0.5, 0],
});
link(p3, 'd:class', 'd:review', 'S — без плана', {
  colour: FLOW.back,
  dashed: true,
  exit: [0.5, 1],
  entry: [0.5, 0],
});
link(p3, 'd:units', 'd:review', 'работа', {
  colour: FLOW.fwd,
  exit: [0, 0.5],
  entry: [1, 0.5],
});
link(p3, 'd:review', 'd:integrate', 'L, XL', {
  colour: FLOW.fwd,
  exit: [0, 0.5],
  entry: [1, 0.5],
});
link(p3, 'd:integrate', 'd:publish', 'зелёная', {
  colour: FLOW.fwd,
  exit: [0, 0.5],
  entry: [1, 0.5],
});

routeEdges(p3);
legend(p3, 60, bottomOf(p3) + 60, [
  { caption: 'ядро работает', fill: C.check.tint, stroke: C.check.line },
  { caption: 'человек решает', fill: C.human.tint, stroke: C.human.line },
  { caption: 'очередь мест', fill: C.panel.tint, stroke: C.panel.line },
  { caption: 'что ядро помнит', fill: C.store.tint, stroke: C.store.line },
  { caption: 'границы', fill: C.warn.tint, stroke: C.warn.line },
  { caption: 'значок — чья это коробка', fill: '#FFFFFF', stroke: C.check.line },
  { caption: 'порядок', edgeColour: FLOW.fwd },
  { caption: 'данные', edgeColour: FLOW.data },
  { caption: 'обход по классу', edgeColour: FLOW.back, dashed: true },
]);

// ─── Этап 12: доска, перехват, окно лимита, полосы групп ────────────────────

/** Стрелка по ряду одной высоты: из правого края в левый на трети высоты — ровно, без ступенек. */
function rowLink(p, from, to, label, colour) {
  link(p, from, to, label, { colour, exit: [1, 0.3], entry: [0, 0.3] });
}

/** Стрелка вниз по одной колонке. */
function downLink(p, from, to, label, colour, dashed = false) {
  link(p, from, to, label, { colour, dashed, exit: [0.5, 1], entry: [0.5, 0] });
}

// ─── Страница 4: доска ──────────────────────────────────────────────────────

const p4 = newPage('Доска', 'p4');
heading(
  p4,
  60,
  30,
  'Доска: от записи до MR',
  'Запись ждёт во «Входящих» и в «Очереди»; голову очереди ядро запускает само, когда пределы доски это позволяют. Стадию задачи двигает журнал ядра, а не руки.',
  1570,
);

const [bIn] = evenRow(p4, 150, [
  [
    'b:in',
    0,
    {
      pal: C.human,
      icon: 'shape=card',
      iconText: 'вы',
      title: 'Откуда записи',
      lines: [
        'Экран запуска — «В очередь» вместо оценки сразу.',
        'Группа — одна запись; «Импорт пунктов» — прежний «Путь» как сценарий.',
        'Трекер и форж — сами, во «Входящие»; Telegram — /task; «Тесты» — «На доску».',
      ],
    },
  ],
  [
    'b:queue',
    1,
    {
      pal: C.panel,
      title: 'Входящие и Очередь',
      lines: [
        'Во «Входящих» запись разбирают: «В очередь» или «Отклонить».',
        'В «Очереди» записи стоят по порядку; первая стартует первой.',
      ],
    },
  ],
  [
    'b:start',
    2,
    {
      pal: C.check,
      icon: 'shape=hexagon',
      iconText: 'ядро',
      title: 'Старт головы очереди',
      lines: [
        'Только пока в работе меньше предела (1, 2, 4 или 6; умолчание 2).',
        'Доска не на паузе, за местные сутки стартов меньше предела, никто не ждёт ответа, если так настроено.',
      ],
    },
  ],
  [
    'b:stages',
    3,
    {
      pal: C.check,
      title: 'Стадии по журналу',
      lines: [
        'Разбор, Работа, Ревью, Проверка, Готово к MR, MR, Влито.',
        'Карточка, которой нужен человек, видна и в фильтре «Ждёт вас».',
      ],
    },
  ],
]);

const B2 = bIn.y + bIn.h + 110;
const [bConfig] = evenRow(p4, B2, [
  [
    'b:config',
    1,
    {
      pal: C.store,
      icon: 'shape=cylinder3;size=6',
      iconText: 'board',
      title: 'Раздел настроек «board»',
      lines: [
        'Пределы и остановка по умолчанию — «до MR».',
        'Раздел не принят — действуют умолчания, над доской плашка «Умолчания» с причиной.',
      ],
    },
  ],
  [
    'b:refused',
    2,
    {
      pal: C.warn,
      title: 'Старт не удался',
      lines: [
        'Карточка возвращается во «Входящие» с причиной ядра.',
        'Место и суточный старт не потрачены.',
      ],
    },
  ],
  [
    'b:window',
    3,
    {
      pal: C.panel,
      title: 'Окно карточки',
      lines: [
        'Факты задачи, вопросы, которые её держат, предложение окна лимита, ручное вмешательство.',
        '«Где остановиться»: до плана, до MR, до конца; после MR не меняется.',
      ],
    },
  ],
]);

rowLink(p4, 'b:in', 'b:queue', 'запись', FLOW.human);
rowLink(p4, 'b:queue', 'b:start', 'голова', FLOW.fwd);
rowLink(p4, 'b:start', 'b:stages', 'задача', FLOW.fwd);
downLink(p4, 'b:start', 'b:refused', 'отказ', FLOW.back, true);
downLink(p4, 'b:stages', 'b:window', 'щелчок', FLOW.human);
link(p4, 'b:config', 'b:start', 'пределы', {
  colour: FLOW.data,
  dashed: true,
  exit: [1, 0.3],
  entry: [0, 0.75],
  // Вверх — по середине промежутка между колонками, а не по краю карточки отказа.
  points: [
    { x: bConfig.x + bConfig.w + 50, y: bConfig.y + bConfig.h * 0.3 },
    { x: bConfig.x + bConfig.w + 50, y: bIn.y + bIn.h * 0.75 },
  ],
});

routeEdges(p4);
legend(p4, 60, bottomOf(p4) + 60, [
  { caption: 'человек решает', fill: C.human.tint, stroke: C.human.line },
  { caption: 'ядро работает', fill: C.check.tint, stroke: C.check.line },
  { caption: 'что видно на доске', fill: C.panel.tint, stroke: C.panel.line },
  { caption: 'настройка ядра', fill: C.store.tint, stroke: C.store.line },
  { caption: 'отказ', fill: C.warn.tint, stroke: C.warn.line },
  { caption: 'значок — чья это коробка', fill: '#FFFFFF', stroke: C.check.line },
  { caption: 'действие человека', edgeColour: FLOW.human },
  { caption: 'порядок', edgeColour: FLOW.fwd },
  { caption: 'данные', edgeColour: FLOW.data, dashed: true },
  { caption: 'возврат', edgeColour: FLOW.back, dashed: true },
]);

// ─── Страница 5: ручное вмешательство ──────────────────────────────────────

const p5 = newPage('Ручное вмешательство', 'p5');
heading(
  p5,
  60,
  30,
  'Взять вручную и вернуть ядру',
  'Перехват ставит задачу на безопасной точке и отдаёт её вам; возврат продолжает с прерванного шага. Доработка словами задачу не останавливает.',
  1570,
);

const [tRun, , , tBack] = evenRow(p5, 150, [
  [
    't:run',
    0,
    {
      pal: C.check,
      icon: 'shape=process',
      iconText: 'ядро',
      title: 'Задача идёт',
      lines: ['Шаг работает в копии задачи; карточка в своей стадии.'],
    },
  ],
  [
    't:take',
    1,
    {
      pal: C.human,
      title: '«Взять вручную»',
      lines: [
        'Ядро встаёт на ближайшей безопасной точке.',
        'Место в работе освобождается, карточка — «ведёт человек».',
      ],
    },
  ],
  [
    't:copy',
    2,
    {
      pal: C.human,
      icon: 'shape=card',
      iconText: 'вы',
      title: 'Работа в копии',
      lines: ['Сами или в чате «Открыть чат»: ему дана правка только этой копии.'],
    },
  ],
  [
    't:back',
    3,
    {
      pal: C.human,
      title: '«Вернуть ядру»',
      lines: [
        'Заметка «Что сделано» уходит следующему шагу.',
        'Чат перехвата закрывается первым, затем ядро продолжает с прерванного шага.',
      ],
    },
  ],
]);

const T2 = tRun.y + tRun.h + 110;
const [tRework, , tDone] = evenRow(p5, T2, [
  [
    't:rework',
    0,
    {
      pal: C.human,
      title: '«На доработку»',
      lines: ['Текст «Что доработать» — без перехвата.'],
    },
  ],
  [
    't:running',
    1,
    {
      pal: C.check,
      title: 'Задача ещё идёт',
      lines: ['Сообщение получит текущий шаг на ближайшей границе хода.'],
    },
  ],
  [
    't:done',
    2,
    {
      pal: C.check,
      title: 'Задача готова, MR открыт',
      lines: ['Открывается задача ответов по этому MR с вашим текстом.'],
    },
  ],
]);

rowLink(p5, 't:run', 't:take', 'перехват', FLOW.human);
rowLink(p5, 't:take', 't:copy', 'копия ваша', FLOW.fwd);
rowLink(p5, 't:copy', 't:back', 'готово', FLOW.human);
link(p5, 't:back', 't:run', 'продолжает с прерванного шага', {
  colour: FLOW.back,
  dashed: true,
  exit: [0.5, 1],
  entry: [0.5, 1],
  points: [
    { x: tBack.cx, y: tBack.y + tBack.h + 50 },
    { x: tRun.cx, y: tBack.y + tBack.h + 50 },
  ],
});
rowLink(p5, 't:rework', 't:running', 'идёт', FLOW.fwd);
link(p5, 't:rework', 't:done', 'готово', {
  colour: FLOW.fwd,
  exit: [0.5, 1],
  entry: [0.5, 1],
  points: [
    { x: tRework.cx, y: tRework.y + tRework.h + 40 },
    { x: tDone.cx, y: tRework.y + tRework.h + 40 },
  ],
});

routeEdges(p5);
legend(p5, 60, bottomOf(p5) + 80, [
  { caption: 'человек решает', fill: C.human.tint, stroke: C.human.line },
  { caption: 'ядро работает', fill: C.check.tint, stroke: C.check.line },
  { caption: 'значок — чья это коробка', fill: '#FFFFFF', stroke: C.check.line },
  { caption: 'действие человека', edgeColour: FLOW.human },
  { caption: 'порядок', edgeColour: FLOW.fwd },
  { caption: 'возврат ядру', edgeColour: FLOW.back, dashed: true },
]);

// ─── Страница 6: окно лимита ────────────────────────────────────────────────

const p6 = newPage('Окно лимита', 'p6');
heading(
  p6,
  60,
  30,
  'Окно лимита: чат и задача ядра',
  'Маршрут отказал по лимиту — ни чат, ни задача сами маршрут не меняют. Ждать сброса можно без кликов, перевести — одним кликом.',
  1570,
);

const [lChat] = evenRow(p6, 150, [
  [
    'w:chat',
    0,
    {
      pal: C.panel,
      icon: 'shape=card',
      iconText: 'чат',
      title: 'Сообщение в чате',
      lines: ['Подписка ответила отказом по окну лимита.'],
    },
  ],
  [
    'w:card',
    1,
    {
      pal: C.panel,
      title: 'Карточка лимита',
      lines: [
        'В ленте разговора: когда окно откроется и чем перевести.',
        'В шапке — время сброса; карточка уходит с первым ответом после сброса.',
      ],
    },
  ],
  [
    'w:wait',
    2,
    {
      pal: C.check,
      title: '«Ждать сброса»',
      lines: ['После сброса последнее сообщение уйдёт ещё раз — один раз, само.'],
    },
  ],
  [
    'w:carry',
    3,
    {
      pal: C.human,
      title: 'Перевести кликом',
      lines: [
        '«Другая модель» или «Перенести в» любой CLI с входом, кроме своего.',
        'Перенос отменяет задачу ядра старого разговора, если там ждал повтор.',
      ],
    },
  ],
]);

const W2 = lChat.y + lChat.h + 110;
const [lStep] = evenRow(p6, W2, [
  [
    'w:step',
    0,
    {
      pal: C.check,
      icon: 'shape=process',
      iconText: 'ядро',
      title: 'Шаг задачи',
      lines: ['Маршрут отказал по своему окну.'],
    },
  ],
  [
    'w:task',
    1,
    {
      pal: C.panel,
      title: 'Карточка «ждёт окна»',
      lines: ['Стоит в «Ждёт вас»; в окне карточки — когда окно откроется и почему стоит.'],
    },
  ],
  [
    'w:reset',
    2,
    {
      pal: C.check,
      title: 'Окно открылось',
      lines: ['Задача продолжает сама, тем же маршрутом.'],
    },
  ],
  [
    'w:move',
    3,
    {
      pal: C.human,
      title: 'Перевести задачу',
      lines: ['Кнопки окна карточки: другой CLI или другая модель — командой ядру.'],
    },
  ],
]);

rowLink(p6, 'w:chat', 'w:card', 'отказ', FLOW.data);
rowLink(p6, 'w:card', 'w:wait', 'ничего не делать', FLOW.fwd);
rowLink(p6, 'w:step', 'w:task', 'отказ', FLOW.data);
rowLink(p6, 'w:task', 'w:reset', 'сброс', FLOW.fwd);
// «Не ждать» — вторая ветка той же карточки, а не шаг после сброса: идёт под рядом.
const under = (from, to, row, label) =>
  link(p6, from, to, label, {
    colour: FLOW.human,
    exit: [0.5, 1],
    entry: [0.5, 1],
    points: [
      { x: p6.V.get(from).cx, y: row.y + row.h + 45 },
      { x: p6.V.get(to).cx, y: row.y + row.h + 45 },
    ],
  });
under('w:card', 'w:carry', lChat, 'не ждать');
under('w:task', 'w:move', lStep, 'не ждать');

routeEdges(p6);
legend(p6, 60, bottomOf(p6) + 90, [
  { caption: 'что видно на экране', fill: C.panel.tint, stroke: C.panel.line },
  { caption: 'само, без кликов', fill: C.check.tint, stroke: C.check.line },
  { caption: 'человек решает', fill: C.human.tint, stroke: C.human.line },
  { caption: 'значок — чья это коробка', fill: '#FFFFFF', stroke: C.check.line },
  { caption: 'отказ маршрута', edgeColour: FLOW.data },
  { caption: 'порядок', edgeColour: FLOW.fwd },
  { caption: 'действие человека', edgeColour: FLOW.human },
]);

// ─── Страница 7: полосы групп ───────────────────────────────────────────────

const p7 = newPage('Полосы групп', 'p7');
heading(
  p7,
  60,
  30,
  'Группы на доске',
  'Группа больше не отдельная страница: её задачи идут по той же доске, полосой на группу. Прежние запуски видны только для чтения, прежний «Путь» переносится сценарием.',
  1570,
);

const [gEntry] = evenRow(p7, 150, [
  [
    'g:entry',
    0,
    {
      pal: C.human,
      icon: 'shape=card',
      iconText: 'вы',
      title: 'Группа «В очередь»',
      lines: ['Несколько пунктов на экране запуска — одна запись доски.'],
    },
  ],
  [
    'g:tasks',
    1,
    {
      pal: C.check,
      icon: 'shape=hexagon',
      iconText: 'ядро',
      title: 'Старт группы',
      lines: ['Запись становится N задачами под одним номером группы.'],
    },
  ],
  [
    'g:lanes',
    2,
    {
      pal: C.panel,
      title: '«По группам»',
      lines: [
        'Полоса на группу с теми же столбцами; кнопки групп сужают доску до одной.',
        'Число открытых полос — в меню и на «Обзоре».',
      ],
    },
  ],
  [
    'g:closed',
    3,
    {
      pal: C.panel,
      title: '«Закрытые»',
      lines: [
        'Закрытые задачи и прежние запуски групп — только чтение.',
        'Ядро прежние запуски не подхватывает.',
      ],
    },
  ],
]);

const G2 = gEntry.y + gEntry.h + 110;
const [, , gScenario] = evenRow(p7, G2, [
  [
    'g:old',
    0,
    {
      pal: C.store,
      icon: 'shape=cylinder3;size=6',
      iconText: 'группы',
      title: 'Прежняя группа с «Путём»',
      lines: ['Шаги «Пути» по порядку.'],
    },
  ],
  [
    'g:import',
    1,
    {
      pal: C.human,
      title: '«Импорт пунктов»',
      lines: ['Выбрать группу, просмотреть шаги сценария, сохранить.'],
    },
  ],
  [
    'g:scenario',
    2,
    {
      pal: C.store,
      title: 'Сценарий в библиотеке ядра',
      lines: [
        'Шаги «Пути» плюс проверка и публикация ядра.',
        'Открывается экран запуска с ним — дальше «В очередь» или «Оценить».',
      ],
    },
  ],
]);

rowLink(p7, 'g:entry', 'g:tasks', 'старт', FLOW.fwd);
rowLink(p7, 'g:tasks', 'g:lanes', 'карточки', FLOW.data);
rowLink(p7, 'g:lanes', 'g:closed', 'закрыта', FLOW.fwd);
rowLink(p7, 'g:old', 'g:import', 'выбор', FLOW.human);
rowLink(p7, 'g:import', 'g:scenario', 'сохранить', FLOW.fwd);
link(p7, 'g:scenario', 'g:entry', 'экран запуска', {
  colour: FLOW.back,
  dashed: true,
  exit: [0.5, 1],
  entry: [0.5, 1],
  points: [
    { x: gScenario.cx, y: gScenario.y + gScenario.h + 50 },
    { x: gEntry.x - 30, y: gScenario.y + gScenario.h + 50 },
    { x: gEntry.x - 30, y: gEntry.y + gEntry.h + 50 },
    { x: gEntry.cx, y: gEntry.y + gEntry.h + 50 },
  ],
});

routeEdges(p7);
legend(p7, 60, bottomOf(p7) + 80, [
  { caption: 'человек решает', fill: C.human.tint, stroke: C.human.line },
  { caption: 'ядро работает', fill: C.check.tint, stroke: C.check.line },
  { caption: 'что видно на доске', fill: C.panel.tint, stroke: C.panel.line },
  { caption: 'что хранится', fill: C.store.tint, stroke: C.store.line },
  { caption: 'значок — чья это коробка', fill: '#FFFFFF', stroke: C.check.line },
  { caption: 'порядок', edgeColour: FLOW.fwd },
  { caption: 'данные', edgeColour: FLOW.data },
  { caption: 'действие человека', edgeColour: FLOW.human },
  { caption: 'назад к запуску', edgeColour: FLOW.back, dashed: true },
]);

// ─── Страница 8: входящие из трекера ───────────────────────────────────────

const p8 = newPage('Входящие из трекера', 'p8');
heading(
  p8,
  60,
  30,
  'Входящие: от тикета до MR',
  'Ядро само опрашивает источники и кладёт новые тикеты во «Входящие» — по записи на тикет. Писать в тикет оно может одну строку и только с вашего разрешения из панели или с телефона.',
  1570,
);

const [iSrc] = evenRow(p8, 150, [
  [
    'i:src',
    0,
    {
      pal: C.store,
      icon: 'shape=cylinder3;size=6',
      iconText: 'трекер',
      title: 'Источники',
      lines: [
        'Jira: метки, «назначенные на меня» или свой JQL.',
        'GitLab: задачи, MR на ревью, мои MR с обсуждениями. GitHub — нет.',
      ],
    },
  ],
  [
    'i:read',
    1,
    {
      pal: C.check,
      icon: 'shape=hexagon',
      iconText: 'ядро',
      title: 'Опрос и поиск',
      lines: [
        'Опрос раз в N минут; «Найти в трекере» — по кнопке.',
        'Запрос судит трекер, модель его не видит.',
      ],
    },
  ],
  [
    'i:inbox',
    2,
    {
      pal: C.panel,
      title: '«Входящие» доски',
      lines: [
        'Одна запись на тикет: повтор не дублирует.',
        'Сценарий — по виду тикета; сменить можно до старта.',
      ],
    },
  ],
  [
    'i:mr',
    3,
    {
      pal: C.check,
      icon: 'shape=hexagon',
      iconText: 'ядро',
      title: 'Работа и MR',
      lines: [
        'Старт по пределам доски, дальше — стадии по журналу.',
        'MR открыт — карточка в «MR открыт».',
      ],
    },
  ],
]);

const I2 = iSrc.y + iSrc.h + 110;
evenRow(p8, I2, [
  [
    'i:unread',
    1,
    {
      pal: C.warn,
      title: 'Источник не ответил',
      lines: [
        'Список длиннее 500, нет доступа, 429 — записи доски не трогаются.',
        'Retry-After — источник ждёт этот срок.',
      ],
    },
  ],
  [
    'i:queue',
    2,
    {
      pal: C.human,
      icon: 'shape=card',
      iconText: 'вы',
      title: 'В очередь',
      lines: ['Вы — «В очередь» или «Отклонить».', 'Или «Сам в очередь» у источника (выключено).'],
    },
  ],
  [
    'i:write',
    3,
    {
      pal: C.human,
      icon: 'shape=card',
      iconText: 'вы',
      title: 'Запись в тикет',
      lines: [
        '«Ответ в тикет» включён — вопрос «Разрешить комментарий».',
        'Отпускают только панель или телефон; из Telegram — нет.',
      ],
    },
  ],
]);

rowLink(p8, 'i:src', 'i:read', 'тикеты', FLOW.data);
rowLink(p8, 'i:read', 'i:inbox', 'новые', FLOW.fwd);
rowLink(p8, 'i:inbox', 'i:mr', 'старт', FLOW.fwd);
downLink(p8, 'i:read', 'i:unread', 'отказ', FLOW.back, true);
downLink(p8, 'i:inbox', 'i:queue', 'разбор', FLOW.human);
downLink(p8, 'i:mr', 'i:write', 'вопрос', FLOW.human);

routeEdges(p8);
legend(p8, 60, bottomOf(p8) + 60, [
  { caption: 'человек решает', fill: C.human.tint, stroke: C.human.line },
  { caption: 'ядро работает', fill: C.check.tint, stroke: C.check.line },
  { caption: 'что видно на доске', fill: C.panel.tint, stroke: C.panel.line },
  { caption: 'внешняя система', fill: C.store.tint, stroke: C.store.line },
  { caption: 'отказ', fill: C.warn.tint, stroke: C.warn.line },
  { caption: 'значок — чья это коробка', fill: '#FFFFFF', stroke: C.check.line },
  { caption: 'порядок', edgeColour: FLOW.fwd },
  { caption: 'данные', edgeColour: FLOW.data },
  { caption: 'действие человека', edgeColour: FLOW.human },
  { caption: 'отказ', edgeColour: FLOW.back, dashed: true },
]);

// ─── Страница 9: связанные карточки ─────────────────────────────────────────

const p9 = newPage('Связанные карточки', 'p9');
heading(
  p9,
  60,
  30,
  'Связанные карточки: несколько тикетов — одна задача',
  'Ядро только подсказывает, какие записи «Входящих» связаны. Объединяет человек ходом из окна записи; ядро проверяет ход и либо складывает записи в одну, либо отказывает с причиной.',
  1570,
);

const [rFacts] = evenRow(p9, 150, [
  [
    'r:facts',
    0,
    {
      pal: C.store,
      icon: 'shape=cylinder3;size=6',
      iconText: 'трекер',
      title: 'Факты тикетов',
      lines: [
        'Общий эпик или родитель, связь задач, путь в обоих тикетах.',
        'Метка, автор, заголовок — не связь.',
      ],
    },
  ],
  [
    'r:hint',
    1,
    {
      pal: C.check,
      icon: 'shape=hexagon',
      iconText: 'ядро',
      title: 'Подсказка',
      lines: ['Значок «связано: N» на плитке.', 'Само ядро не объединяет никогда.'],
    },
  ],
  [
    'r:pick',
    2,
    {
      pal: C.human,
      icon: 'shape=card',
      iconText: 'вы',
      title: 'Выбор в окне записи',
      lines: [
        'Все связанные отмечены по умолчанию.',
        'Не больше 15 к этой записи — дальше отметки заперты.',
      ],
    },
  ],
  [
    'r:task',
    3,
    {
      pal: C.panel,
      title: 'Одна задача',
      lines: [
        'Отмеченные сложены в эту запись со всеми тикетами.',
        'Сложенные опросом обратно не приходят.',
      ],
    },
  ],
]);

const R2 = rFacts.y + rFacts.h + 110;
evenRow(p9, R2, [
  [
    'r:refused',
    2,
    {
      pal: C.warn,
      title: 'Отказ ядра',
      lines: [
        'Запись уже в очереди, запись MR, нет тикета.',
        'Строка по-русски с ключом тикета; доска не тронута.',
      ],
    },
  ],
]);

rowLink(p9, 'r:facts', 'r:hint', 'связи', FLOW.data);
rowLink(p9, 'r:hint', 'r:pick', 'значок', FLOW.fwd);
rowLink(p9, 'r:pick', 'r:task', '«Объединить»', FLOW.human);
downLink(p9, 'r:pick', 'r:refused', 'отказ', FLOW.back, true);

routeEdges(p9);
legend(p9, 60, bottomOf(p9) + 60, [
  { caption: 'человек решает', fill: C.human.tint, stroke: C.human.line },
  { caption: 'ядро работает', fill: C.check.tint, stroke: C.check.line },
  { caption: 'что видно на доске', fill: C.panel.tint, stroke: C.panel.line },
  { caption: 'внешняя система', fill: C.store.tint, stroke: C.store.line },
  { caption: 'отказ', fill: C.warn.tint, stroke: C.warn.line },
  { caption: 'порядок', edgeColour: FLOW.fwd },
  { caption: 'данные', edgeColour: FLOW.data },
  { caption: 'действие человека', edgeColour: FLOW.human },
  { caption: 'отказ', edgeColour: FLOW.back, dashed: true },
]);

// ─── Страница 10: лестница делегирования ────────────────────────────────────

const p10 = newPage('Лестница делегирования', 'p10');
heading(
  p10,
  60,
  30,
  'Лестница делегирования: как кусок идёт к делегату и назад',
  'Суд на провайдере по умолчанию (D) решает по каждому куску отдельно. Ступени идут в порядке хода: L1, L2, L4, L3, L5. Любая красная возвращает кусок на D, все зелёные — принимают его.',
  1570,
);

const [dPiece, dCourt, , dL1] = evenRow(p10, 150, [
  [
    'x:piece',
    0,
    {
      pal: C.panel,
      title: 'Кусок плана',
      lines: [
        'Единица плана: механика с полным договором или реализация. У куска свои пути и своя проверка договора. Реализацию суд отдаёт, только когда она отмечена у строки (delegation.implement), задача класса S и пол куска не ниже strong.',
        'Без полного договора (файлы, интерфейс, проверка) механика судится как реализация.',
        'План и ревью не делегируются.',
      ],
    },
  ],
  [
    'x:court',
    1,
    {
      pal: C.check,
      icon: 'shape=hexagon',
      iconText: 'суд D',
      title: 'Суд «отдать или оставить»',
      lines: [
        'Класс модели делегата не ниже пола куска.',
        'Риск куска R0–R3: отдаётся не выше R1, пути неизвестны — R2.',
        'Своя проверка договора из реестра покрывает все пути куска.',
      ],
    },
  ],
  [
    'x:delegate',
    2,
    {
      pal: C.cli,
      icon: 'shape=process',
      iconText: 'делегат',
      title: 'Делегат пишет кусок',
      lines: [
        'Модель из отмеченной строки «Кто какие роли несёт»: своя модель или другой CLI.',
        'Работает в копии единицы и правит только пути куска.',
        'Кусок отдаётся один раз: правка и повтор единицы идут на D.',
      ],
    },
  ],
  [
    'x:l1',
    3,
    {
      pal: C.check,
      title: 'L1 · Проверки шага',
      lines: [
        'Своя проверка куска из договора плана зелёная.',
        'Нет промежуточной проверки шага — кусок не отдаётся.',
        'Красная проверка — возврат на D.',
      ],
    },
  ],
]);

const D2 = dPiece.y + dPiece.h + 70;
const [dHandOff, dKeep] = [
  card(p10, 'x:handoff', sx(0), D2, SW, {
    pal: C.cli,
    icon: 'shape=process',
    iconText: 'сессия',
    title: 'Передача из сессии (hand_off)',
    lines: [
      'Шаг правки сам называет кусок: что сделать, от 1 до 50 путей своей единицы (без масок) и проверку договора; сверка с реестром проверок идёт, только когда реестр настроен, иначе проверка не сверяется.',
      'Ответ сразу — номер передачи; «готово» шага не принимается, пока передача открыта; «упёрся, дальше не могу» принимается.',
    ],
  }),
  card(p10, 'x:keep', sx(1), D2, SW, {
    pal: C.group,
    title: 'Остаётся у D',
    lines: [
      'Основные причины: делегирование выключено, договор неполон, у куска нет своих путей или они не покрыты проверкой, риск выше R1, нет делегата или его класс ниже пола, у шага нет промежуточной проверки, кусок закреплён человеком, единица уже отдавалась, ожидаемая экономия не больше нуля. Полный список и причина куска — в решении «Делегирование».',
    ],
  }),
];

// Ступени L2…L5 — в порядке хода, одной высоты: стопка без ступенек.
const rungSpecs = [
  [
    'x:l2',
    {
      pal: C.check,
      title: 'L2 · Свои пути',
      lines: [
        'Правка только в путях куска; вне них — отказ «delegated-scope» до ревью.',
        'Следом растяжка (.skip, удалённый тест, ключ доступа, путь риска) и проверка по виду файлов.',
      ],
    },
  ],
  [
    'x:l4',
    {
      pal: C.check,
      title: 'L4 · Мутанты',
      lines: [
        'В изменённые делегатом строки вносятся порчи. Выживший мутант или тест, красный до порчи, — отказ.',
        'Нечего судить или мутатор занят — «не прогнана», кусок не возвращается.',
      ],
    },
  ],
  [
    'x:l3',
    {
      pal: C.check,
      title: 'L3 · Статические проверки',
      lines: [
        'Линт и проверка типов реестра копии, суженные до тронутых единиц; красная — «delegated-static-red».',
        'Нечего судить — сигнал «delegate-static-not-run», кусок не возвращается.',
      ],
    },
  ],
  [
    'x:l5',
    {
      pal: C.check,
      title: 'L5 · Ревью на D',
      lines: [
        'Ревью на провайдере по умолчанию ревьюером не ниже класса автора.',
        'Красное ревью — тот же возврат на D, что у любой ступени.',
      ],
    },
  ],
];
const RUNG_H = Math.max(...rungSpecs.map(([, spec]) => cardH(spec, SW)));
const rungs = rungSpecs.map(([id, spec], i) =>
  card(p10, id, sx(3), dL1.y + dL1.h + 60 + i * (RUNG_H + 60), SW, { ...spec, h: RUNG_H }),
);
const dL5 = rungs[rungs.length - 1];

card(p10, 'x:ok', sx(3), dL5.y + dL5.h + 60, SW, {
  pal: C.human,
  title: 'Кусок принят',
  lines: [
    'Все ступени зелёные: единица идёт дальше, как любая другая, общая сборка без изменений.',
  ],
});

const backSpec = {
  pal: C.warn,
  title: 'Возврат на D (delegated-failure)',
  lines: [
    'Любая красная ступень или ответ делегата без исхода.',
    'Кусок переделывает D на верхнем выборе в свежем сеансе; черновик делегата выбрасывается, единица больше не отдаётся.',
    'Обучение записывает попытку пробой первого прохода делегата, счёт экономии вычитает повтор и показывает возврат со знаком.',
  ],
};
const rungsMid = (rungs[0].y + dL5.y + dL5.h) / 2;
const dBack = card(p10, 'x:back', sx(2), rungsMid - cardH(backSpec, SW) / 2, SW, backSpec);

rowLink(p10, 'x:piece', 'x:court', 'кусок', FLOW.fwd);
link(p10, 'x:handoff', 'x:court', 'передача', {
  colour: FLOW.fwd,
  exit: [1, 0.5],
  entry: [0, 0.8],
  // Вертикаль — по середине зазора между колонками, а не по краю карточки «Кусок плана».
  points: [
    { x: sx(0) + SW + GAP / 2, y: dHandOff.cy },
    { x: sx(0) + SW + GAP / 2, y: dCourt.y + dCourt.h * 0.8 },
  ],
});
rowLink(p10, 'x:court', 'x:delegate', 'отдать', FLOW.fwd);
rowLink(p10, 'x:delegate', 'x:l1', 'правка', FLOW.data);
downLink(p10, 'x:court', 'x:keep', 'оставить', FLOW.back, true);
downLink(p10, 'x:l1', 'x:l2', 'зелёная', FLOW.fwd);
downLink(p10, 'x:l2', 'x:l4', 'зелёная', FLOW.fwd);
downLink(p10, 'x:l4', 'x:l3', 'зелёная', FLOW.fwd);
downLink(p10, 'x:l3', 'x:l5', 'зелёная', FLOW.fwd);
downLink(p10, 'x:l5', 'x:ok', 'зелёная', FLOW.fwd);

// Красные ступени сходятся в общую шину между колонками и входят в «Возврат на D» одной линией.
const xBus = sx(3) - GAP / 2;
for (const id of ['x:l1', ...rungs.map((v) => v.id)]) {
  const from = p10.V.get(id);
  const fy = id === 'x:l1' ? from.y + from.h * 0.85 : from.cy;
  link(p10, id, 'x:back', 'красная', {
    colour: FLOW.back,
    dashed: true,
    exit: [0, id === 'x:l1' ? 0.85 : 0.5],
    entry: [1, 0.5],
    points: [
      { x: xBus, y: fy },
      { x: xBus, y: dBack.cy },
    ],
  });
}

routeEdges(p10);
legend(p10, 60, dKeep.y + dKeep.h + 80, [
  { caption: 'суд и ступени ядра', fill: C.check.tint, stroke: C.check.line },
  { caption: 'кусок и откуда он пришёл', fill: C.panel.tint, stroke: C.panel.line },
  { caption: 'пишет делегат или сессия', fill: C.cli.tint, stroke: C.cli.line },
  { caption: 'остаётся у D', fill: C.group.tint, stroke: C.group.line },
  { caption: 'принят', fill: C.human.tint, stroke: C.human.line },
  { caption: 'возврат на D', fill: C.warn.tint, stroke: C.warn.line },
  { caption: 'значок — чья это коробка', fill: '#FFFFFF', stroke: C.check.line },
  { caption: 'порядок', edgeColour: FLOW.fwd },
  { caption: 'правка делегата', edgeColour: FLOW.data },
  { caption: 'оставить, красная ступень', edgeColour: FLOW.back, dashed: true },
]);

// ─── Страница 11: слияние планов ────────────────────────────────────────────

const p11 = newPage('Слияние планов', 'p11');
heading(
  p11,
  60,
  30,
  'Слияние планов: кандидаты от других CLI и суд на провайдере по умолчанию',
  'Выключено по умолчанию. Включённое при создании задачи слияние работает только у задач классов L и XL: до плана идут кандидаты, план пишет судья, на деление уходят только его куски.',
  1570,
);

const [fTask] = evenRow(p11, 150, [
  [
    'f:task',
    0,
    {
      pal: C.panel,
      title: 'Задача L или XL',
      lines: [
        'Выключатель «Слияние планов» в «Подробно» ведения; до трёх планировщиков: Claude или Qwen Code на своей модели, Qwen Code на своём входе.',
        'Настройка закрепляется при создании задачи.',
      ],
    },
  ],
  [
    'f:cands',
    1,
    {
      pal: C.cli,
      icon: 'shape=process',
      iconText: 'CLI',
      title: 'Кандидаты C1…C3',
      lines: [
        'По сеансу плана на каждого планировщика, по очереди.',
        'Только чтение, не дольше 20 минут, без повторов; каждый — лишний сеанс, цена названа в оценке.',
      ],
    },
  ],
  [
    'f:judge',
    2,
    {
      pal: C.check,
      icon: 'shape=hexagon',
      iconText: 'суд D',
      title: 'План на D — судья',
      lines: [
        'Шаг плана остаётся у провайдера по умолчанию; планы кандидатов — в его брифе как чужие данные.',
        'Вызов завершения плана называет вердикт и от одной до восьми причин.',
      ],
    },
  ],
  [
    'f:verdict',
    3,
    {
      pal: C.check,
      title: 'Вердикт',
      lines: [
        'Выбрать: куски одного кандидата без правок. Слить: куски кандидатов (один или несколько), судья называет из каких. Свой: все отклонены.',
        'Строка fusion.judged ложится в журнал перед заявлением плана.',
      ],
    },
  ],
]);

const F2 = fTask.y + fTask.h + 70;
const fRow2 = [
  [
    'f:skip',
    0,
    {
      pal: C.group,
      title: 'Класс M и ниже',
      lines: [
        'Кандидатов нет: их шаги стоят пропущенными, причина названа в решении.',
        'То же при ещё не решённом классе.',
      ],
    },
  ],
  [
    'f:fail',
    1,
    {
      pal: C.warn,
      title: 'Кандидат упал',
      lines: [
        'Слот закрывается и называется судье; задача идёт дальше.',
        'Упали все — план идёт обычным путём, без вердикта.',
      ],
    },
  ],
  [
    'f:split',
    3,
    {
      pal: C.human,
      title: 'Деление',
      lines: ['Идут только куски судьи; куски кандидатов — никогда.'],
    },
  ],
];
const fH = Math.max(...fRow2.map(([, , spec]) => cardH(spec, SW)));
const [fSkip] = fRow2.map(([id, col, spec]) => card(p11, id, sx(col), F2, SW, { ...spec, h: fH }));

rowLink(p11, 'f:task', 'f:cands', 'L, XL', FLOW.fwd);
rowLink(p11, 'f:cands', 'f:judge', 'планы', FLOW.data);
rowLink(p11, 'f:judge', 'f:verdict', 'вердикт', FLOW.fwd);
downLink(p11, 'f:task', 'f:skip', 'M и ниже', FLOW.back, true);
downLink(p11, 'f:cands', 'f:fail', 'сбой слота', FLOW.back, true);
downLink(p11, 'f:verdict', 'f:split', 'куски судьи', FLOW.fwd);

routeEdges(p11);
legend(p11, 60, fSkip.y + fSkip.h + 80, [
  { caption: 'настройка и задача', fill: C.panel.tint, stroke: C.panel.line },
  { caption: 'пишут другие CLI', fill: C.cli.tint, stroke: C.cli.line },
  { caption: 'суд ядра', fill: C.check.tint, stroke: C.check.line },
  { caption: 'кандидатов нет', fill: C.group.tint, stroke: C.group.line },
  { caption: 'сбой слота', fill: C.warn.tint, stroke: C.warn.line },
  { caption: 'деление', fill: C.human.tint, stroke: C.human.line },
  { caption: 'порядок', edgeColour: FLOW.fwd },
  { caption: 'планы кандидатов', edgeColour: FLOW.data },
  { caption: 'нет кандидатов, сбой', edgeColour: FLOW.back, dashed: true },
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

const all = [p1, p2, p3, p4, p5, p6, p7, p8, p9, p10, p11];
const sized = all.map((p) => ({ p, ...bounds(p) }));
const xml =
  '<mxfile host="app.diagrams.net" version="24.7.7">\n' +
  sized.map(({ p, w, h }) => `${pageXml(p, w, h)}\n`).join('') +
  '</mxfile>\n';

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, xml, 'utf8');
console.log(`записано ${OUT}: ${sized.map(({ w, h }) => `${w}×${h}`).join(', ')}`);
