/**
 * GitLab v4 — карточка задачи панели: нити задачи страницами (с заголовками `X-Total`,
 * `X-Next-Page`, как у GitLab), загрузки markdown по 32-hex сегменту и имени
 * (`GET /projects/:id/uploads/:secret/:filename`, GitLab 17.4+, любая роль от Guest — документация
 * «Project markdown uploads API»). Байты загрузок — настоящие, чтобы панельный прокси отдал их
 * браузеру как есть.
 */
import { Buffer } from 'node:buffer';
import { pageOf, pageSize } from './paging.mjs';

/** 32-hex сегмент загрузки засева, как у GitLab (выдуманный, ни к чему не открывает доступ). */
export const UPLOAD_HEX = '0123456789abcdef'.repeat(2);

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

/** Загрузки засева по умолчанию: картинка, на которую ссылается markdown богатой задачи. */
export const DEFAULT_UPLOADS = Object.freeze([
  Object.freeze({
    hex: UPLOAD_HEX,
    filename: 'a.png',
    mime: 'image/png',
    base64: PNG_1X1.toString('base64'),
  }),
]);

/** Описание богатой задачи GitLab: картинка загрузки, внешняя картинка, HTML и ссылка `javascript:`. */
export const RICH_GITLAB_MARKDOWN = [
  '## Steps',
  '',
  `1. Open the cart ![shot](/uploads/${UPLOAD_HEX}/a.png)`,
  '2. Press **Pay**',
  '',
  '<script>alert("xss-md")</script>',
  '',
  '[bad link](javascript:alert(1)) and [guide](https://tracker.example.com/docs)',
  '',
  '![external](https://images.example.org/cat.png)',
].join('\n');

/** Загрузка засева → запись памяти с байтами. */
export function normaliseUpload(seed, projects) {
  if (!/^[0-9a-f]{32}$/.test(String(seed?.hex ?? '')))
    throw new TypeError(`stub-forge: bad upload hex «${seed?.hex}»`);
  const project =
    seed.project === undefined
      ? projects[0]
      : projects.find((p) => String(p.id) === String(seed.project) || p.path === seed.project);
  if (!project) throw new TypeError(`stub-forge: no project «${seed.project}»`);
  const bytes =
    seed.base64 !== undefined
      ? Buffer.from(seed.base64, 'base64')
      : Buffer.from(String(seed.body ?? ''), 'utf8');
  return {
    projectId: project.id,
    hex: seed.hex,
    filename: String(seed.filename),
    mime: String(seed.mime ?? 'application/octet-stream'),
    bytes,
  };
}

/** Заголовки страницы GitLab: всего, страниц, текущая, следующая (пусто на последней). */
export function pageHeaders(list, query, fallback) {
  const size = pageSize(query, fallback);
  const page = Math.max(1, Number(query.get('page') ?? 1) || 1);
  const pages = Math.max(1, Math.ceil(list.length / size));
  return {
    'x-total': String(list.length),
    'x-total-pages': String(pages),
    'x-page': String(page),
    'x-per-page': String(size),
    'x-next-page': page < pages ? String(page + 1) : '',
  };
}

const iso = (ms) => new Date(ms).toISOString();

function person(state, id) {
  const u = state.user(id);
  return { id: u.id, username: u.username, name: u.username };
}

/** Нить задачи в форме GitLab (заметки `noteable_type: Issue`). */
function issueDiscussion(state, discussion) {
  return {
    id: discussion.id,
    individual_note: true,
    notes: discussion.notes.map((note) => ({
      id: note.id,
      type: null,
      body: note.body,
      author: person(state, note.authorId),
      created_at: iso(note.createdAt),
      updated_at: iso(note.createdAt),
      system: Boolean(note.system),
      noteable_type: 'Issue',
      noteable_iid: discussion.issueIid,
    })),
  };
}

/** `/projects/:id/issues/:iid/discussions` — страница по `page`/`per_page`, старые первыми. */
export function issueDiscussionRoutes(ctx, issue, rest) {
  const { state, method, query } = ctx;
  if (rest.length !== 0 || method !== 'GET') return undefined;
  const mine = state.discussions.filter(
    (d) => d.projectId === issue.projectId && d.issueIid === issue.iid,
  );
  return {
    status: 200,
    headers: pageHeaders(mine, query, 20),
    body: pageOf(mine, query, 20).map((d) => issueDiscussion(state, d)),
  };
}

/** `GET /projects/:id/uploads/:secret/:filename` — байты загрузки или 404. */
export function uploadRoute(ctx, project, rest) {
  if (ctx.method !== 'GET' || rest.length !== 2) return undefined;
  const [hex, filename] = rest;
  const found = ctx.state.uploads.find(
    (u) => u.projectId === project.id && u.hex === hex && u.filename === filename,
  );
  if (!found) return { status: 404, body: { message: '404 Upload Not Found' } };
  return { status: 200, file: { mime: found.mime, filename: found.filename, bytes: found.bytes } };
}

/** Конвейер головы MR, как `head_pipeline` у GitLab; нет — `null`. */
export function headPipelineOf(state, baseUrl, mr) {
  const pipeline = [...state.pipelines]
    .reverse()
    .find((p) => p.projectId === mr.projectId && mr.headSha && p.sha === mr.headSha);
  if (!pipeline) return null;
  const project = state.project(mr.projectId);
  return {
    id: pipeline.id,
    sha: pipeline.sha,
    ref: pipeline.ref,
    status: pipeline.status,
    web_url: `${baseUrl}/${project.path}/-/pipelines/${pipeline.id}`,
  };
}

/** Веха в форме GitLab. */
export function milestoneView(milestone) {
  if (!milestone) return null;
  return {
    id: milestone.id ?? 1,
    iid: milestone.iid ?? 1,
    title: milestone.title,
    state: 'active',
    due_date: milestone.dueDate ?? null,
  };
}
