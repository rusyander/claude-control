// Kit hints name the skill the run actually loads. In «both sets» a kit skill whose same-name twin
// lives in the user's ~/.claude yields by default and leaves the composed kit, so a hint naming
// `agentdeck-kit:<name>` would send the model to a skill the session does not have. Driven through the
// real KitService.composed('hybrid') and the hook modules of the composed copy.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KitService } from './service.ts';

type Hint = (input: unknown, prompt: string) => string | null;
type Verdict = { decision: string; reason: string } | null;

const base = mkdtempSync(join(tmpdir(), 'kit-hint-names-'));
const claudeDir = join(base, 'claude');
const project = join(base, 'project');
const USER_TWINS = [
  'docs-triage',
  'figma-parity',
  'project-onboard',
  'deep-review',
  'stand-doctor',
];
const ENV = [
  'CLAUDE_CONFIG_DIR',
  'AGENTDECK_KIT_STATE',
  'AGENTDECK_STEP_KIND',
  'AGENTDECK_KIT_SKILL_HINT',
  'CLAUDE_SKILL_HINT',
  'AGENTDECK_KIT_DOC_TRIAGE_HINT',
  'CLAUDE_DOC_TRIAGE_HINT',
] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));

const kit = new KitService({
  appDataDir: join(base, 'app'),
  claudeDir: () => claudeDir,
  providers: () => [{ id: 'claude', name: 'Claude Code' }],
});
const hybrid = () => kit.composed('hybrid');
const load = async <T>(dir: string, ...rel: string[]): Promise<T> =>
  (await import(pathToFileURL(join(dir, 'hooks', 'lib', ...rel)).href)) as T;
const hint = async (rel: string[], prompt: string, input: unknown = {}) =>
  (await load<{ default: Hint }>(hybrid(), ...rel)).default(input, prompt) ?? '';

beforeAll(() => {
  for (const name of USER_TWINS) {
    mkdirSync(join(claudeDir, 'skills', name), { recursive: true });
    writeFileSync(
      join(claudeDir, 'skills', name, 'SKILL.md'),
      `---\nname: ${name}\ndescription: user copy\n---\n`,
    );
  }
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, 'package.json'), '{}');
  for (const k of ENV) delete process.env[k];
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  process.env.AGENTDECK_KIT_STATE = join(base, 'state');
});

afterAll(() => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(base, { recursive: true, force: true });
});

describe('подсказки набора называют навык, который сеанс загрузил («оба набора»)', () => {
  it('без выбора побеждает навык человека: подсказки зовут его голым именем', async () => {
    const docs = await hint(['prompt', 'docs-order-hint.mjs'], 'Приведи документацию в порядок');
    expect(docs).toContain('`docs-triage`');
    expect(docs).not.toContain('agentdeck-kit:docs-triage');

    const figma = await hint(
      ['prompt', 'figma-hint.mjs'],
      'вот макет https://www.figma.com/design/x',
    );
    expect(figma).toContain('skill figma-parity');
    expect(figma).not.toContain('agentdeck-kit:figma-parity');

    const review = await hint(['prompt', 'skill-hint.mjs'], 'сделай ревью моей ветки');
    expect(review).toContain('`deep-review`');
    expect(review).not.toContain('agentdeck-kit:deep-review');

    const onboard = (
      await load<{ default: (input: unknown) => string | null }>(
        hybrid(),
        'project-onboard-check.mjs',
      )
    ).default({ cwd: project });
    expect(onboard).toContain('run the project-onboard skill');
    expect(onboard).not.toContain('agentdeck-kit:project-onboard');
  });

  it('страж публикации ревью называет навык человека, когда отказывает', async () => {
    const dir = hybrid();
    const mod = await load<{
      default: (input: Record<string, unknown>) => Verdict;
      recordReviewRead: (input: Record<string, unknown>) => null;
    }>(dir, 'review-publish-guard.mjs');
    const mr = { project_id: 'team/app', merge_request_iid: '42' };
    const id = `names${Date.now()}`;
    mod.recordReviewRead({
      tool_name: 'mcp__gitlab__mr_discussions',
      session_id: id,
      tool_input: mr,
    });
    mod.recordReviewRead({
      tool_name: 'mcp__gitlab__list_merge_request_versions',
      session_id: id,
      tool_input: mr,
    });
    const verdict = mod.default({
      tool_name: 'mcp__gitlab__create_merge_request_thread',
      session_id: id,
      tool_input: {
        ...mr,
        body: '🟡 F-01 **Ключ кэша не учитывает арендатора.**\n\n**Где:** `src/cache.ts:10-14`\n\nПричина.',
      },
    });
    expect(verdict?.decision).toBe('deny');
    expect(verdict?.reason).toContain('skill `deep-review` was not loaded');
    expect(verdict?.reason).not.toContain('agentdeck-kit:deep-review');
  });

  it('навык без двойника у человека по-прежнему зовётся из набора', async () => {
    const map = await hint(['prompt', 'skill-hint.mjs'], 'какой скилл тут применить?');
    expect(map).toContain('`agentdeck-kit:skill-map`');
    const check = await hint(['prompt', 'verify-hard-hint.mjs'], 'проверь, что всё работает');
    expect(check).toContain('skill agentdeck-kit:situational-rules → verification-depth');
  });

  it('выбор «набор» возвращает имя набора', async () => {
    kit.setWinner('skills/docs-triage/SKILL.md', 'kit');
    const docs = await hint(['prompt', 'docs-order-hint.mjs'], 'Приведи документацию в порядок');
    expect(docs).toContain('`agentdeck-kit:docs-triage`');
    kit.setWinner('skills/docs-triage/SKILL.md', 'user');
  });

  it('навыка нет ни в наборе, ни у человека — подсказка его не называет', async () => {
    kit.setEnabled('skills/skill-map/SKILL.md', false);
    // «скилл» also routes to skill-authoring, which stays; only the missing router must go.
    const map = await hint(['prompt', 'skill-hint.mjs'], 'какой скилл тут применить?');
    expect(map).toContain('agentdeck-kit:skill-authoring');
    expect(map).not.toContain('skill-map');
    kit.setEnabled('skills/skill-map/SKILL.md', true);
  });
});
