/**
 * Опрос политики и правка деления (`drive`, WP13, F-94/F-95): отвергнутая ядром правка не помечается
 * как сделанная и не уходит в «деление принято», прогон кончается названной причиной.
 *
 *   node --test tools/qa/proof/policy-handoff.test.mjs
 *
 * Стенд — временный дом ядра с настоящим журналом задачи (его читает настоящий `taskEnded`);
 * подставлены только HTTP-вызов панели (`api`) и команда ядра (`client.command`).
 */
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { drive } from './policy.mjs';

const roots = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const TASK = '01a1e014-b78d-7000-875f-3e3e09e85b22';
const unit = (name, ownedPaths) => ({ name, ownedPaths, deps: [], contract: false });
const MIXED = [unit('lib', ['packages/lib/a.ts', 'apps/web/b.ts'])];

/** Стенд с одной задачей, у которой открыт вопрос о делении; `command` — подставленный ответ ядра. */
function fixture(reply) {
  const coreHome = mkdtempSync(join(tmpdir(), 'proof-policy-'));
  roots.push(coreHome);
  const journal = join(coreHome, 'tasks', TASK, 'journal.jsonl');
  mkdirSync(join(coreHome, 'tasks', TASK), { recursive: true });
  writeFileSync(journal, `${JSON.stringify({ at: 1, kind: 'task.created', data: {} })}\n`);
  const view = {
    state: 'running',
    split: { units: MIXED },
    asks: [{ askId: 'a1', state: 'open', source: 'launch', dedupe: 'split:S1' }],
  };
  const sent = [];
  const stand = { coreHome, api: async () => ({ body: { view } }) };
  const client = {
    command: async (taskId, kind, fields) => {
      sent.push({ kind, fields });
      return reply(kind, { journal, view });
    },
  };
  return { stand, client, sent, log: [] };
}

const run = (fx, extra = {}) =>
  drive({
    stand: fx.stand,
    client: fx.client,
    taskId: TASK,
    stop: 'mr',
    kind: 'code',
    minutes: 0.05,
    log: fx.log,
    forceHandoff: true,
    ...extra,
  });

describe('drive: the handoff edit', () => {
  it('F-94: a rejected edit ends the run as "handoff-refused" with the core code and reason, and never approves the split', async () => {
    const fx = fixture(() => ({
      status: 200,
      applied: false,
      body: { status: 'rejected', code: 'split-refused', reason: 'too many units' },
    }));
    const ended = await run(fx);
    assert.equal(ended.end, 'handoff-refused');
    assert.equal(ended.code, 'split-refused');
    assert.equal(ended.reason, 'too many units');
    assert.deepEqual(
      fx.sent.map((c) => c.kind),
      ['edit-split'],
    );
    const entry = fx.log.find((l) => l.act === 'handoff-refused');
    assert.equal(entry.code, 'split-refused');
    assert.equal(entry.reason, 'too many units');
  });

  it('F-463: a transient answer (503, 409) is retried, the run goes on after the edit applies', async () => {
    for (const bad of [503, 409]) {
      let tries = 0;
      const fx = fixture((kind, { journal, view }) => {
        if (kind === 'edit-split') {
          tries += 1;
          if (tries === 1) return { status: bad, applied: false, body: { code: 'state-conflict' } };
          view.asks = [{ askId: 'a2', state: 'open', source: 'launch', dedupe: 'split:S2' }];
          return { status: 200, applied: true, body: { status: 'applied' } };
        }
        appendFileSync(journal, `${JSON.stringify({ at: 2, kind: 'task.ended', data: {} })}\n`);
        return { status: 200, applied: true, body: { status: 'applied' } };
      });
      const ended = await run(fx, { minutes: 0.3 });
      assert.equal(ended.end, 'ended', String(bad));
      assert.deepEqual(
        fx.sent.map((c) => c.kind),
        ['edit-split', 'edit-split', 'approve-split'],
        String(bad),
      );
      assert.ok(
        fx.log.some((l) => l.act === 'handoff-retry'),
        String(bad),
      );
    }
  });

  it('F-463: a transient answer that never clears still ends the run after three tries', async () => {
    const fx = fixture(() => ({ status: 503, applied: false, body: {} }));
    const ended = await run(fx, { minutes: 0.5 });
    assert.equal(ended.end, 'handoff-refused');
    assert.equal(fx.sent.length, 3);
  });

  it('F-462: a split already at the schema limit is logged as a limit, not as an edit not needed', async () => {
    const fx = fixture((kind, { journal }) => {
      appendFileSync(journal, `${JSON.stringify({ at: 2, kind: 'task.ended', data: {} })}\n`);
      return { status: 200, applied: true, body: { status: 'applied' } };
    });
    const units = Array.from({ length: 19 }, (_, i) => unit(`u${i}`, [`tools/u${i}.ts`]));
    fx.stand.api = async () => ({
      body: {
        view: {
          state: 'running',
          split: { units: [...units, ...MIXED] },
          asks: [{ askId: 'a1', state: 'open', source: 'launch', dedupe: 'split:S1' }],
        },
      },
    });
    await run(fx);
    const entry = fx.log.find((l) => l.act === 'handoff-not-needed');
    assert.equal(entry.limit, true);
    assert.match(entry.why, /20/);
  });

  it('an applied edit is followed by the approval of the new split', async () => {
    let edited = false;
    const fx = fixture((kind, { journal, view }) => {
      if (kind === 'edit-split') {
        edited = true;
        // Ядро ответило новым вопросом о делении — по нему политика принимает правку.
        view.asks = [{ askId: 'a2', state: 'open', source: 'launch', dedupe: 'split:S2' }];
        return { status: 200, applied: true, body: { status: 'applied' } };
      }
      appendFileSync(journal, `${JSON.stringify({ at: 2, kind: 'task.ended', data: {} })}\n`);
      return { status: 200, applied: true, body: { status: 'applied' } };
    });
    const ended = await run(fx);
    assert.equal(edited, true);
    assert.equal(ended.end, 'ended');
    assert.deepEqual(
      fx.sent.map((c) => c.kind),
      ['edit-split', 'approve-split'],
    );
  });
});
