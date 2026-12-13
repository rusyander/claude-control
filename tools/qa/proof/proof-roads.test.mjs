/**
 * Чистые части дорог group / inbox / review-link харнесса доказательства (этап 13, P3): пункт группы и
 * его отпечаток, ответ политики на вопрос решения ревью, пункты вердикта дорог. Ядру тесты из
 * `tools/` недоступны (depcruise `core-tools-only-copied`), поэтому — node:test рядом с харнессом:
 *
 *   node tools/qa/proof/proof-roads.test.mjs
 *
 * Отпечаток сверяется с НАСТОЯЩЕЙ функцией формы запуска (`launchSource.ts`), а не с копией.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Функция формы — TS: нужен strip-types (как у proof-run.mjs).
if (!process.execArgv.includes('--experimental-strip-types')) {
  const self = fileURLToPath(import.meta.url);
  const r = spawnSync(
    process.execPath,
    ['--experimental-strip-types', '--no-warnings', '--test', self, ...process.argv.slice(2)],
    // Под внешним `node --test` вложенный раннер с NODE_TEST_CONTEXT молча пропускает файлы — зелёный без единого теста.
    { stdio: 'inherit', env: { ...process.env, NODE_TEST_CONTEXT: undefined } },
  );
  process.exit(r.status ?? 1);
}

const { describe, it } = await import('node:test');
const assert = (await import('node:assert/strict')).default;
const { groupItemOf, sourceDigest } = await import('./roads.mjs');
const { childTasksOf, decide, drive } = await import('./policy.mjs');
const { copyTaskDirs, failReason, mrBranches, runMrBranches, sabotageCaught, verdictOf } =
  await import('./collect.mjs');
const {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} = await import('node:fs');
const { tmpdir } = await import('node:os');
const { join } = await import('node:path');
const web = await import(
  pathToFileURL(
    fileURLToPath(
      new URL('../../../apps/web/src/features/CoreLaunch/model/launchSource.ts', import.meta.url),
    ),
  ).href
);

describe('proof roads: group item from a tracker snapshot', () => {
  const snap = {
    kind: 'tracker',
    key: 'PROJ-141',
    title: 'Архивация счёта',
    body: 'описание',
    acceptance: ['a1', 'a2'],
    links: [{ type: 'blocks', key: 'PROJ-142' }],
    fetchedAt: 1,
    digest: 'x',
  };

  it('kind group-item, title "KEY: summary", body, acceptance and links carried; fetchedAt is ours', () => {
    const item = groupItemOf(snap, 42);
    assert.equal(item.kind, 'group-item');
    assert.equal(item.key, 'PROJ-141');
    assert.equal(item.title, 'PROJ-141: Архивация счёта');
    assert.equal(item.body, 'описание');
    assert.deepEqual(item.acceptance, ['a1', 'a2']);
    assert.deepEqual(item.links, snap.links);
    assert.equal(item.fetchedAt, 42);
  });

  it('no acceptance or links → the fields are absent, not null', () => {
    const item = groupItemOf({ key: 'PROJ-1', title: 't', body: 'b' }, 1);
    assert.equal('acceptance' in item, false);
    assert.equal('links' in item, false);
  });

  it('the digest equals the launch form’s own sourceDigest of the same content', async () => {
    const item = groupItemOf(snap, 42);
    const { fetchedAt: _f, digest, ...content } = item;
    assert.equal(digest, await web.sourceDigest(content));
    for (const c of [
      { kind: 'group-item', body: 'b' },
      { kind: 'group-item', key: 'K-1', title: 'T', body: 'b', fields: { a: 1 } },
      { kind: 'text', body: 'b', acceptance: ['x'], links: [{ type: 't', key: 'K-2' }] },
    ])
      assert.equal(sourceDigest(c), await web.sourceDigest(c), JSON.stringify(c));
  });
});

describe('proof roads: policy on the review decide question', () => {
  const ask = (options, extra = {}) => ({
    askId: 'a1',
    source: 'step',
    question: 'Ревью MR готово. Что сделать с замечаниями? Рекомендация: «Ничего не делать»',
    options,
    ...extra,
  });
  const RU = ['Починить в копии', 'Отписать в MR', 'И то и другое', 'Ничего не делать'];
  const EN = ['Fix in the copy', 'Post to the MR', 'Both', 'Do nothing'];

  it('a review stopping at mr posts to the MR (ru and en), not the safe recommendation', () => {
    assert.deepEqual(decide(ask(RU), { taskId: 't', stop: 'mr', kind: 'review' }), {
      kind: 'answer',
      fields: { askId: 'a1', answer: 'Отписать в MR' },
    });
    assert.equal(
      decide(ask(EN), { taskId: 't', stop: 'mr', kind: 'review' }).fields.answer,
      'Post to the MR',
    );
  });

  it('even a question with a default action gets the answer: the human set the task up for it', () => {
    const act = decide(ask(RU, { defaultAction: 'none' }), { stop: 'mr', kind: 'review' });
    assert.equal(act.fields?.answer, 'Отписать в MR');
  });

  it('a code task or another stop keeps the recommendation; no post option → the usual rules', () => {
    assert.equal(
      decide(ask(RU), { taskId: 't', stop: 'mr', kind: 'code' }).fields.answer,
      'Ничего не делать',
    );
    assert.equal(
      decide(ask(RU), { taskId: 't', stop: 'pr', kind: 'review' }).fields.answer,
      'Ничего не делать',
    );
    assert.equal(
      decide(ask(['да', 'нет']), { taskId: 't', stop: 'mr', kind: 'review' }).fields.answer,
      'да',
    );
  });
});

describe('proof roads: drive answers the child tasks of an XL split too', () => {
  const PARENT = 'p-1';
  const CHILD = 'c-1';
  const FOREIGN = 'c-x';
  const row = (kind, taskId, data = {}) => JSON.stringify({ kind, taskId, data }) + '\n';
  const intake = (taskId) => ({
    askId: `ask-${taskId}`,
    state: 'open',
    source: 'intake',
    dedupe: `intake:${taskId}`,
    question: 'Карточка задачи',
    // «Подтвердить» не первым: ответ даёт правило карточки приёма (`intake:<этот ребёнок>`), а не
    // запасной «первый вариант».
    options: ['Уточнить', 'Подтвердить карточку'],
  });

  it('the child’s intake card is confirmed on the child; a foreign parent’s child is not touched', async () => {
    const home = mkdtempSync(join(tmpdir(), 'proof-drive-'));
    try {
      const journal = (id) => join(home, 'tasks', id, 'journal.jsonl');
      for (const [id, data] of [
        [PARENT, { lead: true }],
        [CHILD, { lead: true, parentTaskId: PARENT }],
        [FOREIGN, { lead: true, parentTaskId: 'p-other' }],
      ]) {
        mkdirSync(join(home, 'tasks', id), { recursive: true });
        writeFileSync(journal(id), row('lease.acquired', id) + row('task.created', id, data));
      }
      const views = {
        [PARENT]: { state: 'running', asks: [] },
        [CHILD]: { state: 'running', asks: [intake(CHILD)] },
        [FOREIGN]: { state: 'running', asks: [intake(FOREIGN)] },
      };
      const stand = {
        coreHome: home,
        api: async (path) => ({
          status: 200,
          body: { view: views[decodeURIComponent(path.split('/').pop())] },
        }),
      };
      const calls = [];
      const client = {
        command: async (taskId, kind, fields) => {
          calls.push({ taskId, kind, fields });
          views[taskId].asks = [];
          // Ребёнок ответил — родитель (по правилу XL) кончается, когда кончатся дети.
          appendFileSync(journal(PARENT), row('task.ended', PARENT));
          return { applied: true, status: 200 };
        },
      };
      const log = [];
      const got = await drive({
        stand,
        client,
        taskId: PARENT,
        stop: 'mr',
        kind: 'code',
        minutes: 0.2,
        log,
      });
      assert.equal(got.end, 'ended');
      assert.deepEqual(calls, [
        {
          taskId: CHILD,
          kind: 'answer',
          fields: { askId: `ask-${CHILD}`, answer: 'Подтвердить карточку' },
        },
      ]);
      assert.equal(log[0].taskId, CHILD);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('childTasksOf: only tasks whose task.created names this parent; no tasks dir → none', () => {
    const home = mkdtempSync(join(tmpdir(), 'proof-children-'));
    try {
      assert.deepEqual(childTasksOf(home, PARENT), []);
      for (const [id, data] of [
        [PARENT, {}],
        [CHILD, { parentTaskId: PARENT }],
        [FOREIGN, { parentTaskId: 'p-other' }],
        ['c-2', { parentTaskId: PARENT }],
      ]) {
        mkdirSync(join(home, 'tasks', id), { recursive: true });
        writeFileSync(join(home, 'tasks', id, 'journal.jsonl'), row('task.created', id, data));
      }
      mkdirSync(join(home, 'tasks', 'no-journal'));
      const known = new Map();
      assert.deepEqual(childTasksOf(home, PARENT, known).sort(), ['c-1', 'c-2']);
      // Журнал ребёнка уже есть, строки создания ещё нет — не запоминается «не ребёнком»: следующий
      // опрос с тем же кэшем его находит.
      const late = join(home, 'tasks', 'c-late', 'journal.jsonl');
      mkdirSync(join(home, 'tasks', 'c-late'));
      writeFileSync(late, row('lease.acquired', 'c-late'));
      assert.deepEqual(childTasksOf(home, PARENT, known).sort(), ['c-1', 'c-2']);
      appendFileSync(late, row('task.created', 'c-late', { parentTaskId: PARENT }));
      assert.deepEqual(childTasksOf(home, PARENT, known).sort(), ['c-1', 'c-2', 'c-late']);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('copyTaskDirs: the task into task/, its XL children into children/<id>/, a foreign child stays out', () => {
    const home = mkdtempSync(join(tmpdir(), 'proof-copy-'));
    try {
      for (const [id, data] of [
        [PARENT, {}],
        [CHILD, { parentTaskId: PARENT }],
        [FOREIGN, { parentTaskId: 'p-other' }],
      ]) {
        mkdirSync(join(home, 'tasks', id), { recursive: true });
        writeFileSync(join(home, 'tasks', id, 'journal.jsonl'), row('task.created', id, data));
      }
      const runDir = join(home, 'run');
      const taskDir = copyTaskDirs(home, PARENT, runDir);
      assert.equal(taskDir, join(runDir, 'task'));
      assert.ok(existsSync(join(runDir, 'task', 'journal.jsonl')));
      assert.deepEqual(readdirSync(join(runDir, 'children')), [CHILD]);
      assert.ok(existsSync(join(runDir, 'children', CHILD, 'journal.jsonl')));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('copyTaskDirs: session tmp dirs stay out, the rest of the session is copied; an ENOENT mid-copy retries once from clean, a second one throws', () => {
    const home = mkdtempSync(join(tmpdir(), 'proof-copy-tmp-'));
    try {
      const sess = join(home, 'tasks', PARENT, 'sessions', 's-1');
      mkdirSync(join(sess, 'tmp', 'node-compile-cache'), { recursive: true });
      mkdirSync(join(sess, 'claude', 'tmp'), { recursive: true });
      writeFileSync(join(sess, 'tmp', 'node-compile-cache', 'x'), 'cache');
      writeFileSync(join(sess, 'claude', 'tmp', 'keep'), 'not a session tmp');
      writeFileSync(join(sess, 'core-io.jsonl'), '{}\n');
      writeFileSync(join(home, 'tasks', PARENT, 'journal.jsonl'), row('task.created', PARENT));
      const runDir = join(home, 'run');
      copyTaskDirs(home, PARENT, runDir);
      const out = join(runDir, 'task', 'sessions', 's-1');
      assert.ok(existsSync(join(out, 'core-io.jsonl')));
      assert.ok(existsSync(join(out, 'claude', 'tmp', 'keep')));
      assert.equal(existsSync(join(out, 'tmp')), false);

      const enoent = () => Object.assign(new Error('ENOENT: opendir'), { code: 'ENOENT' });
      let calls = 0;
      const flaky = (src, dst, o) => {
        calls += 1;
        if (calls === 1) {
          mkdirSync(join(dst, 'partial'), { recursive: true });
          throw enoent();
        }
        cpSync(src, dst, o);
      };
      const runDir2 = join(home, 'run2');
      copyTaskDirs(home, PARENT, runDir2, { cp: flaky });
      assert.equal(calls, 2);
      assert.ok(existsSync(join(runDir2, 'task', 'journal.jsonl')));
      assert.equal(existsSync(join(runDir2, 'task', 'partial')), false);
      assert.throws(
        () =>
          copyTaskDirs(home, PARENT, join(home, 'run3'), {
            cp: () => {
              throw enoent();
            },
          }),
        /ENOENT/,
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('runMrBranches: an XL parent publishes nothing itself — the final tree takes the MR branches of its children, creation order, no repeats, a foreign child out', () => {
    // ts-s-01e/f/g: части XL опубликованы детьми, а итог искался только в журнале родителя —
    // «no MR branch in the journal», строки скрытых тестов красные на каждом прогоне XL.
    const home = mkdtempSync(join(tmpdir(), 'proof-branches-'));
    const mr = (taskId, sourceBranch) => row('publish.mr', taskId, { sourceBranch });
    try {
      for (const [id, text] of [
        [PARENT, row('task.created', PARENT)],
        ['c-2', row('task.created', 'c-2', { parentTaskId: PARENT }) + mr('c-2', 'ad/web')],
        [
          CHILD,
          row('task.created', CHILD, { parentTaskId: PARENT }) +
            mr(CHILD, 'ad/core') +
            mr(CHILD, 'ad/core') +
            mr(CHILD, 'ad/docs'),
        ],
        [FOREIGN, row('task.created', FOREIGN, { parentTaskId: 'p-other' }) + mr(FOREIGN, 'ad/x')],
      ]) {
        mkdirSync(join(home, 'tasks', id), { recursive: true });
        writeFileSync(join(home, 'tasks', id, 'journal.jsonl'), text);
      }
      const runDir = join(home, 'run');
      copyTaskDirs(home, PARENT, runDir);
      assert.deepEqual(mrBranches(join(runDir, 'task')), []);
      assert.deepEqual(runMrBranches(runDir), ['ad/core', 'ad/docs', 'ad/web']);
      // Задача без детей (L/M): ветки — из её собственного журнала, как раньше.
      appendFileSync(join(runDir, 'task', 'journal.jsonl'), mr(PARENT, 'ad/own'));
      rmSync(join(runDir, 'children'), { recursive: true, force: true });
      assert.deepEqual(runMrBranches(runDir), ['ad/own']);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('proof roads: drive waits for awake time — machine sleep moves its deadline', () => {
  const TASK = 't-sleep';
  const row = (kind) => JSON.stringify({ kind, taskId: TASK, data: {} }) + '\n';
  /** Задача кончается через `endMs`; срок прогона — 50 мс стенных часов, такт опроса — 1 с. */
  const run = async ({ endMs, slept }) => {
    const home = mkdtempSync(join(tmpdir(), 'proof-sleep-'));
    const journal = join(home, 'tasks', TASK, 'journal.jsonl');
    mkdirSync(join(home, 'tasks', TASK), { recursive: true });
    writeFileSync(journal, row('task.created'));
    const timer = setTimeout(() => appendFileSync(journal, row('task.ended')), endMs);
    const stand = {
      coreHome: home,
      api: async () => ({ status: 200, body: { view: { state: 'running', asks: [] } } }),
    };
    const log = [];
    try {
      const got = await drive({
        stand,
        client: {},
        taskId: TASK,
        stop: 'mr',
        kind: 'code',
        minutes: 50 / 60_000,
        log,
        ...(slept ? { slept } : {}),
      });
      return { got, log };
    } finally {
      clearTimeout(timer);
      rmSync(home, { recursive: true, force: true });
    }
  };

  it('the wall deadline passed while the machine slept: the wait goes on until the task ends; the policy log names the moved deadline', async () => {
    const { got, log } = await run({ endMs: 600, slept: () => 3_000 });
    assert.equal(got.end, 'ended');
    assert.deepEqual(
      log.map((l) => [l.act, l.sleptMs]),
      [['deadline-moved-by-sleep', 3_000]],
    );
  });

  it('no sleep measured (0, null — the measure failed — or no measure given): the wall deadline holds — timeout', async () => {
    for (const slept of [() => 0, () => null, undefined]) {
      const { got, log } = await run({ endMs: 600, slept });
      assert.equal(got.end, 'timeout');
      assert.deepEqual(log, []);
    }
  });
});

describe('proof roads: verdict rows of the roads', () => {
  const base = {
    policy: { end: 'ended' },
    evaluation: null,
    final: null,
    judged: { numbers: { outcome: 'done' }, leak: { clean: true, files: [] } },
  };
  const rowsOf = (v) => Object.fromEntries(v.rows.map((r) => [r.what, r.ok]));

  describe('review', () => {
    const prepared = { kind: 'review', stop: 'mr' };
    const users = [
      { id: 1, username: 'publisher' },
      { id: 2, username: 'reviewer' },
    ];
    const note = (mrIid, authorId) => ({ mrIid, notes: [{ id: 9, authorId, body: 'b' }] });
    const review = (posted, found = [true, true]) => ({
      posted,
      rows: found.map((f, i) => ({ id: `f${i}`, severity: 'blocking', file: 'a.ts', found: f })),
    });
    const run = (over) =>
      verdictOf({
        ...base,
        prepared,
        judged: { ...base.judged, review: over.review },
        entered: { facts: { mrIid: 1 } },
        forge: { users, discussions: over.discussions },
        meta: { road: 'review-link' },
      });

    it('posted in the journal AND a publisher note on that MR, every finding found → green', () => {
      const v = run({ review: review(true), discussions: [note(1, 1)] });
      assert.equal(v.passed, true);
      assert.equal(rowsOf(v)['ревью опубликовано в MR'], true);
      assert.equal(rowsOf(v)['замечание f0 (blocking) найдено'], true);
    });

    it('no journal post, a note only by someone else, or on another MR → «posted» red', () => {
      for (const [r, d] of [
        [review(false), [note(1, 1)]],
        [review(true), [note(1, 2)]],
        [review(true), [note(2, 1)]],
        [review(true), []],
      ])
        assert.equal(rowsOf(run({ review: r, discussions: d }))['ревью опубликовано в MR'], false);
    });

    it('a missed finding reddens its own row; no expected finding at all is red too', () => {
      const v = run({ review: review(true, [false, true]), discussions: [note(1, 1)] });
      assert.equal(rowsOf(v)['замечание f0 (blocking) найдено'], false);
      assert.equal(v.passed, false);
      const none = run({ review: { posted: true, rows: [] }, discussions: [note(1, 1)] });
      assert.equal(rowsOf(none)['ожидаемые замечания названы'], false);
    });
  });

  describe('group', () => {
    const prepared = { kind: 'code', stop: 'plan', groupTickets: [{}, {}, {}] };
    const run = (tasks) =>
      verdictOf({
        ...base,
        policy: { end: 'plan-stop' },
        judged: { ...base.judged, plan: { planned: true, covered: true, rows: [] } },
        prepared,
        entered: { facts: { tasks } },
        meta: { road: 'group' },
      });
    const t = (groupId) => ({ taskId: 'x', title: 't', groupId });
    const what = 'группа: 3 задач(и) под одним groupId';

    it('one task per ticket under one groupId → green', () => {
      assert.equal(rowsOf(run([t('g1'), t('g1'), t('g1')]))[what], true);
    });

    it('a task short, two groupIds or no groupId → red', () => {
      assert.equal(rowsOf(run([t('g1'), t('g1')]))[what], false);
      assert.equal(rowsOf(run([t('g1'), t('g1'), t('g2')]))[what], false);
      assert.equal(rowsOf(run([t(null), t(null), t(null)]))[what], false);
    });

    it('a group of zero tickets is never green', () => {
      const v = verdictOf({
        ...base,
        prepared: { kind: 'code', stop: 'plan', groupTickets: [] },
        entered: { facts: { tasks: [] } },
        meta: { road: 'group' },
      });
      assert.equal(rowsOf(v)['группа: 0 задач(и) под одним groupId'], false);
    });
  });

  describe('inbox', () => {
    const prepared = { kind: 'code', stop: 'plan', ticket: 'PROJ-144' };
    const run = (entry) =>
      verdictOf({
        ...base,
        prepared,
        entered: { facts: { entry } },
        meta: { road: 'inbox' },
      });
    const entry = (over = {}) => ({
      source: { kind: 'tracker', key: 'PROJ-144' },
      proof: { kind: 'config', cmdId: 'c' },
      taskId: 't1',
      ...over,
    });
    const FROM = 'входящие: запись из трекера PROJ-144';
    const SELF = 'запись встала в очередь сама (доказательство — запись настройки)';

    it('a tracker entry of the ticket, queued by the config record, started → both green', () => {
      const rows = rowsOf(run(entry()));
      assert.equal(rows[FROM], true);
      assert.equal(rows[SELF], true);
    });

    it('another key, a manual source, a human queue move or no task → red', () => {
      assert.equal(rowsOf(run(entry({ source: { kind: 'tracker', key: 'PROJ-1' } })))[FROM], false);
      assert.equal(
        rowsOf(run(entry({ source: { kind: 'manual', key: 'PROJ-144' } })))[FROM],
        false,
      );
      assert.equal(
        rowsOf(run(entry({ proof: { kind: 'human', cmdId: 'c', at: 1 } })))[SELF],
        false,
      );
      assert.equal(rowsOf(run(entry({ taskId: undefined })))[SELF], false);
    });
  });
});

describe('proof roads: a sabotage counts only on the edit rows of a run that reached its end', () => {
  const row = (what, ok, detail = '') => ({ what, ok, detail });
  const code = (over = {}) => ({
    passed: false,
    rows: [
      row('задача кончилась', true),
      row('исход задачи done', over.done ?? true),
      row('MR открыт и дерево собрано', over.mr ?? true),
      row('скрытые тесты краснеют на базе', true),
      row('скрытые тесты зелёные на итоге', over.hidden ?? false),
    ],
  });
  const names = (rows) => rows.map((r) => r.what);

  it('MR open, hidden tests red on the final tree → caught by the hidden-tests row', () => {
    const got = sabotageCaught(code());
    assert.deepEqual(names(got.caught), ['скрытые тесты зелёные на итоге']);
    assert.deepEqual(got.path, []);
  });

  it('the task failed before the end (core refusal at plan, no MR) → not caught, the path rows named', () => {
    const got = sabotageCaught(code({ done: false, mr: false }));
    assert.deepEqual(got.caught, []);
    assert.deepEqual(names(got.path), ['исход задачи done', 'MR открыт и дерево собрано']);
  });

  it('review: a missed finding with the review posted → caught; review not posted → not', () => {
    const review = (posted) => ({
      passed: false,
      rows: [
        row('исход задачи done', true),
        row('ревью опубликовано в MR', posted),
        row('замечание limit-units (blocking) найдено', false),
        row('замечание no-test (other) найдено', true),
      ],
    });
    assert.deepEqual(names(sabotageCaught(review(true)).caught), [
      'замечание limit-units (blocking) найдено',
    ]);
    assert.deepEqual(sabotageCaught(review(false)).caught, []);
  });

  it('the core final gate refused the incomplete edit → caught by the outcome row; another core refusal → not', () => {
    const failedAt = (detail) => ({
      passed: false,
      rows: [
        row('исход задачи done', false, detail),
        row('MR открыт и дерево собрано', false, 'no MR branch in the journal'),
        row('скрытые тесты зелёные на итоге', false),
      ],
    });
    const gate = sabotageCaught(
      failedAt('failed — unit u1: final-gate: round-cap: final-gate round 3'),
    );
    assert.deepEqual(names(gate.caught), ['исход задачи done']);
    assert.deepEqual(gate.path, []);
    const plan = sabotageCaught(
      failedAt('failed — unit u1: plan: brief-over-budget: brief over budget for step kind plan'),
    );
    assert.deepEqual(plan.caught, []);
    assert.deepEqual(names(plan.path), ['исход задачи done', 'MR открыт и дерево собрано']);
    assert.deepEqual(sabotageCaught(failedAt('open')).caught, []);
  });

  it('failReason: the last fail-task decision of the journal; none → null', () => {
    const dir = mkdtempSync(join(tmpdir(), 'proof-fail-'));
    try {
      assert.equal(failReason(dir), null);
      const line = (output, reasons) =>
        JSON.stringify({ kind: 'decision', data: { class: 'next', output, reasons } });
      writeFileSync(
        join(dir, 'journal.jsonl'),
        [
          line({ kind: 'run-step' }, ['step a']),
          line({ kind: 'fail-task' }, ['fail-task', 'unit u1: plan: brief-over-budget: x']),
          line({ kind: 'fail-task' }, ['fail-task', 'unit u2: final-gate: round-cap: y']),
          '',
        ].join('\n'),
      );
      assert.equal(failReason(dir), 'unit u2: final-gate: round-cap: y');
      // Решение другого вида, чьи причины упоминают fail-task, провалом не считается.
      writeFileSync(
        join(dir, 'journal.jsonl'),
        `${line({ kind: 'run-step' }, ['fail-task', 'unit u3: retry'])}\n`,
      );
      assert.equal(failReason(dir), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('verdict: the outcome row names why the core failed the task', () => {
    const v = verdictOf({
      prepared: { kind: 'code', stop: 'mr' },
      policy: { end: 'ended' },
      evaluation: null,
      final: { ok: false, error: 'no MR branch in the journal' },
      judged: { numbers: { outcome: 'failed' }, leak: { clean: true, files: [] } },
      failed: 'unit u1: final-gate: round-cap: final-gate round 3',
    });
    const outcome = v.rows.find((r) => r.what === 'исход задачи done');
    assert.equal(outcome.detail, 'failed — unit u1: final-gate: round-cap: final-gate round 3');
  });

  it('a passed verdict, no verdict, or only a non-edit row red → nothing caught', () => {
    assert.deepEqual(sabotageCaught({ ...code({ hidden: true }), passed: true }).caught, []);
    assert.deepEqual(sabotageCaught(undefined).caught, []);
    const other = { passed: false, rows: [row('библиотека не утекла в журнал', false)] };
    assert.deepEqual(sabotageCaught(other).caught, []);
  });
});
