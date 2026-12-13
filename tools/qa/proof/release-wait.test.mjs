/**
 * Освобождение своей модели после прогона (P11): строки дерева задачи XL и отмена зависшей задачи
 * до ожидания.
 *
 *   node --test tools/qa/proof/release-wait.test.mjs
 *
 * Журналы — настоящие файлы во временном доме ядра, детей находит настоящий `childTasksOf`, суд —
 * настоящий `releaseFacts`; подставлены только чтение строки журнала (JSONL вместо читателя ядра) и
 * команда отмены (вызов ядра по HTTP).
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { releaseFacts } from './local-own.mjs';
import { awaitRelease, cancelReasonOf, openTreeIds, taskTreeLines } from './release-wait.mjs';

const roots = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const PARENT = '01a1e014-b78d-7000-875f-3e3e09e85b22';
const KID_A = '01a1e015-76ff-7000-ba0a-40b5bfd247b0';
const KID_B = '01a1e015-797d-7000-83f3-46fc5c327980';
const STRANGER = '01a1e015-7cfc-7000-b7b5-de602a297f7e';
const ORIGIN = 'http://127.0.0.1:41000';

const created = (at, parentTaskId) => ({
  at,
  kind: 'task.created',
  data: parentTaskId ? { parentTaskId } : {},
});
const res = (at, rid, kind, ref) => ({ at, kind: 'resource.created', data: { rid, kind, ref } });
const verified = (at, rid) => ({ at, kind: 'resource.verified', data: { rid } });

function home(journals) {
  const root = mkdtempSync(join(tmpdir(), 'proof-release-'));
  roots.push(root);
  for (const [id, lines] of Object.entries(journals)) {
    mkdirSync(join(root, 'tasks', id), { recursive: true });
    writeFileSync(
      join(root, 'tasks', id, 'journal.jsonl'),
      lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
    );
  }
  return root;
}
const jsonl = (root) => (id) =>
  readFileSync(join(root, 'tasks', id, 'journal.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));

/** Сервер завёл ребёнок B (позже по id), загрузку на нём — ребёнок A; выгрузка раньше остановки. */
function xlTree({ loadVerified = true } = {}) {
  return home({
    [PARENT]: [created(1), res(2, 'slot-p', 'model-slot', 'local:own'), verified(90, 'slot-p')],
    [KID_A]: [
      created(3, PARENT),
      res(20, 'load-a', 'model-load', `qwen@${ORIGIN}`),
      ...(loadVerified ? [verified(30, 'load-a')] : []),
    ],
    [KID_B]: [
      created(4, PARENT),
      res(10, 'srv-b', 'model-server', `pid 7 start s7 ${ORIGIN}`),
      verified(40, 'srv-b'),
    ],
    [STRANGER]: [
      created(5, '01a1e015-0000-7000-8000-000000000000'),
      res(6, 'x', 'model-load', 'q'),
    ],
  });
}

describe('proof P11 release: the whole XL task tree, cancel before the wait', () => {
  it('taskTreeLines: parent and its XL children by time, a foreign task left out; releaseFacts sees the children', () => {
    const root = xlTree();
    const lines = taskTreeLines(root, PARENT, jsonl(root));
    assert.deepEqual(
      lines.map((l) => l.at),
      [1, 2, 3, 4, 10, 20, 30, 40, 90],
    );
    const r = releaseFacts(lines);
    assert.equal(r.loads, 1);
    assert.deepEqual(
      r.servers.map((s) => s.rid),
      ['srv-b'],
    );
    assert.deepEqual(r.open, []);
    // Сервер ребёнка B заведён раньше загрузки ребёнка A и остановлен после выгрузки.
    assert.equal(r.unloadFirst, true);
    assert.equal(r.ok, true);
    // Неподтверждённая загрузка ребёнка — открыта, а не невидима.
    const open = xlTree({ loadVerified: false });
    assert.deepEqual(releaseFacts(taskTreeLines(open, PARENT, jsonl(open))).open, [
      'model-load live',
    ]);
  });

  it('openTreeIds: the parent and its XL children without task.ended; an ended child and a foreign task are left out', () => {
    const root = xlTree();
    writeFileSync(
      join(root, 'tasks', KID_B, 'journal.jsonl'),
      `${readFileSync(join(root, 'tasks', KID_B, 'journal.jsonl'), 'utf8')}${JSON.stringify({ at: 95, kind: 'task.ended', data: {} })}\n`,
    );
    assert.deepEqual(openTreeIds(root, PARENT), [PARENT, KID_A]);
  });

  it('awaitRelease: a run ended by a refused handoff edit also cancels the open tree (F-95)', async () => {
    const cancelled = [];
    const clock = { t: 0 };
    const root = xlTree();
    const tree = taskTreeLines(root, PARENT, jsonl(root));
    const got = await awaitRelease({
      ended: { end: 'handoff-refused' },
      openIds: () => openTreeIds(root, PARENT),
      cancel: async (id, reason) => cancelled.push([id, reason]),
      read: () => tree,
      releaseFacts,
      deadlineMs: 2000,
      now: () => clock.t,
      wait: async (ms) => {
        clock.t += ms;
      },
    });
    assert.ok(cancelled.length > 0);
    assert.ok(got.cancelled?.length > 0);
    // F-447: журнал отменённой задачи называет настоящую причину, не «по сроку».
    assert.deepEqual(
      [...new Set(cancelled.map(([, reason]) => reason))],
      ['proof run handoff refused'],
    );
    assert.equal(cancelReasonOf({ end: 'timeout' }), 'proof run timeout');
  });

  it('awaitRelease: a timed-out run cancels every open task of the tree BEFORE the first read, and the wait then sees the release', async () => {
    const calls = [];
    let released = false;
    const clock = { t: 0 };
    const root = xlTree();
    const tree = taskTreeLines(root, PARENT, jsonl(root));
    const got = await awaitRelease({
      ended: { end: 'timeout' },
      openIds: () => openTreeIds(root, PARENT),
      cancel: async (id) => {
        calls.push(`cancel ${id}`);
        if (id === KID_B) released = true;
      },
      read: () => {
        calls.push('read');
        return released ? tree : tree.filter((l) => l.kind !== 'resource.verified');
      },
      releaseFacts,
      deadlineMs: 180_000,
      // Часы теста: без освобождения ожидание доходит до срока за 181 такт, а не за 3 минуты.
      now: () => clock.t,
      wait: async (ms) => {
        calls.push('wait');
        clock.t += ms;
      },
    });
    assert.deepEqual(calls, [`cancel ${PARENT}`, `cancel ${KID_A}`, `cancel ${KID_B}`, 'read']);
    assert.deepEqual(got.cancelled, [`${PARENT}: sent`, `${KID_A}: sent`, `${KID_B}: sent`]);
    assert.deepEqual(releaseFacts(got.lines).open, []);
  });

  it('awaitRelease: an ended task is not cancelled; a failed cancel is named and the wait still runs to its deadline', async () => {
    let cancels = 0;
    const open = [res(1, 'srv', 'model-server', `pid 1 start s ${ORIGIN}`)];
    const t = { now: 0 };
    const ended = await awaitRelease({
      ended: { end: 'ended' },
      openIds: () => [PARENT],
      cancel: async () => {
        cancels += 1;
      },
      read: () => open,
      releaseFacts,
      deadlineMs: 3_000,
      now: () => t.now,
      wait: async (ms) => {
        t.now += ms;
      },
    });
    assert.equal(cancels, 0);
    assert.equal(ended.cancelled, null);
    assert.equal(t.now, 4_000);
    t.now = 0;
    const failed = await awaitRelease({
      ended: { end: 'timeout' },
      openIds: () => [PARENT],
      cancel: async () => {
        throw new Error('409 task already ended');
      },
      read: () => open,
      releaseFacts,
      deadlineMs: 2_000,
      now: () => t.now,
      wait: async (ms) => {
        t.now += ms;
      },
    });
    assert.deepEqual(failed.cancelled, [`${PARENT}: failed: 409 task already ended`]);
    assert.equal(t.now, 3_000);
  });
});
