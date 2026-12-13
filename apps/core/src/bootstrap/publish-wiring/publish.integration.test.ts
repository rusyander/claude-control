import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { REVIEW_THREAD_BODIES } from '@agentdeck/stub-forge';
import { afterEach, describe, expect, it } from 'vitest';
import { refutedVerdictData } from '../../conductor/requirements/__fixtures__/refuted-verdict.ts';
import { withOwnWrite } from '../../conductor/run/hooks.ts';
import type { CoreWrite } from '../../conductor/run/run.types.ts';
import { presetOf } from '../../conductor/scenario/index.ts';
import { SOLO_UNIT } from '../../journal/__fixtures__/journal-harness.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { UNMET_LINE_BYTES } from '../conductor-wiring/fix-brief.ts';
import { humanHooks } from '../conductor-wiring/human.ts';
import { REAL_PUBLISH_TIMEOUT_MS } from '../guard-wiring/__fixtures__/guard-stand.ts';
import {
  closePublishStands,
  composed,
  publishStand as stand,
} from './__fixtures__/publish-stand.ts';

/** Стенд — `__fixtures__/publish-stand.ts` (общий с пробой сдачи). */

afterEach(closePublishStands);

const SCENARIO = { id: 'feature', version: 1 } as const;

const OK = { verdict: { ok: true as const }, compositionId: null as string | null };

describe('publish wiring', { timeout: REAL_PUBLISH_TIMEOUT_MS }, () => {
  it('composes the gated worktree, pushes, takes the MR id from the forge, reads threads once', async () => {
    const one = await stand('review-threads-unseen');
    const compositionId = await composed(one);
    expect(one.lines('publish.composed')).toEqual([
      expect.objectContaining({ compositionId, shape: 'kept', commits: [expect.any(String)] }),
    ]);
    const head = one.st.g(one.st.copy, 'rev-parse', 'HEAD');
    const got = await one.wiring.hooks.onPublish!(one.s, compositionId);
    expect(got).toEqual({ kind: 'published', mrIid: expect.any(Number) });
    expect(one.st.g(one.st.bare, 'rev-parse', `refs/heads/${one.st.branch}`)).toBe(head);
    const mr = one.lines('publish.mr');
    expect(mr).toEqual([expect.objectContaining({ mrIid: (got as { mrIid: number }).mrIid })]);
    const read = one.lines('publish.read');
    expect(read).toHaveLength(1);
    expect((read[0]!.threads as unknown[]).length).toBe(2);
    // Повтор: ни второго пуша, ни второго MR, ни второго чтения нитей.
    const again = await one.wiring.hooks.onPublish!(one.s, compositionId);
    expect(again).toEqual(got);
    const started = one.lines('action.started').map((d) => d.kind);
    expect(started.filter((k) => k === 'push')).toHaveLength(1);
    expect(started.filter((k) => k === 'mr-create')).toHaveLength(1);
    expect(one.lines('publish.read')).toHaveLength(1);
    expect(one.stub.requests.some((r) => r.forbidden)).toBe(false);
  });

  it('the answer-reviewers step gets a threads section with every open reviewer note; other steps get none', async () => {
    const one = await stand('review-threads-unseen');
    const compositionId = await composed(one);
    await one.wiring.hooks.onPublish!(one.s, compositionId);
    const answer = presetOf(SCENARIO)!.steps.find((s) => s.kind === 'answer-reviewers')!;
    const got = await one.wiring.hooks.preStep!({ ...one.s, stepId: newId(), def: answer });
    expect(got.verdict).toEqual({ ok: true });
    expect(got.sections.map((x) => x.id)).toEqual(['threads']);
    for (const body of REVIEW_THREAD_BODIES) expect(got.sections[0]!.text).toContain(body);
    expect(got.sections[0]!.text).toContain('reviewer: ');
    const other = await one.wiring.hooks.preStep!(one.s);
    expect(other.sections).toEqual([]);
  });

  it('threads unreadable at the forge: the section names the reason instead of an empty brief', async () => {
    const one = await stand('review-threads-unseen');
    const compositionId = await composed(one);
    await one.wiring.hooks.onPublish!(one.s, compositionId);
    one.stub.fault({ kind: 'status', status: 502, path: '/discussions' });
    const answer = presetOf(SCENARIO)!.steps.find((s) => s.kind === 'answer-reviewers')!;
    const got = await one.wiring.hooks.preStep!({ ...one.s, stepId: newId(), def: answer });
    expect(got.sections).toEqual([
      expect.objectContaining({ id: 'threads', text: expect.stringMatching(/could not be read/) }),
    ]);
  });

  it('a destructive migration the task asks for publishes and is disclosed in the MR description', async () => {
    // Форма прогона be-m-01: единица владеет только миграцией 0004, верхняя половина роняет
    // колонку, нижняя её возвращает; тестового файла нет — проверка миграции — её прогон.
    const one = await stand();
    const up = 'migrations/0004_drop_items_updated_at.up.sql';
    const down = 'migrations/0004_drop_items_updated_at.down.sql';
    mkdirSync(join(one.st.copy, 'migrations'));
    writeFileSync(join(one.st.copy, up), 'ALTER TABLE items DROP COLUMN updated_at;\n');
    writeFileSync(
      join(one.st.copy, down),
      'ALTER TABLE items ADD COLUMN updated_at timestamptz;\n',
    );
    const compositionId = await composed(one);
    expect(await one.wiring.hooks.onPublish!(one.s, compositionId)).toEqual({
      kind: 'published',
      mrIid: expect.any(Number),
    });
    const disclosure = `## Destructive changes\nThese files drop or rewrite existing data; review them before merging:\n- \`${up}\``;
    expect(one.stub.state().mrs[0]!.body).toContain(disclosure);
    expect(one.stub.state().mrs[0]!.body).not.toContain(down);
    // Тела соседних MR сверяются после открытия — своё тело то же, раздел не снимается правкой.
    expect(one.lines('action.started').map((d) => d.kind)).not.toContain('mr-update');

    // Соседняя единица того же репозитория с открытым MR: её тело пишется с её собственными
    // разрушающими файлами, прочитанными из её копии, а не без раздела.
    const other = newId();
    const mrLine = one.lines('publish.mr')[0]!;
    one.task.append({
      kind: 'unit.created',
      actor: 'core',
      unitId: other,
      data: {
        unitId: other,
        repoKey: 'r1',
        branch: 'agentdeck/other',
        ownedPaths: [],
        ...SOLO_UNIT,
        name: 'api',
      },
    });
    one.task.append({
      kind: 'resource.created',
      actor: 'core',
      unitId: other,
      data: {
        rid: newId(),
        kind: 'copy',
        owner: 'core',
        release: 'unit-end',
        ref: JSON.stringify({ worktree: one.st.copy, repo: one.st.main }),
      },
    });
    one.task.append({
      kind: 'publish.mr',
      actor: 'core',
      unitId: other,
      data: { ...mrLine, unitId: other } as never,
    });
    expect(await one.wiring.hooks.onPublish!(one.s, compositionId)).toMatchObject({
      kind: 'published',
    });
    // Последней пишет соседняя (её имя в заголовке) — и тоже с разделом.
    expect(one.stub.state().mrs[0]!.title).toBe('Add the feature file (api)');
    expect(one.stub.state().mrs[0]!.body).toContain(disclosure);
  });

  it('a commit after the composition refuses with regate: the tree is compared, not trusted', async () => {
    const one = await stand();
    const compositionId = await composed(one);
    one.st.commitIn(one.st.copy, 'late.txt');
    expect(await one.wiring.hooks.onPublish!(one.s, compositionId)).toMatchObject({
      kind: 'refused',
      next: 'regate',
    });
    expect(one.lines('action.started')).toEqual([]);
  });

  describe('publish refusal names who refuted the requirement (rr-l-01 R6)', () => {
    type Stand = Awaited<ReturnType<typeof stand>>;
    const extract = (one: Stand): string => {
      const requirementId = newId();
      one.task.append({
        kind: 'requirement.extracted',
        actor: 'core',
        data: { requirementId, ordinal: 6, text: 'keep titles', source: 'request', stepId: null },
      });
      return requirementId;
    };
    /**
     * Требование задачи, опровергнутое ревью соседней единицы: строку вердикта пишет настоящий судья
     * (`decideRequirements`) — `evidence` в ней пуст, текст опровержения лежит в `reason`.
     */
    const refuted = (one: Stand, text: string): string => {
      const requirementId = extract(one);
      const data = refutedVerdictData(requirementId, 6, newId(), text);
      one.task.append({ kind: 'requirement.verdict', actor: 'core', data });
      return data.reason;
    };
    const unmetOf = (got: unknown): string => (got as { unmet: string[] }).unmet.join('\n');
    /** В отказе id ревью укорочен до 8 знаков; `;` предмета — запятая (по `;` бриф делит условия). */
    const shortId = (reason: string): string =>
      reason.replace(/^(refuted by review [0-9a-f]{8})[0-9a-f-]*:/, '$1:');

    it("a requirement refuted by a sibling unit's review refuses with the review's reason in the subject", async () => {
      const one = await stand();
      const compositionId = await composed(one);
      const reason = refuted(one, 'catalog.ts:170 keys on titles');
      const got = await one.wiring.hooks.onPublish!(one.s, compositionId);
      expect(got).toMatchObject({ kind: 'refused', next: 'fix-step' });
      expect(unmetOf(got)).toContain(`requirements R6 (open, ${shortId(reason)})`);
      expect(one.lines('action.started')).toEqual([]);
    });

    it('a requirement nobody judged keeps the bare number; a long reason is clipped to the brief line budget', async () => {
      const bare = await stand();
      extract(bare);
      const bareGot = await bare.wiring.hooks.onPublish!(bare.s, await composed(bare));
      expect(unmetOf(bareGot)).toMatch(/requirements R6 — /);
      const long = await stand();
      refuted(long, `catalog.ts:170 ${'x'.repeat(500)}`);
      const longGot = await long.wiring.hooks.onPublish!(long.s, await composed(long));
      const line = unmetOf(longGot)
        .split('\n')
        .find((l) => l.startsWith('requirements R6 ('));
      expect(line).toMatch(
        /^requirements R6 \(open, refuted by review [0-9a-f]{8}: catalog\.ts:170 x+…\) — /,
      );
      expect(Buffer.byteLength(`- ${line}`, 'utf8')).toBeLessThanOrEqual(UNMET_LINE_BYTES);
    });

    it('a verdict with no reason falls back to its first evidence entry and counts the rest', async () => {
      const one = await stand();
      const requirementId = extract(one);
      one.task.append({
        kind: 'requirement.verdict',
        actor: 'core',
        data: {
          requirementId,
          verdict: 'open',
          evidence: ['catalog.ts:170 keys on titles', 'second finding'],
          reason: '',
          decisionSeq: 1,
        },
      });
      const got = await one.wiring.hooks.onPublish!(one.s, await composed(one));
      expect(unmetOf(got)).toContain(
        'requirements R6 (open, evidence: catalog.ts:170 keys on titles +1)',
      );
    });
  });

  it('the base moved with a conflict before the MR: rebase stops, refused resolve-conflict, nothing pushed', async () => {
    const one = await stand();
    writeFileSync(join(one.st.copy, 'a.txt'), 'mine\n');
    const compositionId = newId();
    await one.wiring.hooks.onFinalGate!(one.u, { ...OK, compositionId });
    const mine = one.st.g(one.st.copy, 'rev-parse', 'HEAD');
    writeFileSync(join(one.st.main, 'a.txt'), 'server\n');
    one.st.g(one.st.main, 'commit', '-qam', 'server change');
    one.st.g(one.st.main, 'push', '-q', 'origin', 'main');
    expect(await one.wiring.hooks.onPublish!(one.s, compositionId)).toMatchObject({
      kind: 'refused',
      next: 'resolve-conflict',
    });
    expect(one.st.g(one.st.copy, 'rev-parse', 'HEAD')).toBe(mine);
    expect(
      one.st.run(one.st.bare, ['rev-parse', '--verify', '--quiet', `refs/heads/${one.st.branch}`])
        .status,
    ).not.toBe(0);
  });

  it('real6 H: the rebase the core tries before the MR runs inside the executor bracket of own writes', async () => {
    const one = await stand();
    writeFileSync(join(one.st.copy, 'a.txt'), 'mine\n');
    const compositionId = newId();
    await one.wiring.hooks.onFinalGate!(one.u, { ...OK, compositionId });
    const mine = one.st.g(one.st.copy, 'rev-parse', 'HEAD');
    writeFileSync(join(one.st.main, 'a.txt'), 'server\n');
    one.st.g(one.st.main, 'commit', '-qam', 'server change');
    one.st.g(one.st.main, 'push', '-q', 'origin', 'main');
    const seen: string[] = [];
    const ownWrite = async <T>(write: () => Promise<T>): Promise<T> => {
      seen.push(`in ${one.st.g(one.st.copy, 'rev-parse', 'HEAD')}`);
      const got = await write();
      seen.push(`out ${one.st.g(one.st.copy, 'rev-parse', 'HEAD')}`);
      return got;
    };
    // Перебазировку ядро делает только при конфликте до MR; остановилась — откат, HEAD прежний.
    // Запись в копию всё равно своя: она целиком в скобке, правка человека до неё названа.
    expect(await one.wiring.hooks.onPublish!({ ...one.s, ownWrite }, compositionId)).toMatchObject({
      kind: 'refused',
      next: 'resolve-conflict',
    });
    expect(seen).toEqual([`in ${mine}`, `out ${mine}`]);
  });

  describe('real6 H: a rebase that moves HEAD', () => {
    type Stand = Awaited<ReturnType<typeof stand>>;
    /**
     * Дерево базы и ветки единицы расходятся целиком (`merge-tree` — конфликт), а перебазировка по
     * коммитам проходит: первый коммит единицы — тот же патч, что уже лежит на сервере (при перебазировке
     * он отбрасывается), второй ложится поверх. Так ядро перебазирует, и HEAD копии двигается.
     */
    async function movedByRebase(one: Stand) {
      writeFileSync(join(one.st.copy, 'a.txt'), 'server\n');
      one.st.g(one.st.copy, 'commit', '-qam', 'feat: a');
      writeFileSync(join(one.st.copy, 'a.txt'), 'mine\n');
      const compositionId = newId();
      await one.wiring.hooks.onFinalGate!(one.u, { ...OK, compositionId });
      writeFileSync(join(one.st.main, 'a.txt'), 'server\n');
      one.st.g(one.st.main, 'commit', '-qam', 'server change');
      one.st.g(one.st.main, 'push', '-q', 'origin', 'main');
      const human = humanHooks({ registry: { live: () => one.task }, note: () => {} } as never);
      // Конец шага: снимок копии такой, какой её оставила сессия, до записи ядра.
      await human.postStep!(one.s, null);
      return { compositionId, human };
    }
    const head = (one: Stand): string => one.st.g(one.st.copy, 'rev-parse', 'HEAD');

    it('the bracket records HEAD in X and out Y with X different from Y, and no «HEAD moved» note is made', async () => {
      const one = await stand();
      const { compositionId, human } = await movedByRebase(one);
      const x = head(one);
      const seen: string[] = [];
      const bracket = withOwnWrite([human], one.s).ownWrite;
      const ownWrite: CoreWrite = async (write, intent) => {
        seen.push(`in ${head(one)}`);
        const got = await bracket(write, intent);
        seen.push(`out ${head(one)}`);
        return got;
      };
      const got = await one.wiring.hooks.onPublish!({ ...one.s, ownWrite }, compositionId);
      // Дерево после перебазировки то же, что проверяли (патч сервера уже был в ветке): публикуется.
      expect(got).toMatchObject({ kind: 'published' });
      const y = head(one);
      expect(y).not.toBe(x);
      expect(seen).toEqual([`in ${x}`, `out ${y}`]);
      expect((await human.preStep!(one.s)).sections).toEqual([]);
      expect(one.lines('copy.changed-externally')).toEqual([]);
    });

    it('control: the same rebase with no bracket is reported as «HEAD moved» (the assertion above can go red)', async () => {
      const one = await stand();
      const { compositionId, human } = await movedByRebase(one);
      const x = head(one);
      await one.wiring.hooks.onPublish!(one.s, compositionId);
      expect(head(one)).not.toBe(x);
      const brief = (await human.preStep!(one.s)).sections;
      expect(brief[0]?.text).toContain('HEAD moved');
      expect(one.lines('copy.changed-externally')).toEqual([
        { unitId: one.u.unitId, files: ['HEAD'] },
      ]);
    });
  });

  it('a forge outage waits with a backoff line on EVERY attempt, the count growing per unit', async () => {
    const one = await stand();
    const compositionId = await composed(one);
    // Соседняя единица ждёт форж уже четвёртый раз — ПОСЛЕ сборки этой: её счёт сюда не достаётся.
    const other = newId();
    one.task.append({
      kind: 'unit.created',
      actor: 'core',
      unitId: other,
      data: {
        unitId: other,
        repoKey: 'r1',
        branch: 'agentdeck/other',
        ownedPaths: [],
        ...SOLO_UNIT,
      },
    });
    one.task.append({
      kind: 'publish.backoff',
      actor: 'core',
      unitId: other,
      data: { unitId: other, attempt: 4, waitMs: 600_000, cause: 'earlier outage' },
    });
    one.stub.fault({ kind: 'status', status: 503 });
    for (let i = 0; i < 2; i += 1)
      expect(await one.wiring.hooks.onPublish!(one.s, compositionId)).toMatchObject({
        kind: 'refused',
        next: 'wait-forge',
      });
    const mine = one.lines('publish.backoff').filter((b) => b.unitId === one.u.unitId);
    expect(mine.map((b) => b.attempt)).toEqual([1, 2]);
    expect(one.lines('publish.mr')).toEqual([]);
  });

  it('CI on a live ciWait: a red script goes to the fix step once per head sha; the latest pipeline decides', async () => {
    const red = await stand('ci-code-red', true);
    const redComp = await composed(red);
    expect(await red.wiring.hooks.onPublish!(red.s, redComp)).toMatchObject({
      kind: 'refused',
      next: 'fix-step',
    });
    expect(red.lines('publish.ci')).toEqual([expect.objectContaining({ class: 'code' })]);
    // Тот же красный sha второй раз шагу правки не отдаётся.
    expect(await red.wiring.hooks.onPublish!(red.s, redComp)).toMatchObject({ kind: 'published' });

    const settled = await stand('mr-red-never-settles-green', true);
    const settledComp = await composed(settled);
    expect(await settled.wiring.hooks.onPublish!(settled.s, settledComp)).toMatchObject({
      kind: 'published',
    });
    expect(settled.lines('publish.ci')).toEqual([expect.objectContaining({ class: 'green' })]);
  });

  it('without a live ciWait the pipelines are never read, a red CI does not hold the MR', async () => {
    const one = await stand('ci-code-red', false);
    const compositionId = await composed(one);
    expect(await one.wiring.hooks.onPublish!(one.s, compositionId)).toMatchObject({
      kind: 'published',
    });
    expect(one.lines('publish.ci')).toEqual([]);
    expect(one.stub.requests.some((r) => /pipelines/.test(r.path))).toBe(false);
  });

  it('clean-remote deletes exactly the listed refs and confirms by reading the server', async () => {
    const one = await stand();
    one.st.g(one.st.main, 'push', '-q', 'origin', `main:refs/heads/${one.st.branch}`);
    one.st.g(one.st.main, 'push', '-q', 'origin', 'main:refs/heads/keep-me');
    // Хвост имени совпадает с названной веткой: `ls-remote` его находит, удалять его нельзя.
    one.st.g(one.st.main, 'push', '-q', 'origin', `main:refs/tags/x/refs/heads/${one.st.branch}`);
    const got = await one.wiring.commands.cleanRemote(one.task, {
      refs: [`refs/heads/${one.st.branch}`, 'refs/heads/never-there'],
      remote: null,
    });
    expect(got).toEqual({
      deleted: [`refs/heads/${one.st.branch}`],
      absent: ['refs/heads/never-there'],
      failed: [],
    });
    const left = one.st.g(one.st.bare, 'for-each-ref', '--format=%(refname)');
    expect(left).toContain('refs/heads/keep-me');
    expect(left).toContain('refs/heads/main');
    expect(left).toContain(`refs/tags/x/refs/heads/${one.st.branch}`);
    expect(left.split('\n')).not.toContain(`refs/heads/${one.st.branch}`);
    expect(one.lines('action.started').map((d) => d.kind)).toEqual(['ref-delete']);
  });
});

const TRAILER = '\n\nCo-Authored-By: Helper <helper@example.com>';

/** Коммит файла в копии с заданным сообщением. */
function commitMsg(one: Awaited<ReturnType<typeof stand>>, file: string, message: string): string {
  writeFileSync(join(one.st.copy, file), `${file}\n`);
  one.st.g(one.st.copy, 'add', '-A');
  one.st.g(one.st.copy, 'commit', '-q', '-m', message);
  return one.st.g(one.st.copy, 'rev-parse', 'HEAD');
}

describe(
  'publish wiring: every outgoing commit message is judged, side branches and merges too (R3-1, R3-2)',
  {
    timeout: REAL_PUBLISH_TIMEOUT_MS,
  },
  () => {
    it('a topic branch off a trailered own commit merged back → the old commit is still reachable: refused fix-step, nothing pushed', async () => {
      const one = await stand();
      const a = commitMsg(one, 'a.txt', `feat: a${TRAILER}`);
      one.st.g(one.st.copy, 'checkout', '-q', '-b', 'topic');
      commitMsg(one, 'c.txt', 'feat: c');
      one.st.g(one.st.copy, 'checkout', '-q', one.st.branch);
      commitMsg(one, 'b.txt', 'feat: b');
      one.st.g(one.st.copy, 'merge', '-q', '--no-ff', '-m', 'Merge topic', 'topic');
      const compositionId = await composed(one);
      // Своя линия переписана без подписи, но старый `a` — родитель `c` — уходит вместе со слиянием.
      const head = one.st.g(one.st.copy, 'rev-parse', 'HEAD');
      expect(one.st.g(one.st.copy, 'merge-base', '--is-ancestor', a, head)).toBe('');
      const got = await one.wiring.hooks.onPublish!(one.s, compositionId);
      expect(got).toMatchObject({ kind: 'refused', next: 'fix-step' });
      // Отказ называет коммит, который переписать: короткий sha и тема.
      expect((got as { unmet: string[] }).unmet).toContain(
        `text commit ${a.slice(0, 12)} "feat: a" — commit message carries an attribution trailer`,
      );
      expect(one.lines('action.started')).toEqual([]);
    });

    it('a trailered merge on a side branch (off the first-parent line) → refused fix-step, nothing pushed', async () => {
      const one = await stand();
      commitMsg(one, 'a.txt', 'feat: a');
      one.st.g(one.st.copy, 'checkout', '-q', '-b', 't2');
      commitMsg(one, 'y.txt', 'feat: y');
      one.st.g(one.st.copy, 'checkout', '-q', '-b', 't1', one.st.branch);
      commitMsg(one, 'x.txt', 'feat: x');
      one.st.g(one.st.copy, 'merge', '-q', '--no-ff', '-m', `Merge t2 into t1${TRAILER}`, 't2');
      const side = one.st.g(one.st.copy, 'rev-parse', 'HEAD');
      one.st.g(one.st.copy, 'checkout', '-q', one.st.branch);
      one.st.g(one.st.copy, 'merge', '-q', '--no-ff', '-m', 'Merge t1', 't1');
      const compositionId = await composed(one);
      const got = await one.wiring.hooks.onPublish!(one.s, compositionId);
      expect(got).toMatchObject({ kind: 'refused', next: 'fix-step' });
      expect((got as { unmet: string[] }).unmet).toContain(
        `text commit ${side.slice(0, 12)} "Merge t2 into t1" — commit message carries an attribution trailer`,
      );
      expect(one.lines('action.started')).toEqual([]);
    });

    it('a refused message on a side-branch commit → the refusal names its sha only, never the refused text', async () => {
      const one = await stand();
      one.st.g(one.st.copy, 'checkout', '-q', '-b', 'topic');
      const dir = one.st.copy.replace(/\\/g, '/');
      const c = commitMsg(one, 'c.txt', `feat: c, see ${dir}/c.txt`);
      one.st.g(one.st.copy, 'checkout', '-q', one.st.branch);
      commitMsg(one, 'b.txt', 'feat: b');
      one.st.g(one.st.copy, 'merge', '-q', '--no-ff', '-m', 'Merge topic', 'topic');
      const compositionId = await composed(one);
      const got = await one.wiring.hooks.onPublish!(one.s, compositionId);
      expect(got).toMatchObject({ kind: 'refused', next: 'fix-step' });
      const unmet = (got as { unmet: string[] }).unmet;
      expect(unmet).toContain(`text commit ${c.slice(0, 12)} — outgoing text refused`);
      expect(unmet.join('\n')).not.toContain(dir);
      expect(one.lines('action.started')).toEqual([]);
    });

    it('a trailered commit already on the server base, merged into the unit branch → not judged as outgoing: published', async () => {
      const one = await stand();
      commitMsg(one, 'a.txt', 'feat: a');
      // Коммит есть только на сервере (ветка `srv` → `main` сервера): локальная `main`, база
      // единицы без закрепления, его не несёт — исключить его может только база на сервере.
      one.st.g(one.st.main, 'checkout', '-q', '-b', 'srv');
      writeFileSync(join(one.st.main, 'm.txt'), 'm\n');
      one.st.g(one.st.main, 'add', '-A');
      one.st.g(one.st.main, 'commit', '-q', '-m', `feat: m on main${TRAILER}`);
      one.st.g(one.st.main, 'push', '-q', 'origin', 'srv:main');
      one.st.g(one.st.main, 'checkout', '-q', 'main');
      expect(one.st.g(one.st.main, 'rev-list', '--count', 'main..srv')).toBe('1');
      one.st.g(one.st.copy, 'merge', '-q', '--no-ff', '-m', 'Merge main', 'srv');
      const compositionId = await composed(one);
      const got = await one.wiring.hooks.onPublish!(one.s, compositionId);
      expect(got).toEqual({ kind: 'published', mrIid: expect.any(Number) });
    });

    it('a trailered base-style merge on the unit line is re-messaged by compose → published without the trailer', async () => {
      const one = await stand();
      commitMsg(one, 'a.txt', 'feat: a');
      one.st.g(one.st.copy, 'checkout', '-q', '-b', 'side');
      commitMsg(one, 's.txt', 'feat: s');
      one.st.g(one.st.copy, 'checkout', '-q', one.st.branch);
      commitMsg(one, 'b.txt', 'feat: b');
      one.st.g(one.st.copy, 'merge', '-q', '--no-ff', '-m', `Merge side${TRAILER}`, 'side');
      const compositionId = await composed(one);
      const got = await one.wiring.hooks.onPublish!(one.s, compositionId);
      expect(got).toEqual({ kind: 'published', mrIid: expect.any(Number) });
      const pushed = one.st.g(one.st.bare, 'log', '--format=%B', `refs/heads/${one.st.branch}`);
      expect(pushed).toContain('Merge side');
      expect(pushed).not.toContain('Co-Authored-By');
    });
  },
);
