import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CREATED, deps, openFresh } from '../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../journal/read-lines.ts';
import { COPY_DIR_SUFFIX } from '@agentdeck/dlp/secret-mask';
import { unitCopyOf } from '../conductor/copy/index.ts';
import { WORKTREES_DIR_SUFFIX } from '../conductor/copy/location.ts';
import { newId } from '../lib/ids/uuidv7.ts';
import { journaledKey, startedKey } from './observer-wiring/agent-events.ts';
import { dlpSecretMask } from './secret-mask.ts';

/**
 * Маска журнала, которую подключает загрузка (P61), через настоящий журнал в обе стороны:
 * хеши и коммиты — идентификаторы, а не секреты (без них `task.created` с хешем профиля и
 * `layer.changed` отвергались схемой, ref и ключ идемпотентности ложились «••••••»); настоящий
 * ключ, в том числе hex под секретным именем, по-прежнему не доходит до диска.
 */
const SHA256 = createHash('sha256').update('profile').digest('hex');
const GIT_SHA = createHash('sha1').update('commit').digest('hex');
const VENDOR_KEY = 'sk-ant-api03-Zx9Qw8Er7Ty6Ui5Op4As3Df2Gh1Jk0LzXcVbNm';
const HEX_TOKEN = createHash('sha1').update('token').digest('hex');

describe('journal secret mask wired by boot', () => {
  it('a DLP mask label after "key:" is already masked — the session prompt keeps it verbatim', () => {
    // The panel masks a pasted key as [КЛЮЧ_1]; the journal mask used to take the label for the
    // value of the "key:" pair and hide it as ••••••, so the model never saw the label.
    const prompt = 'Human (current request): Here is the key: [КЛЮЧ_1]';
    expect(dlpSecretMask(prompt)).toEqual({ text: prompt, count: 0 });
  });

  it('B1 hash- and commit-shaped identifiers reach the journal verbatim', async () => {
    const { task, dir, taskId } = await openFresh(undefined, deps({ mask: dlpSecretMask }));
    task.append({
      kind: 'task.created',
      actor: 'core',
      data: {
        ...CREATED,
        profilePins: [{ repoKey: 'r1', inputsFp: SHA256 }],
        userLayerHash: SHA256,
        repos: [{ repoKey: 'r1', path: '/tmp/r1', baseRef: GIT_SHA }],
      },
    });
    task.append({ kind: 'layer.changed', actor: 'core', data: { userLayerHash: SHA256 } });
    task.append({
      kind: 'action.started',
      actor: 'core',
      data: { actionId: newId(), kind: 'push', target: 'origin/feature', idempotencyHint: GIT_SHA },
    } as never);
    task.close();
    const lines = readJournalLines(dir, taskId).lines;
    const created = lines.find((l) => l.kind === 'task.created')!;
    const data = created.data as typeof CREATED;
    expect(data.profilePins[0]!.inputsFp).toBe(SHA256);
    expect(data.userLayerHash).toBe(SHA256);
    expect(data.repos[0]!.baseRef).toBe(GIT_SHA);
    expect(created.masked).toBeUndefined();
    expect(lines.find((l) => l.kind === 'layer.changed')!.data).toEqual({ userLayerHash: SHA256 });
    const started = lines.find((l) => l.kind === 'action.started')!.data as {
      idempotencyHint: string;
    };
    expect(started.idempotencyHint).toBe(GIT_SHA);
  });

  it('a repo path whose mkdtemp folder has a word with a digit (cc-t3-…) reaches the journal verbatim', async () => {
    // The opaque-key detector took `cc-t3-codex-project-gl9Kjc` for a key: `t3` was not a «word»,
    // so the words-with-tail exemption missed it, and the task lost its repo path on disk.
    const path = 'C:\\Temp\\cc-t3-codex-project-gl9Kjc';
    const { task, dir, taskId } = await openFresh(undefined, deps({ mask: dlpSecretMask }));
    task.append({
      kind: 'task.created',
      actor: 'core',
      data: { ...CREATED, repos: [{ repoKey: 'r1', path, baseRef: GIT_SHA }] },
    });
    task.close();
    const created = readJournalLines(dir, taskId).lines.find((l) => l.kind === 'task.created')!;
    expect((created.data as typeof CREATED).repos[0]!.path).toBe(path);
    expect(created.masked).toBeUndefined();
  });

  it('a copy folder named like a token (<project>-worktrees with a random tail) survives the journal and reads back as the live copy dir', async () => {
    // Live flake 16.11 (18 % of runs): `cc-core-chat-launch-NnJaFr-worktrees` passed for an opaque
    // key, the copy ref was journaled as ••••••, unitCopyOf read the mask back and the push-closure
    // hook ran git in a folder that does not exist. Same for any project named `ACME-CRM-v2-API`.
    const { task, dir, taskId } = await openFresh(undefined, deps({ mask: dlpSecretMask }));
    const copies: [unitId: string, worktree: string, repo: string][] = [
      [
        newId(),
        'C:\\work\\cc-core-chat-launch-NnJaFr-worktrees\\U1-chat',
        'C:\\work\\cc-core-chat-launch-NnJaFr',
      ],
      [newId(), 'C:\\work\\ACME-CRM-v2-API-worktrees\\U2-ui-fix', 'C:\\work\\ACME-CRM-v2-API'],
      [newId(), '/home/dev/PROJ-123-ui-fix-worktrees/U3-a', '/home/dev/PROJ-123-ui-fix'],
      [
        newId(),
        'C:\\Users\\John Smith\\work\\iOS-App-QA-Build-worktrees\\U4-b',
        'C:\\Users\\John Smith\\work\\iOS-App-QA-Build',
      ],
    ];
    for (const [unitId, worktree, repo] of copies)
      task.append({
        kind: 'resource.created',
        actor: 'core',
        unitId,
        data: {
          rid: newId(),
          kind: 'copy',
          owner: 'core',
          release: 'task-end',
          ref: JSON.stringify({ worktree, repo }),
        },
      });
    task.close();
    for (const [unitId, worktree, repo] of copies)
      expect(unitCopyOf(task, unitId)).toMatchObject({ dir: worktree, repo });
    const lines = readJournalLines(dir, taskId).lines.filter((l) => l.kind === 'resource.created');
    expect(lines.map((l) => l.masked)).toEqual([undefined, undefined, undefined, undefined]);
  });

  it('the copy-folder suffix the mask spares is the one the core lays copies under', () => {
    // dlp cannot import the core, so it repeats the suffix; a rename here without dlp would bring
    // the masked copy paths back.
    expect(COPY_DIR_SUFFIX).toBe(WORKTREES_DIR_SUFFIX);
  });

  it('keys in tool inputs stay masked: a secrets file, an API path, a profile segment, a key before the copy suffix', () => {
    // Tool-call input (Bash, Read, fetch) goes through this mask; only a copy folder whose repo
    // name is not a key is spared.
    const opaque = 'Zx9Qw8Er7Ty6Ui5Op4As3Df2';
    for (const text of [
      `cd C:\\work\\${VENDOR_KEY}\\x && curl https://api.example.com/v1/${opaque}/run`,
      `cat /run/secrets/${opaque}`,
      `GET /api/v1/${opaque} 200`,
      JSON.stringify({ path: `C:\\Users\\u\\${opaque}\\x` }),
      `git -C /home/u/${opaque}-worktrees/a status`,
    ]) {
      const masked = dlpSecretMask(text);
      expect(masked.text, text).not.toContain(opaque);
      expect(masked.text, text).not.toContain(VENDOR_KEY);
    }
  });

  it('a plan unit name with a numbered piece and a vendor call id reach the journal verbatim; the agents-history key survives the read back', async () => {
    // Real run be-m-01e (12.11): the split decision journaled `U2-migration-0004-drop-updated-at`
    // as ••••••, and every real `toolu_…` id collapsed into one •••••• — the journaled-call set
    // rebuilt from the journal after a restart never matched a live id again.
    const UNIT = 'U2-migration-0004-drop-updated-at';
    const TOOL_USE = 'toolu_01XFDUDYJgAACzvnptvVoYEL';
    const sessionId = newId();
    const { task, dir, taskId } = await openFresh(undefined, deps({ mask: dlpSecretMask }));
    task.append({
      kind: 'error',
      actor: 'core',
      data: { code: 'split', detail: `input-not-dep: ${UNIT} takes the column def` },
    });
    task.append({
      kind: 'tool.started',
      actor: `session:${sessionId}`,
      sessionId,
      data: { sessionId, toolUseId: TOOL_USE, parentToolUseId: null, tool: 'Agent', target: 'x' },
    } as never);
    task.close();
    const lines = readJournalLines(dir, taskId).lines;
    const error = lines.find((l) => l.kind === 'error')!;
    expect((error.data as { detail: string }).detail).toContain(UNIT);
    expect(error.masked).toBeUndefined();
    const started = lines.find((l) => l.kind === 'tool.started')!;
    expect((started.data as { toolUseId: string }).toolUseId).toBe(TOOL_USE);
    expect(journaledKey(started)).toBe(startedKey(sessionId, TOOL_USE));
  });

  it('B1 a real key is still masked: vendor prefix, and hex under a secret name', async () => {
    const { task, dir, taskId } = await openFresh(undefined, deps({ mask: dlpSecretMask }));
    task.append({
      kind: 'error',
      actor: 'core',
      data: { code: 'leak', detail: `key ${VENDOR_KEY} and GITHUB_TOKEN=${HEX_TOKEN}` },
    });
    task.close();
    const raw = readJournalLines(dir, taskId).lines.find((l) => l.kind === 'error')!;
    const text = JSON.stringify(raw);
    expect(text).not.toContain(VENDOR_KEY);
    expect(text).not.toContain(HEX_TOKEN);
    expect(raw.masked).toBe(2);
  });

  it('W2b a panel endpoint route id (api-key:endpoint:<id> with digits) reaches the journal verbatim; a key under api-key: is still masked', async () => {
    // Настоящий id карточки панели: `ep-<время36>-<хвост>` (EndpointCard.addProfile).
    const ROUTE = 'api-key:endpoint:ep-mh1abc23-x9k2ab';
    const { task, dir, taskId } = await openFresh(undefined, deps({ mask: dlpSecretMask }));
    task.append({
      kind: 'task.created',
      actor: 'core',
      data: {
        ...CREATED,
        allowedRoutes: [
          { adapter: 'claude', route: { kind: 'api-key', id: ROUTE }, modelPattern: '*' },
        ],
      } as never,
    });
    task.append({
      kind: 'error',
      actor: 'core',
      data: { code: 'leak', detail: `api-key: hunter2-pass9 and api-key:endpoint:${VENDOR_KEY}` },
    });
    task.close();
    const lines = readJournalLines(dir, taskId).lines;
    const created = lines.find((l) => l.kind === 'task.created')!;
    expect(
      (created.data as { allowedRoutes: { route: { id: string } }[] }).allowedRoutes[0]!.route.id,
    ).toBe(ROUTE);
    expect(created.masked).toBeUndefined();
    const text = JSON.stringify(lines.find((l) => l.kind === 'error')!);
    expect(text).not.toContain('hunter2-pass9');
    expect(text).not.toContain(VENDOR_KEY);
  });
});
