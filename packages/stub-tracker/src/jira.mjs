/**
 * Ручки Jira заглушки — подмножество, которым пользуются клиент `@agentdeck/trackers`, экраны Jira
 * панели и снимок приёма: `myself`, проекты, поиск (`/search/jql` облака и классический
 * `/search`), задача (`fields`, `expand=names`, родитель, связи, критерии), создание, комментарии,
 * переходы. Диалект решает форму: облако отдаёт и ждёт документы ADF, своя установка — текст.
 */
import { JqlError, parseJql, runJql } from './jql.mjs';
import { ACCEPTANCE_FIELD_ID, ACCEPTANCE_FIELD_NAME, WORKFLOW } from './state.mjs';
import {
  SPRINT_FIELD_ID,
  attachmentRoute,
  attachmentView,
  expandImages,
  htmlOfText,
  schemaOf,
  sprintView,
} from './rich.mjs';

const FIELD_NAMES = {
  attachment: 'Attachment',
  subtasks: 'Sub-tasks',
  [SPRINT_FIELD_ID]: 'Sprint',
  summary: 'Summary',
  description: 'Description',
  status: 'Status',
  issuetype: 'Issue Type',
  assignee: 'Assignee',
  updated: 'Updated',
  created: 'Created',
  labels: 'Labels',
  priority: 'Priority',
  parent: 'Parent',
  issuelinks: 'Linked Issues',
  reporter: 'Reporter',
  components: 'Component/s',
  comment: 'Comment',
  [ACCEPTANCE_FIELD_ID]: ACCEPTANCE_FIELD_NAME,
};

const ok = (body, status = 200) => ({ status, body });
const notFound = (what) => ({ status: 404, body: { errorMessages: [`${what} does not exist`] } });
const bad = (message) => ({ status: 400, body: { errorMessages: [message], errors: {} } });

/** Текст → документ ADF облака: абзац на строку. */
export function adfOf(text) {
  return {
    type: 'doc',
    version: 1,
    content: String(text)
      .split(/\r?\n/)
      .map((line) => ({ type: 'paragraph', content: line ? [{ type: 'text', text: line }] : [] })),
  };
}

/** Документ ADF → текст (для поиска `text ~` по комментариям облака). */
export function textOfAdf(node) {
  if (!node || typeof node !== 'object') return '';
  if (node.type === 'text') return String(node.text ?? '');
  const inner = (node.content ?? []).map(textOfAdf);
  return node.type === 'doc' ? inner.join('\n') : inner.join('');
}

const isAdfDoc = (value) =>
  !!value && typeof value === 'object' && value.type === 'doc' && value.version === 1;

/** Поле текста по диалекту: облако — только документ ADF, своя установка — только строка. */
function textField(ctx, value, field) {
  if (ctx.deployment === 'cloud') {
    if (!isAdfDoc(value))
      return { error: bad(`Operation value must be an Atlassian Document (${field})`) };
    return { text: textOfAdf(value) };
  }
  if (typeof value !== 'string')
    return { error: bad(`Operation value must be a string (${field})`) };
  return { text: value };
}

function userView(ctx, name) {
  const user = name ? ctx.state.userByName(name) : null;
  if (!user) return null;
  return ctx.deployment === 'cloud'
    ? { accountId: `acc-${user.name}`, displayName: user.displayName, emailAddress: user.email }
    : { name: user.name, displayName: user.displayName, emailAddress: user.email };
}

function textOut(ctx, text) {
  if (!text) return null;
  return ctx.deployment === 'cloud' ? adfOf(text) : text;
}

function linkView(ctx, link) {
  const words = ctx.state.linkWords(link.type);
  const other = ctx.state.issues.get(link.key);
  const side = { key: link.key, fields: { summary: other?.summary ?? '' } };
  return {
    type: { name: link.type, inward: words.inward, outward: words.outward },
    ...(link.direction === 'inward' ? { inwardIssue: side } : { outwardIssue: side }),
  };
}

function allFields(ctx, issue) {
  const parent = issue.parent ? ctx.state.issues.get(issue.parent) : null;
  return {
    summary: issue.summary,
    description: textOut(ctx, issue.description),
    status: { name: issue.status, statusCategory: { key: issue.statusCategory } },
    issuetype: { name: issue.type },
    assignee: userView(ctx, issue.assignee),
    updated: ctx.state.isoAt(issue.updated),
    created: ctx.state.isoAt(issue.created),
    labels: [...issue.labels],
    priority: { name: issue.priority },
    ...(issue.parent
      ? { parent: { key: issue.parent, fields: { summary: parent?.summary ?? '' } } }
      : {}),
    issuelinks: issue.links.map((l) => linkView(ctx, l)),
    reporter: userView(ctx, issue.reporter),
    components: issue.components.map((name, i) => ({ id: String(10000 + i), name })),
    comment: {
      comments: issue.comments.map((c) => commentView(ctx, c)),
      total: issue.comments.length,
    },
    [ACCEPTANCE_FIELD_ID]: issue.acceptance.length
      ? textOut(ctx, issue.acceptance.join('\n'))
      : null,
    attachment: issue.attachments.map((a) => attachmentView(ctx, issue, a, userView)),
    subtasks: issue.subtasks.flatMap((key) => {
      const sub = ctx.state.issues.get(key);
      if (!sub) return [];
      return [
        {
          id: sub.id,
          key: sub.key,
          fields: {
            summary: sub.summary,
            status: { name: sub.status, statusCategory: { key: sub.statusCategory } },
            issuetype: { name: sub.type },
          },
        },
      ];
    }),
    [SPRINT_FIELD_ID]: sprintView(ctx, issue.sprint),
  };
}

/** `expand=renderedFields`: HTML текстовых полей; прочие поля — `null`, как у Jira. */
function renderedOf(ctx, issue, names) {
  const rendered = Object.fromEntries(names.map((name) => [name, null]));
  if (names.includes('description'))
    rendered.description = issue.descriptionHtml
      ? expandImages(ctx, issue, issue.descriptionHtml)
      : htmlOfText(issue.description);
  if (names.includes(ACCEPTANCE_FIELD_ID))
    rendered[ACCEPTANCE_FIELD_ID] = issue.acceptance.length
      ? `<ul>${issue.acceptance.map((line) => `<li>${htmlOfText(line).slice(3, -4)}</li>`).join('')}</ul>`
      : null;
  return rendered;
}

/** Задача в ответе: `fields` — список имён (нет, `*all`, `*navigable` — все), `expand=names`. */
function issueView(ctx, issue, fieldsParam, expand) {
  const every = allFields(ctx, issue);
  const wanted =
    !fieldsParam || fieldsParam === '*all' || fieldsParam === '*navigable'
      ? Object.keys(every)
      : fieldsParam.split(',').map((f) => f.trim());
  const fields = Object.fromEntries(
    wanted.filter((name) => name in every).map((name) => [name, every[name]]),
  );
  const view = {
    id: issue.id,
    key: issue.key,
    self: `${ctx.baseUrl}${ctx.apiRoot}/issue/${issue.id}`,
    fields,
  };
  const expands = String(expand ?? '').split(',');
  if (expands.includes('names'))
    view.names = Object.fromEntries(Object.keys(fields).map((name) => [name, FIELD_NAMES[name]]));
  if (expands.includes('renderedFields'))
    view.renderedFields = renderedOf(ctx, issue, Object.keys(fields));
  if (expands.includes('schema'))
    view.schema = Object.fromEntries(
      Object.keys(fields).map((name) => [name, schemaOf(name, ACCEPTANCE_FIELD_ID)]),
    );
  return view;
}

function commentView(ctx, comment, issue, rendered = false) {
  return {
    id: comment.id,
    author: userView(ctx, comment.author),
    body: ctx.deployment === 'cloud' ? adfOf(comment.text) : comment.text,
    created: ctx.state.isoAt(comment.created),
    updated: ctx.state.isoAt(comment.created),
    ...(rendered
      ? {
          renderedBody: comment.html
            ? expandImages(ctx, issue, comment.html)
            : htmlOfText(comment.text),
        }
      : {}),
  };
}

/** Комментарии страницами: `startAt`, `maxResults` (≤ 100), `orderBy=±created`, `expand=renderedBody`. */
function commentsPage(ctx, issue) {
  const { start, max } = pageParams(ctx.query, 50, 100);
  const order = ctx.query.get('orderBy') ?? '';
  const rendered = String(ctx.query.get('expand') ?? '')
    .split(',')
    .includes('renderedBody');
  const all = [...issue.comments].sort((a, b) =>
    order === '-created' ? b.created - a.created || Number(b.id) - Number(a.id) : 0,
  );
  const comments = all.slice(start, start + max).map((c) => commentView(ctx, c, issue, rendered));
  // Без `maxResults` в запросе страница называет свой размер — как прежний ответ заглушки.
  const size = ctx.query.has('maxResults') ? max : comments.length;
  return ok({ startAt: start, maxResults: size, total: all.length, comments });
}

/** Ключи, названные в условиях `key` (с группами OR), — как их написал запрос. */
function keysOf(clauses) {
  return clauses.flatMap((c) => {
    if (c.any) return c.any.flatMap((group) => keysOf(group));
    if (c.field !== 'key' || !Array.isArray(c.values)) return [];
    return c.values.filter((v) => typeof v === 'string').map((v) => v.toUpperCase());
  });
}

function search(ctx, modern) {
  const jql = ctx.query.get('jql') ?? '';
  let parsed;
  try {
    parsed = parseJql(jql);
  } catch (error) {
    if (error instanceof JqlError) return bad(`Error in the JQL Query: ${error.message}`);
    throw error;
  }
  // Своя установка Jira отказывает всему запросу 400, если в `key = …` / `key in (…)` есть ключ,
  // которого нет; облако такой ключ молча пропускает. На этом отказе держится деление пачки пополам
  // в дочитке входящих ядра — заглушка обязана отказывать так же.
  if (ctx.deployment !== 'cloud') {
    const missing = keysOf(parsed.clauses).find((key) => !ctx.state.issues.has(key));
    if (missing) return bad(`An issue with key '${missing}' does not exist for field 'key'.`);
  }
  const max = Math.min(Math.max(Number(ctx.query.get('maxResults') ?? 50) || 50, 1), 100);
  const start = modern ? 0 : Math.max(Number(ctx.query.get('startAt') ?? 0) || 0, 0);
  const found = runJql([...ctx.state.issues.values()], parsed, ctx.actor, ctx.state.filters);
  const page = found.slice(start, start + max);
  const issues = page.map((i) =>
    issueView(ctx, i, ctx.query.get('fields'), ctx.query.get('expand')),
  );
  if (modern) return ok({ issues, isLast: start + max >= found.length });
  return ok({ startAt: start, maxResults: max, total: found.length, issues });
}

function createIssue(ctx) {
  const fields = ctx.body?.fields ?? {};
  const projectKey = fields.project?.key;
  if (!ctx.state.projects.some((p) => p.key === projectKey))
    return { status: 400, body: { errorMessages: [], errors: { project: 'project is required' } } };
  if (typeof fields.summary !== 'string' || !fields.summary.trim())
    return { status: 400, body: { errorMessages: [], errors: { summary: 'summary is required' } } };
  let description = '';
  if (fields.description !== undefined && fields.description !== null) {
    const parsed = textField(ctx, fields.description, 'description');
    if (parsed.error) return parsed.error;
    description = parsed.text;
  }
  const issue = ctx.state.upsertIssue({
    key: ctx.state.nextKey(projectKey),
    summary: fields.summary,
    description,
    type: fields.issuetype?.name ?? 'Task',
    labels: Array.isArray(fields.labels) ? fields.labels : [],
    ...(fields.priority?.name ? { priority: fields.priority.name } : {}),
  });
  return ok(
    { id: issue.id, key: issue.key, self: `${ctx.baseUrl}${ctx.apiRoot}/issue/${issue.id}` },
    201,
  );
}

function issueRoute(ctx, issue, rest) {
  if (rest.length === 0 && ctx.method === 'GET')
    return ok(issueView(ctx, issue, ctx.query.get('fields'), ctx.query.get('expand')));
  if (rest[0] === 'comment' && rest.length === 1) {
    if (ctx.method === 'GET') return commentsPage(ctx, issue);
    if (ctx.method === 'POST') {
      const parsed = textField(ctx, ctx.body?.body, 'body');
      if (parsed.error) return parsed.error;
      if (!parsed.text.trim()) return bad('Comment body can not be empty!');
      const comment = ctx.state.addComment(issue, ctx.actor, ctx.body.body, parsed.text);
      return ok(commentView(ctx, comment), 201);
    }
  }
  if (rest[0] === 'transitions' && rest.length === 1) {
    if (ctx.method === 'GET')
      return ok({
        transitions: WORKFLOW.map((w) => ({
          id: w.id,
          name: w.name,
          to: { name: w.status, statusCategory: { key: w.category } },
        })),
      });
    if (ctx.method === 'POST') {
      const flow = WORKFLOW.find((w) => w.id === String(ctx.body?.transition?.id ?? ''));
      if (!flow) return bad('Transition id is not valid for this issue');
      ctx.state.upsertIssue({ key: issue.key, status: flow.status, statusCategory: flow.category });
      return { status: 204, text: '' };
    }
  }
  return undefined;
}

/** Маршрут под `/rest/api/<v>`; `undefined` — пути нет в подмножестве. */
export function handleJira(ctx, segments) {
  const [head, ...rest] = segments;
  if (head === 'myself' && rest.length === 0 && ctx.method === 'GET')
    return ok({
      ...userView(ctx, ctx.actor.name),
      ...(ctx.deployment === 'cloud' ? {} : { key: ctx.actor.name }),
    });
  if (head === 'project' && ctx.method === 'GET') {
    const projects = ctx.state.projects.map((p) => ({ id: p.id, key: p.key, name: p.name }));
    if (rest.length === 0) return ok(projects);
    // Облако отдаёт проекты страницами (`startAt`, `maxResults` ≤ 100) — как настоящее.
    if (rest[0] === 'search' && rest.length === 1 && ctx.deployment === 'cloud') {
      const { start, max } = pageParams(ctx.query, 50, 100);
      const values = projects.slice(start, start + max);
      return ok({
        startAt: start,
        maxResults: max,
        values,
        isLast: start + values.length >= projects.length,
        total: projects.length,
      });
    }
    return undefined;
  }
  if (head === 'search' && ctx.method === 'GET') {
    if (rest.length === 0) return search(ctx, false);
    if (rest[0] === 'jql' && rest.length === 1 && ctx.deployment === 'cloud')
      return search(ctx, true);
    return undefined;
  }
  if (head === 'attachment') return attachmentRoute(ctx, rest, userView);
  if (head === 'issue') {
    if (rest.length === 0 && ctx.method === 'POST') return createIssue(ctx);
    const issue = ctx.state.issues.get(rest[0] ?? '');
    if (!issue) return rest.length > 0 ? notFound('Issue') : undefined;
    return issueRoute(ctx, issue, rest.slice(1));
  }
  return undefined;
}

/** `startAt` / `maxResults` запроса в границах: по умолчанию `fallback`, не больше `cap`. */
function pageParams(query, fallback, cap) {
  const max = Math.min(Math.max(Number(query.get('maxResults') ?? fallback) || fallback, 1), cap);
  const start = Math.max(Number(query.get('startAt') ?? 0) || 0, 0);
  return { start, max };
}

/**
 * Маршрут под `/rest/agile/1.0` (P212): доски постранично (`name` — подстрока, без регистра) и
 * конфигурация доски с её фильтром. `undefined` — пути нет.
 */
export function handleAgile(ctx, segments) {
  if (ctx.method !== 'GET' || segments[0] !== 'board') return undefined;
  if (segments.length === 1) {
    const name = (ctx.query.get('name') ?? '').toLowerCase();
    const all = ctx.state.boards.filter((b) => !name || b.name.toLowerCase().includes(name));
    const { start, max } = pageParams(ctx.query, 50, 50);
    const values = all.slice(start, start + max).map((b) => ({
      id: Number(b.id),
      name: b.name,
      type: 'scrum',
      ...(b.projectKey ? { location: { projectKey: b.projectKey } } : {}),
    }));
    return ok({
      startAt: start,
      maxResults: max,
      values,
      isLast: start + values.length >= all.length,
      total: all.length,
    });
  }
  const board = ctx.state.boards.find((b) => b.id === segments[1]);
  if (!board) return notFound('Board');
  if (segments.length === 3 && segments[2] === 'configuration') {
    return ok({
      id: Number(board.id),
      name: board.name,
      ...(board.filterId ? { filter: { id: board.filterId } } : {}),
    });
  }
  return undefined;
}
