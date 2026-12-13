/**
 * Богатая задача заглушки Jira (карточка задачи панели): вложения с настоящими байтами,
 * `expand=renderedFields,names,schema`, спринт по id схемы (облако — объект, своя установка —
 * прежняя строка `…Sprint@…[…]`), подзадачи, комментарии страницами с `renderedBody`.
 *
 * Формы взяты из документации Atlassian: облако отдаёт вложение на
 * `/rest/api/{2,3}/attachment/content/{id}` (по умолчанию 303 на адрес загрузки,
 * `redirect=false` — сами байты) и миниатюру на `/thumbnail/{id}`; у своей установки этих ручек
 * нет — байты лежат по адресу `content` из метаданных (`/secure/attachment/{id}/{имя}`).
 * В HTML описания заглушка кладёт обе формы ссылки на картинку: относительную (облако) и
 * абсолютную (своя установка) — клиент обязан понять обе.
 */
import { Buffer } from 'node:buffer';
import { Readable } from 'node:stream';

/** Поле спринта и его тип в схеме — по нему клиент находит спринт, а не по имени. */
export const SPRINT_FIELD_ID = 'customfield_10020';
export const SPRINT_SCHEMA = 'com.pyxis.greenhopper.jira:gh-sprint';

/** Картинка 1×1 PNG — настоящие байты, браузер её покажет. */
export const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

const PDF_BYTES = Buffer.from(
  '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n',
  'utf8',
);

/** svg со скриптом: если панель отдаст его встроенным, скрипт выполнится в её origin. */
const SVG_BYTES = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(document.domain)</script></svg>',
  'utf8',
);

/** Файл больше потолка встроенного показа (25 МБ) — для отказа 413. */
export const BIG_FILE_SIZE = 30 * 1024 * 1024;

/**
 * Вложения богатой задачи. `redirect` — вариант, который отвечает 303 на чужой адрес (порт
 * вызывающего): клиент обязан такой переход не исполнять.
 */
export const RICH_ATTACHMENTS = Object.freeze([
  Object.freeze({
    id: '10001',
    filename: 'screen.png',
    mimeType: 'image/png',
    base64: PNG_1X1.toString('base64'),
  }),
  Object.freeze({
    id: '10002',
    filename: 'spec.pdf',
    mimeType: 'application/pdf',
    base64: PDF_BYTES.toString('base64'),
  }),
  Object.freeze({
    id: '10003',
    filename: 'logo.svg',
    mimeType: 'image/svg+xml',
    base64: SVG_BYTES.toString('base64'),
  }),
  Object.freeze({ id: '10004', filename: 'dump.bin', mimeType: 'image/png', size: BIG_FILE_SIZE }),
  Object.freeze({
    id: '10005',
    filename: 'notes.txt',
    mimeType: 'text/plain',
    body: 'line one\nline two\n',
  }),
]);

/**
 * Описание с вредным HTML: скрипт, обработчик `onerror`, ссылка `javascript:`, картинка вложения
 * (`{{img:<id>}}` заглушка разворачивает в форму своего диалекта) и внешняя картинка.
 */
export const RICH_DESCRIPTION_HTML = [
  '<p>Steps to reproduce on <strong>PROJ</strong>:</p>',
  '<script>alert("xss-script")</script>',
  '<img src="x" onerror="alert(\'xss-onerror\')">',
  '<p><a href="javascript:alert(\'xss-href\')">open details</a> and <a href="https://tracker.example.com/docs">the guide</a></p>',
  '<p><span class="image-wrap"><img src="{{img:10001}}" alt="screen.png" style="border:0"></span></p>',
  '<p><img src="https://images.example.org/cat.png" alt="cat"></p>',
  '<table><tbody><tr><th>Field</th><td>Value</td></tr></tbody></table>',
].join('');

const commentSeeds = () =>
  Array.from({ length: 25 }, (_, i) => ({
    author: i % 2 === 0 ? 'owner' : 'agent',
    text: `Comment ${i + 1}`,
    html:
      i === 0
        ? '<p>First comment with <img src="{{img:10001}}" alt="inline"> and <b onclick="alert(1)">bold</b></p>'
        : `<p>Comment ${i + 1}</p>`,
  }));

/** Богатая задача — засев тестов карточки (`issues: [...DEFAULT_ISSUES, RICH_ISSUE]`). */
export const RICH_ISSUE = Object.freeze({
  key: 'PROJ-7',
  summary: 'Checkout fails on a saved card',
  description: 'Steps to reproduce on PROJ',
  descriptionHtml: RICH_DESCRIPTION_HTML,
  type: 'Bug',
  status: 'In Progress',
  assignee: 'agent',
  reporter: 'owner',
  priority: 'High',
  labels: ['checkout', 'agentdeck'],
  components: ['Payments'],
  parent: 'PROJ-1',
  links: [{ type: 'Blocks', key: 'PROJ-3', direction: 'outward' }],
  acceptance: ['the saved card is charged once', 'a declined card shows the reason'],
  subtasks: ['PROJ-3'],
  sprint: { id: 5, name: 'Sprint 5', state: 'active' },
  attachments: RICH_ATTACHMENTS,
  comments: commentSeeds(),
});

/** Вложение засева → запись памяти: байты известны (или размер для потока-наполнителя). */
export function normaliseAttachment(seed, fallbackAuthor) {
  if (typeof seed?.id !== 'string' || !/^\d+$/.test(seed.id))
    throw new TypeError(`stub-tracker: bad attachment id «${seed?.id}»`);
  const bytes =
    seed.base64 !== undefined
      ? Buffer.from(seed.base64, 'base64')
      : seed.body !== undefined
        ? Buffer.from(String(seed.body), 'utf8')
        : null;
  return {
    id: seed.id,
    filename: String(seed.filename ?? `file-${seed.id}`),
    mimeType: String(seed.mimeType ?? 'application/octet-stream'),
    bytes,
    size: bytes ? bytes.length : Number(seed.size ?? 0),
    redirect: seed.redirect ?? null,
    author: seed.author ?? fallbackAuthor ?? null,
  };
}

const escapeHtml = (text) =>
  String(text).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );

/** Текст → HTML, каким его отдаёт Jira без своей разметки: абзац на строку. */
export function htmlOfText(text) {
  if (!text) return null;
  return String(text)
    .split(/\r?\n/)
    .map((line) => `<p>${escapeHtml(line)}</p>`)
    .join('');
}

/** Ссылка на вложение в HTML: облако — относительный путь REST, своя установка — абсолютный `secure`. */
export function imgSrcOf(ctx, attachment) {
  if (ctx.deployment === 'cloud') return `/rest/api/3/attachment/content/${attachment.id}`;
  return `${ctx.baseUrl}/secure/attachment/${attachment.id}/${encodeURIComponent(attachment.filename)}`;
}

/** Развернуть `{{img:<id>}}` в форму диалекта. */
export function expandImages(ctx, issue, html) {
  return String(html).replace(/\{\{img:(\d+)\}\}/g, (_, id) => {
    const found = issue.attachments.find((a) => a.id === id);
    return found ? imgSrcOf(ctx, found) : `/rest/api/3/attachment/content/${id}`;
  });
}

/** Метаданные вложения, как в `fields.attachment[]`. */
export function attachmentView(ctx, issue, attachment, userView) {
  const cloud = ctx.deployment === 'cloud';
  const content = cloud
    ? `${ctx.baseUrl}/rest/api/3/attachment/content/${attachment.id}`
    : `${ctx.baseUrl}/secure/attachment/${attachment.id}/${encodeURIComponent(attachment.filename)}`;
  const image = attachment.mimeType.startsWith('image/');
  return {
    self: `${ctx.baseUrl}${ctx.apiRoot}/attachment/${attachment.id}`,
    id: attachment.id,
    filename: attachment.filename,
    author: userView(ctx, attachment.author ?? issue.reporter),
    created: ctx.state.isoAt(issue.created),
    size: attachment.size,
    mimeType: attachment.mimeType,
    content,
    ...(image
      ? {
          thumbnail: cloud
            ? `${ctx.baseUrl}/rest/api/3/attachment/thumbnail/${attachment.id}`
            : `${ctx.baseUrl}/secure/thumbnail/${attachment.id}/_thumb_${attachment.id}.png`,
        }
      : {}),
  };
}

/** Спринт: облако — массив объектов, своя установка — массив прежних строк greenhopper. */
export function sprintView(ctx, sprint) {
  if (!sprint) return null;
  const state = String(sprint.state ?? 'active');
  if (ctx.deployment === 'cloud')
    return [{ id: sprint.id, name: sprint.name, state, boardId: 1, goal: '' }];
  return [
    `com.atlassian.greenhopper.service.sprint.Sprint@1f2e3d[id=${sprint.id},rapidViewId=1,state=${state.toUpperCase()},name=${sprint.name},startDate=<null>,endDate=<null>,completeDate=<null>,sequence=${sprint.id},goal=]`,
  ];
}

/** Схема поля для `expand=schema`. */
export function schemaOf(name, acceptanceId) {
  if (name === SPRINT_FIELD_ID)
    return { type: 'array', items: 'json', custom: SPRINT_SCHEMA, customId: 10020 };
  if (name === acceptanceId)
    return {
      type: 'string',
      custom: 'com.atlassian.jira.plugin.system.customfieldtypes:textarea',
      customId: 10100,
    };
  if (name === 'attachment') return { type: 'array', items: 'attachment', system: 'attachment' };
  if (name === 'subtasks') return { type: 'array', items: 'issuelinks', system: 'subtasks' };
  if (name === 'comment') return { type: 'comments-page', system: 'comment' };
  return { type: 'string', system: name };
}

/** Все вложения сайта по id. */
export function findAttachment(state, id) {
  for (const issue of state.issues.values()) {
    const found = issue.attachments.find((a) => a.id === id);
    if (found) return { issue, attachment: found };
  }
  return null;
}

/** Ответ-файл: байты или поток-наполнитель нужного размера (не держит 30 МБ в памяти). */
export function fileReply(attachment, bytesOverride) {
  return {
    status: 200,
    file: {
      mime: attachment.mimeType,
      filename: attachment.filename,
      bytes: bytesOverride ?? attachment.bytes,
      size: bytesOverride ? bytesOverride.length : attachment.size,
    },
  };
}

/** Отправить ответ-файл; наполнитель идёт кусками по 64 КБ с учётом обратного давления. */
export function sendFile(res, reply) {
  const { file } = reply;
  res.writeHead(reply.status, {
    'content-type': file.mime,
    'content-length': String(file.size),
    'content-disposition': `attachment; filename="${file.filename.replace(/"/g, '')}"`,
  });
  if (file.bytes) {
    res.end(file.bytes);
    return;
  }
  const chunk = Buffer.alloc(64 * 1024, 0x41);
  let left = file.size;
  Readable.from(
    (function* fill() {
      while (left > 0) {
        const piece = left >= chunk.length ? chunk : chunk.subarray(0, left);
        left -= piece.length;
        yield piece;
      }
    })(),
  ).pipe(res);
}

/**
 * Вложения под `/rest/api/<v>/attachment/...`: метаданные — у обоих диалектов; `content` и
 * `thumbnail` — только у облака (у своей установки их нет, как в документации DC).
 */
export function attachmentRoute(ctx, rest, userView) {
  if (ctx.method !== 'GET') return undefined;
  if (rest.length === 1) {
    const found = findAttachment(ctx.state, rest[0]);
    if (!found) return { status: 404, body: { errorMessages: ['Attachment does not exist'] } };
    return { status: 200, body: attachmentView(ctx, found.issue, found.attachment, userView) };
  }
  if (rest.length !== 2 || ctx.deployment !== 'cloud') return undefined;
  const [kind, id] = rest;
  if (kind !== 'content' && kind !== 'thumbnail') return undefined;
  const found = findAttachment(ctx.state, id);
  if (!found) return { status: 404, body: { errorMessages: ['Attachment does not exist'] } };
  const { attachment } = found;
  if (kind === 'thumbnail' && !attachment.mimeType.startsWith('image/'))
    return { status: 404, body: { errorMessages: ['No thumbnail'] } };
  if (attachment.redirect)
    return { status: 303, headers: { location: attachment.redirect }, body: {} };
  if (ctx.query.get('redirect') !== 'false')
    return {
      status: 303,
      headers: { location: `${ctx.baseUrl}/media/file/${kind}/${attachment.id}` },
      body: {},
    };
  return kind === 'thumbnail' ? fileReply(attachment, PNG_1X1) : fileReply(attachment);
}

/**
 * Пути вне REST: `/secure/attachment/{id}/{имя}` и `/secure/thumbnail/{id}/{имя}` своей установки
 * (с авторизацией) и `/media/file/{kind}/{id}` — адрес загрузки, куда облако шлёт 303 (без
 * авторизации, как подписанная ссылка).
 */
export function fileRoute(state, segments) {
  if (segments[0] === 'secure' && segments.length === 4) {
    const found = findAttachment(state, segments[2]);
    if (!found) return { status: 404, body: { errorMessages: ['Attachment does not exist'] } };
    if (segments[1] === 'attachment') return fileReply(found.attachment);
    if (segments[1] === 'thumbnail' && found.attachment.mimeType.startsWith('image/'))
      return fileReply(found.attachment, PNG_1X1);
    return { status: 404, body: { errorMessages: ['Not Found'] } };
  }
  if (segments[0] === 'media' && segments[1] === 'file' && segments.length === 4) {
    const found = findAttachment(state, segments[3]);
    if (!found) return { status: 404, body: { errorMessages: ['Not Found'] } };
    return segments[2] === 'thumbnail'
      ? fileReply(found.attachment, PNG_1X1)
      : fileReply(found.attachment);
  }
  return undefined;
}
