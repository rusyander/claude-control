import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CoreWriteIntent } from '../../conductor/run/run.types.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { humanHooks } from '../conductor-wiring/human.ts';
import { REAL_PUBLISH_TIMEOUT_MS } from '../guard-wiring/__fixtures__/guard-stand.ts';
import {
  closePublishStands,
  composed,
  publishStand as stand,
} from './__fixtures__/publish-stand.ts';

/**
 * Сборка под финальную проверку через настоящую проводку публикации (настоящий прогон этапа 13
 * ts-l-03): голова прошлой сборки уже могла уйти преемнику и в слияние интеграции, поэтому
 * следующая сборка её не переписывает — даже когда сито отказывает сообщению после неё и хвост
 * схлопывается. Голова прошлой сборки берётся из строки `publish.composed` журнала.
 *
 * @covers bootstrap/publish-wiring/compose.ts
 */

afterEach(closePublishStands);

const OK = { verdict: { ok: true as const }, compositionId: null as string | null };

describe(
  'compose for the final gate keeps the head of the previous composition',
  {
    timeout: REAL_PUBLISH_TIMEOUT_MS,
  },
  () => {
    it('a commit after the first composition whose message the sieve refuses squashes only the tail: the first composed commit stays first', async () => {
      const one = await stand();
      // Два коммита в первой сборке: голова прошлой сборки — ПОСЛЕДНИЙ из них, не первый.
      writeFileSync(join(one.st.copy, 'early.txt'), 'early\n');
      one.st.g(one.st.copy, 'add', '-A');
      one.st.g(one.st.copy, 'commit', '-q', '-m', 'feat: early');
      await composed(one);
      const first = one.lines('publish.composed')[0]!.commits as string[];
      expect(first).toHaveLength(2);
      // Круг правки: сообщение называет локальный путь копии — сито его не пропустит.
      writeFileSync(join(one.st.copy, 'late.txt'), 'late\n');
      one.st.g(one.st.copy, 'add', '-A');
      one.st.g(one.st.copy, 'commit', '-q', '-m', `fix: see ${one.st.copy.replace(/\\/g, '/')}`);
      const compositionId = newId();
      const got = await one.wiring.hooks.onFinalGate!(one.u, { ...OK, compositionId });
      expect(got).toEqual({ verdict: { ok: true }, compositionId });
      const second = one.lines('publish.composed').at(-1)!;
      expect(second).toMatchObject({ compositionId, shape: 'squashed' });
      expect((second.commits as string[]).slice(0, 2)).toEqual(first);
      expect(second.commits).toHaveLength(3);
    });

    it('ts-s-04: a commit message with prose words of Object.prototype (`__proto__`, `constructor`) composes, the message goes out unchanged', async () => {
      const one = await stand();
      const message =
        'fix: toJSON runs once, undefined members are skipped, __proto__ stays an ordinary key\n\nThe constructor now takes a value; toString and valueOf are plain words here.';
      writeFileSync(join(one.st.copy, 'proto.txt'), 'proto\n');
      one.st.g(one.st.copy, 'add', '-A');
      one.st.g(one.st.copy, 'commit', '-q', '-m', message);
      const compositionId = newId();
      const got = await one.wiring.hooks.onFinalGate!(one.u, { ...OK, compositionId });
      expect(got).toEqual({ verdict: { ok: true }, compositionId });
      const composedRow = one.lines('publish.composed').at(-1)!;
      const head = (composedRow.commits as string[]).at(-1)!;
      expect(one.st.g(one.st.copy, 'log', '-1', '--format=%B', head).trim()).toBe(message);
    });

    it('real6 H: the composition commit happens inside the executor bracket of own writes (ownWrite)', async () => {
      const one = await stand();
      writeFileSync(join(one.st.copy, 'own.txt'), 'own\n');
      const before = one.st.g(one.st.copy, 'rev-parse', 'HEAD');
      const seen: string[] = [];
      const ownWrite = async <T>(write: () => Promise<T>, intent?: string): Promise<T> => {
        seen.push(`in ${one.st.g(one.st.copy, 'rev-parse', 'HEAD')} ${intent}`);
        const got = await write();
        seen.push(`out ${one.st.g(one.st.copy, 'rev-parse', 'HEAD')}`);
        return got;
      };
      const compositionId = newId();
      const got = await one.wiring.hooks.onFinalGate!(
        { ...one.u, ownWrite },
        { ...OK, compositionId },
      );
      expect(got).toEqual({ verdict: { ok: true }, compositionId });
      const head = (one.lines('publish.composed').at(-1)!.commits as string[]).at(-1)!;
      // Сдвиг HEAD от сборки целиком внутри скобки: до неё — прежняя голова, после — собранная.
      // Сборка обещает коммит только несохранённого: по этому зона снимка называет вошедшее сверх него.
      expect(seen).toEqual([`in ${before} commit-dirty`, `out ${head}`]);
      expect(head).not.toBe(before);
    });

    it('real6 🔵1: a human edit landing inside the composition write is named by the next reconcile, the composed own file and HEAD are not', async () => {
      const one = await stand();
      writeFileSync(join(one.st.copy, 'own.txt'), 'own\n');
      const human = humanHooks({ registry: { live: () => one.task }, note: () => {} } as never);
      // Конец шага: `own.txt` — работа сессии, уже в основе.
      await human.postStep!(one.s, null);
      const ownWrite = async <T>(write: () => Promise<T>, intent?: CoreWriteIntent): Promise<T> => {
        await human.beforeCoreWrite!(one.u, intent);
        try {
          // Правка человека легла в окно записи — до `git add -A` сборки, как при долгом хуке коммита.
          writeFileSync(join(one.st.copy, 'late.txt'), 'late\n');
          return await write();
        } finally {
          await human.afterCoreWrite!(one.u, intent);
        }
      };
      const got = await one.wiring.hooks.onFinalGate!(
        { ...one.u, ownWrite },
        { ...OK, compositionId: newId() },
      );
      // Правка вошла в коммит сверх проверенного дерева: сборка отказала, а не опубликовала чужое.
      expect(got.verdict).toMatchObject({ ok: false, code: 'compose-tree-moved' });
      const brief = (await human.preStep!(one.s)).sections;
      expect(brief.map((x) => x.id)).toEqual(['external-edits']);
      expect(brief[0]?.text).toContain('- late.txt');
      expect(brief[0]?.text).not.toContain('own.txt');
      expect(brief[0]?.text).not.toContain('HEAD moved');
    });
  },
);
