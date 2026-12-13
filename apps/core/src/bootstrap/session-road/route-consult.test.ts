import { describe, expect, it } from 'vitest';
import type { Route, RouteEndpoint, RouteLease } from '@agentdeck/contracts/core/routes';
import { openFresh } from '../../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import { validateData } from '../../journal/line.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { RouteAborted, RouteRefused } from '../../routes/lease.ts';
import {
  createConsultBook,
  journaledAddress,
  NON_HTTP_ADDRESS,
  restoreConsult,
} from './route-consult.ts';

/**
 * Книга спроса маршрута после хода с ошибкой маршрута: `route.endpoint` на той же аренде, отказ при
 * сдвинутом адресе, пустом ответе или брошенном отказе; сеанса нет в книге — просто повтор хода.
 * Маршрут подделан на своей границе (`endpoint`), запись решений — в настоящую строку журнала задачи.
 */

const URL_A = 'http://127.0.0.1:40001';
const LEASE: RouteLease = { leaseId: 'l1', routeId: 'local:own', model: 'tiny', resources: [] };

function fixture(answer: () => Promise<RouteEndpoint | null>) {
  const appended: { kind: string }[] = [];
  const task = { append: (l: { kind: string }) => void appended.push(l) } as unknown as LiveTask;
  const calls: RouteLease[] = [];
  const route = {
    id: 'local:own',
    endpoint: async (lease: RouteLease, record: { decision: (r: object) => void }) => {
      calls.push(lease);
      record.decision({ class: 'endpoint', chosen: 'reload', alternatives: [], why: 'crashed' });
      return answer();
    },
  } as unknown as Route;
  const book = createConsultBook();
  book.remember('s1', { task, route, lease: LEASE, baseUrl: URL_A });
  return { book, calls, appended };
}

const at = (baseUrl: string) => async () => ({ baseUrl }) as RouteEndpoint;

describe('route consult book (route-retry after a failed turn)', () => {
  it('the same address back: null (the session goes on); endpoint ran on the remembered lease, its decision went into the task journal', async () => {
    const { book, calls, appended } = fixture(at(URL_A));
    expect(await book.consult('s1')).toBeNull();
    expect(calls).toEqual([LEASE]);
    expect(appended.map((l) => l.kind)).toEqual(['decision']);
  });

  it('a moved address is a route-unavailable refusal naming both addresses', async () => {
    const { book } = fixture(at('http://127.0.0.1:40002'));
    expect(await book.consult('s1')).toEqual({
      reason: `route local:own moved its endpoint (${URL_A} → http://127.0.0.1:40002); the session is bound to the old one`,
      kind: 'route-unavailable',
    });
  });

  it('no live endpoint, a thrown route_unavailable, a thrown abort and a plain throw: each a refusal of its kind', async () => {
    expect(await fixture(async () => null).book.consult('s1')).toEqual({
      reason: 'route local:own gave no live endpoint',
      kind: 'route-unavailable',
    });
    const down = fixture(() =>
      Promise.reject(new RouteRefused('route_unavailable', 'reload failed')),
    );
    expect(await down.book.consult('s1')).toEqual({
      reason: 'route_unavailable: reload failed',
      kind: 'route-unavailable',
    });
    const off = fixture(() => Promise.reject(new RouteAborted('endpoint')));
    expect((await off.book.consult('s1'))?.kind).toBe('aborted');
    const odd = fixture(() => Promise.reject(new Error('boom')));
    expect(await odd.book.consult('s1')).toEqual({
      reason: 'route local:own consult failed: Error: boom',
    });
  });

  it('a session not in the book (attached after a core restart) or forgotten: null without touching the route', async () => {
    const { book, calls } = fixture(at(URL_A));
    expect(await book.consult('other')).toBeNull();
    book.forget('s1');
    expect(await book.consult('s1')).toBeNull();
    expect(calls).toEqual([]);
  });
});

/** Журнал сеанса прежнего ядра: ресурс аренды, `session.started` с арендой и адресом. */
async function journaled(
  opts: { baseUrl?: string | null; otherSession?: boolean; noResource?: boolean } = {},
) {
  const { task } = await openFresh();
  const rid = newId();
  const sessionId = newId();
  const leaseId = 'lease-7';
  if (!opts.noResource)
    task.append({
      kind: 'resource.created',
      actor: 'core',
      data: {
        rid,
        kind: 'model-server',
        owner: 'core',
        release: 'task-end',
        ref: 'pid 1 start 2 x',
      },
    });
  const baseUrl = opts.baseUrl === undefined ? URL_A : opts.baseUrl;
  const writer = opts.otherSession ? newId() : sessionId;
  task.append({
    kind: 'session.started',
    actor: 'core',
    sessionId: writer,
    data: {
      sessionId: writer,
      stepId: newId(),
      adapter: 'claude',
      cliVersion: '1',
      route: { kind: 'local', id: 'local:own' },
      hops: [],
      credentialKind: 'none',
      modelAsked: 'tiny',
      modelServed: null,
      effort: null,
      hostPid: process.pid,
      hostStart: 'start',
      cliPid: null,
      cliStart: null,
      cwd: '/w',
      argv: [],
      resumeOf: null,
      cacheAgeMs: null,
      lease: { leaseId, rids: [rid], ...(baseUrl === null ? {} : { baseUrl }) },
    },
  });
  const route = { id: 'local:own' } as Route;
  return { task, sessionId, rid, leaseId, route };
}

function startedData(task: LiveTask) {
  const line = readJournalLines(task.dir, task.taskId).lines.find(
    (l) => l.kind === 'session.started',
  );
  return line?.data as { lease?: Record<string, unknown> } | undefined;
}

describe('route consult restored for a session attached after a core restart (review 1h, R1)', () => {
  it('the lease (id, model, resources) and the address from session.started: the restored entry consults the route on that lease', async () => {
    const { task, sessionId, rid, leaseId, route } = await journaled();
    const got = restoreConsult(task, sessionId, {
      get: (id) => (id === 'local:own' ? route : undefined),
    });
    expect(got).toMatchObject({
      baseUrl: URL_A,
      lease: {
        leaseId,
        routeId: 'local:own',
        model: 'tiny',
        resources: [{ rid, kind: 'model-server', ref: 'pid 1 start 2 x', release: 'task-end' }],
      },
    });
    expect(got?.route).toBe(route);
  });

  it('back-compat: a session.started line without lease.baseUrl (journal before the field) validates and reads back, restore degrades to undefined; an unknown lease key is still refused', async () => {
    const older = await journaled({ baseUrl: null });
    const data = startedData(older.task);
    expect(data?.lease).toEqual({ leaseId: older.leaseId, rids: [older.rid] });
    expect(validateData('session.started', data)).toEqual([]);
    expect(
      validateData('session.started', { ...data, lease: { ...data?.lease, baseUrl: URL_A } }),
    ).toEqual([]);
    expect(
      validateData('session.started', { ...data, lease: { ...data?.lease, url: URL_A } }),
    ).not.toEqual([]);
    expect(restoreConsult(older.task, older.sessionId, { get: () => older.route })).toBeUndefined();
  });

  it('no restore without every piece: route not registered, no address in the line (older journal), the line of another session, a lease resource never created', async () => {
    const plain = await journaled();
    expect(restoreConsult(plain.task, plain.sessionId, { get: () => undefined })).toBeUndefined();
    const older = await journaled({ baseUrl: null });
    expect(restoreConsult(older.task, older.sessionId, { get: () => older.route })).toBeUndefined();
    const foreign = await journaled({ otherSession: true });
    expect(
      restoreConsult(foreign.task, foreign.sessionId, { get: () => foreign.route }),
    ).toBeUndefined();
    const lost = await journaled({ noResource: true });
    expect(restoreConsult(lost.task, lost.sessionId, { get: () => lost.route })).toBeUndefined();
  });
});

describe('the journaled address: origin + path, no query, fragment or credentials (review 1i, B)', () => {
  it('a token in the query, a fragment, user info and a trailing slash are dropped; a non-URL journals the placeholder', () => {
    expect(journaledAddress('http://127.0.0.1:40001')).toBe(URL_A);
    expect(journaledAddress('https://u:secret@api.example.com/v1/?key=TOKEN#x')).toBe(
      'https://api.example.com/v1',
    );
    expect(journaledAddress('not a url?key=TOKEN')).toBe(NON_HTTP_ADDRESS);
  });

  it('an address that URL reads under a foreign scheme (user:, localhost:) journals the placeholder, never what precedes @ (review 1j, G)', () => {
    // new URL принимает «user:» и «localhost:» за схему: origin «null», а путь держит пароль.
    for (const raw of [
      'user:PW@api.example.com/v1?key=T',
      'localhost:8080/v1?key=T',
      'ftp://u:PW@h/v1',
    ]) {
      const got = journaledAddress(raw);
      expect(got).toBe(NON_HTTP_ADDRESS);
      expect(got).not.toMatch(/PW|null|8080|key=/);
    }
  });

  it('a live address differing only by its query is the same address; a moved one is refused naming both without the query', async () => {
    // Запись книги держит адрес без запроса (как восстановленная из журнала), живой — с токеном.
    expect(await fixture(at(`${URL_A}/?key=NEW`)).book.consult('s1')).toBeNull();
    const moved = fixture(at('http://127.0.0.1:40002/?key=TOKEN'));
    expect(await moved.book.consult('s1')).toEqual({
      reason: `route local:own moved its endpoint (${URL_A} → http://127.0.0.1:40002); the session is bound to the old one`,
      kind: 'route-unavailable',
    });
  });
});
