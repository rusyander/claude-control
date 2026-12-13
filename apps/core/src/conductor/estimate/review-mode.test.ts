import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EstimateFields } from '@agentdeck/contracts/core/estimate';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { LeadSection } from '@agentdeck/contracts/core/lead';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deps } from '../../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import { layoutOf } from '../../platform/core-home.ts';
import { estimateBody, gitRepo, testEnv, type TestEnv } from '../split/__fixtures__/split-stand.ts';
import { createTaskRegistry, type TaskRegistry } from '../tasks.ts';
import { estimateTask } from './estimate.ts';
import { humanTextOf } from './review-mode.ts';

/**
 * Закреплённый режим моделей ревью (S3, D3): настоящая оценка над временным git-репозиторием.
 * Старшинство форма → слова → проект → машина → профиль; слово ядро сверяет само по тексту
 * человека — подделка и слово из тела тикета дают отказ до создания задачи.
 */

let root: string;
let registry: TaskRegistry;
let env: TestEnv;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'core-review-mode-'));
  const layout = layoutOf(join(root, 'home'));
  registry = createTaskRegistry(layout.tasks, deps());
  env = testEnv(layout.scenarios);
});
afterAll(() => {
  registry.closeAll();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const withLead = (section: LeadSection | undefined): TestEnv => ({
  ...env,
  leadConfig: () => ({ section }),
});

const createdOf = (taskId: string) => {
  const { lines } = readJournalLines(join(registry.tasksDir, taskId), taskId);
  return (lines.find((l) => l.kind === 'task.created') as JournalLine<'task.created'>).data;
};

const TRACKER = {
  kind: 'tracker' as const,
  key: 'PROJ-7',
  title: 'Ticket',
  body: 'Нужно строгое ревью этой правки',
  fetchedAt: 1,
  digest: 'a'.repeat(64),
};

async function pin(repo: string, over: Partial<EstimateFields>, at: TestEnv = env) {
  const out = await estimateTask(
    estimateBody([repo], { scenario: { preset: 'review-only' }, ...over }),
    registry,
    at,
  );
  if (out.status === 422) throw new Error(out.problems.join('; '));
  return { reply: out.reply, created: createdOf(out.reply.taskId) };
}

describe('review mode pin at task creation', () => {
  it('no claim, no lead port → mixed from the profile; the reply and task.created agree', async () => {
    const { reply, created } = await pin(gitRepo(root, 'plain'), {});
    expect(created.reviewMode).toEqual({ mode: 'mixed', source: 'profile' });
    expect(reply.reviewMode).toEqual({ mode: 'mixed', source: 'profile' });
  });

  it('precedence: defaults < project < words < form', async () => {
    const repo = gitRepo(root, 'prec');
    const first = await pin(repo, {}, withLead({ defaults: { reviewMode: 'fast' } }));
    expect(first.created.reviewMode).toEqual({ mode: 'fast', source: 'defaults' });
    const repoKey = first.created.repos[0]!.repoKey;
    const lead = withLead({
      defaults: { reviewMode: 'fast' },
      projects: { [repoKey]: { reviewMode: 'strict' } },
    });
    expect((await pin(repo, {}, lead)).created.reviewMode).toEqual({
      mode: 'strict',
      source: 'project',
    });
    const words = await pin(
      repo,
      {
        request: 'сделай быстрое ревью',
        reviewMode: { mode: 'fast', source: 'words', word: 'быстрое' },
      },
      withLead({ projects: { [repoKey]: { reviewMode: 'strict' } } }),
    );
    expect(words.created.reviewMode).toEqual({ mode: 'fast', source: 'words', word: 'быстрое' });
    const form = await pin(
      repo,
      { request: 'сделай быстрое ревью', reviewMode: { mode: 'strict', source: 'form' } },
      lead,
    );
    expect(form.created.reviewMode).toEqual({ mode: 'strict', source: 'form' });
  });

  it('a forged words claim is refused with 422 before any task directory exists', async () => {
    const repo = gitRepo(root, 'forged');
    const before = readdirSync(registry.tasksDir).length;
    const forged = await estimateTask(
      estimateBody([repo], {
        scenario: { preset: 'review-only' },
        request: 'просто сделай ревью',
        reviewMode: { mode: 'strict', source: 'words', word: 'строгое' },
      }),
      registry,
      env,
    );
    expect(forged.status).toBe(422);
    if (forged.status !== 422) return;
    expect(forged.problems.join(' ')).toMatch(/words claim "строгое" \(strict\) is not in/);
    const mismatched = await estimateTask(
      estimateBody([repo], {
        scenario: { preset: 'review-only' },
        request: 'сделай быстрое ревью',
        reviewMode: { mode: 'strict', source: 'words', word: 'быстрое' },
      }),
      registry,
      env,
    );
    expect(mismatched.status).toBe(422);
    if (mismatched.status === 422)
      expect(mismatched.problems.join(' ')).toMatch(/the request reads fast \("быстрое"\)/);
    // Тот же режим, но слово не то, что в тексте: заявка всё равно подделана — слово сверяется само.
    const otherWord = await estimateTask(
      estimateBody([repo], {
        scenario: { preset: 'review-only' },
        request: 'сделай строгое ревью',
        reviewMode: { mode: 'strict', source: 'words', word: 'тщательное' },
      }),
      registry,
      env,
    );
    expect(otherWord.status).toBe(422);
    if (otherWord.status === 422)
      expect(otherWord.problems.join(' ')).toMatch(/the request reads strict \("строгое"\)/);
    expect(readdirSync(registry.tasksDir).length).toBe(before);
  });

  it('ticket text never picks the mode: a words claim on the ticket body is refused, the human own words count', async () => {
    const repo = gitRepo(root, 'ticket');
    const onTicket = await estimateTask(
      estimateBody([repo], {
        scenario: { preset: 'review-only' },
        request: TRACKER.body,
        source: TRACKER,
        reviewMode: { mode: 'strict', source: 'words', word: 'строгое' },
      }),
      registry,
      env,
    );
    expect(onTicket.status).toBe(422);
    const own = await pin(repo, {
      request: `${TRACKER.body}\n\nИ быстрое ревью потом`,
      source: TRACKER,
      reviewMode: { mode: 'fast', source: 'words', word: 'быстрое' },
    });
    expect(own.created.reviewMode).toEqual({ mode: 'fast', source: 'words', word: 'быстрое' });
    // Без заявки тело тикета со «строгим ревью» ничего не выбирает — решает настройка.
    const silent = await pin(repo, { request: TRACKER.body, source: TRACKER });
    expect(silent.created.reviewMode).toEqual({ mode: 'mixed', source: 'profile' });
  });

  it('humanTextOf cuts tracker and group-item bodies, keeps text and voice', () => {
    const base = { request: 'A строгое ревью B', title: 't' } as EstimateFields;
    const snap = (kind: 'tracker' | 'group-item' | 'text' | 'voice') => ({
      ...TRACKER,
      kind,
      body: 'строгое ревью',
    });
    expect(humanTextOf({ ...base, source: snap('tracker') }).trim()).toBe('A   B'.trim());
    expect(humanTextOf({ ...base, sources: [snap('group-item')] })).not.toMatch(/строгое/);
    expect(humanTextOf({ ...base, source: snap('text') })).toBe('A строгое ревью B');
    expect(humanTextOf({ ...base, source: snap('voice') })).toBe('A строгое ревью B');
  });

  it('the replay answers the same pin', async () => {
    const repo = gitRepo(root, 'replay');
    const body = estimateBody([repo], {
      scenario: { preset: 'review-only' },
      reviewMode: { mode: 'fast', source: 'form' },
    });
    const first = await estimateTask(body, registry, env);
    const again = await estimateTask(body, registry, env);
    if (first.status === 422 || again.status === 422) throw new Error('refused');
    expect(again.status).toBe(200);
    expect(again.reply.reviewMode).toEqual({ mode: 'fast', source: 'form' });
  });
});
