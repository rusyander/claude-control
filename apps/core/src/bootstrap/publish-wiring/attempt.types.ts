import type { ForgePort } from '@agentdeck/contracts/core/forge';
import type { StepCtx } from '../../conductor/run/run.types.ts';
import type { LiveTask } from '../../journal/resume.ts';
import type { GitOptions } from '../../platform/git/git.types.ts';
import type { OutboxPort } from '../../publisher/push/push.types.ts';
import type { ReadyJudge } from '../../publisher/ready/ready.ts';
import type { TrackerCommentPort } from '../../publisher/tracker-comment.ts';

export interface ForgeAccess {
  port: ForgePort;
  /** Доступ к пушу парами окружения; `null` — git берёт свой (помощник человека). */
  credential: { kind: 'gitlab' | 'github'; token: string } | null;
}

export interface AttemptDeps {
  coreHome: string;
  git: GitOptions;
  now: () => number;
  forgeFor(url: string): ForgeAccess | null;
  judge: ReadyJudge;
  outbox(task: LiveTask, s: StepCtx): OutboxPort;
  /** Комментарий назад в тикет при открытии MR (Z7, P166); нет — не пишется никогда. */
  commentBack?(task: LiveTask, outbox: OutboxPort): TrackerCommentPort;
}
