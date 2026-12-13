import { describe, expect, it } from 'vitest';
import type { PermissionAsk, RawToolCall } from '../../adapters/index.ts';
import { createClaudeAdapter } from '../../adapters/claude/claude.ts';
import { createCodexAdapter } from '../../adapters/codex/codex.ts';
import { createGeminiAdapter } from '../../adapters/gemini/gemini.ts';
import { createGooseAdapter } from '../../adapters/goose/goose.ts';
import { createKimiAdapter } from '../../adapters/kimi/kimi.ts';
import { createOpencodeAdapter } from '../../adapters/opencode/opencode.ts';
import { createQwenAdapter } from '../../adapters/qwen/qwen.ts';
import { currentOs } from '../../platform/os-kind.ts';
import { authorsJournal } from './__fixtures__/authors-journal.ts';
import { createAdapterRegistry } from '../../adapters/index.ts';
import { attributeOutside, authorsOf, isCoreNonWritingTool } from './hand-off-authors.ts';

/**
 * Авторство правок шага передачи по каждому CLI, который может вести делегата (P228, FIX3): вызовы
 * идут через НАСТОЯЩЕЕ сопоставление права переходника и настоящий кран `tool.event`. Курсор, aider и
 * continue — без затвора, делегата не ведут, и в таблице их нет.
 */

const OS = currentOs();
const F = 'src/b.ts';
const G = 'tools/other.ts';

type Map = (raw: RawToolCall) => PermissionAsk;
type Input = (abs: string) => Record<string, unknown>;

interface Row {
  cli: string;
  map: Map;
  edit: [string, Input];
  shell: [string, Record<string, unknown>];
  /** Правка без пути (переходник отдаёт «другое»): цель неизвестна. */
  untargeted: [string, Record<string, unknown>];
  /**
   * Имя вызова инструмента сервера MCP в той форме, в какой его называет ЭТОТ CLI переходнику
   * (`tool.requested.name`, затем `mapPermission`). Источник каждой формы — в `proof` (F-202).
   */
  mcp: (server: string, tool: string) => string;
  proof: string;
}

const rows: Row[] = [
  {
    cli: 'claude',
    mcp: (s, t) => `mcp__${s}__${t}`,
    proof: 'recorded: claude/__fixtures__/basic.jsonl (mcp__<server>__<tool>)',
    map: (r) => createClaudeAdapter().mapPermission(r),
    edit: ['Edit', (p) => ({ file_path: p, old_string: 'a', new_string: 'b' })],
    shell: ['Bash', { command: 'pnpm vitest run' }],
    untargeted: ['Edit', {}],
  },
  {
    cli: 'qwen',
    mcp: (s, t) => `mcp__${s}__${t}`,
    proof: 'recorded: qwen/__fixtures__/basic.jsonl (mcp__step-srv__step_tool)',
    map: (r) => createQwenAdapter().mapPermission(r),
    edit: ['edit', (p) => ({ file_path: p })],
    shell: ['run_shell_command', { command: 'pnpm vitest run' }],
    untargeted: ['edit', {}],
  },
  {
    cli: 'codex',
    mcp: (s, t) => `mcp__${s}__${t}`,
    proof:
      'recorded 12.12.2026: live codex app-server mcpToolCall(server, tool) → tool.requested name mcp__probe-carried__carry_probe',
    map: (r) => createCodexAdapter().mapPermission(r),
    edit: ['apply_patch', (p) => ({ changes: [{ path: p }] })],
    shell: ['exec_command', { command: 'pnpm vitest run' }],
    untargeted: ['apply_patch', { changes: [{ path: 'a.ts' }, { path: 'b.ts' }] }],
  },
  {
    cli: 'gemini',
    mcp: (s, t) => `mcp_${s}_${t}`,
    proof:
      'vendor source: google-gemini/gemini-cli packages/core/src/tools/mcp-tool.ts (MCP_TOOL_PREFIX "mcp_", separator "_": mcp_{server}_{tool}); no recorded gemini MCP call stream here',
    map: (r) => createGeminiAdapter().mapPermission(r),
    edit: ['write_file', (p) => ({ file_path: p, content: 'x' })],
    shell: ['run_shell_command', { command: 'pnpm vitest run' }],
    untargeted: ['replace', {}],
  },
  {
    cli: 'kimi',
    mcp: (s, t) => `mcp__${s}__${t}`,
    proof:
      'NOT proven by a stream: adapters/kimi/kimi.ts kimiToolsNone builds the Kimi 2.4.1 [tools].enabled pattern mcp__<server>__*; no Kimi binary or recorded MCP call here',
    map: (r) => createKimiAdapter().mapPermission(r),
    edit: ['Edit', (p) => ({ path: p })],
    shell: ['Bash', { command: 'pnpm vitest run' }],
    untargeted: ['Edit', { path: '' }],
  },
  {
    cli: 'goose',
    mcp: (s, t) => `${s}__${t}`,
    proof:
      'recorded 12.12.2026: live goose acp 1.54 → tool.requested name probe-carried__carry_probe (<extension>__<tool>)',
    map: (r) => createGooseAdapter().mapPermission(r),
    edit: ['text_editor', (p) => ({ command: 'write', path: p })],
    shell: ['shell', { command: 'pnpm vitest run' }],
    untargeted: ['text_editor', { command: 'write' }],
  },
  {
    cli: 'opencode',
    mcp: (s, t) => `${s}_${t}`,
    proof:
      'recorded 12.12.2026: live opencode → tool.requested name probe-carried_carry_probe (<server>_<tool>)',
    map: (r) => createOpencodeAdapter().mapPermission(r),
    edit: ['edit', (p) => ({ filePath: p })],
    shell: ['bash', { command: 'pnpm vitest run' }],
    untargeted: ['edit', {}],
  },
];

describe('stage 18 FIX3: hand-off write attribution per delegate CLI (P228)', () => {
  it.each(rows)('$cli: the parent edit is kept, the delegate edit counted', async (row) => {
    const j = await authorsJournal(row.map);
    const d = j.startDelegate(row.map);
    j.call(j.parent, row.edit[0], row.edit[1](j.abs(F)));
    j.call(d, row.edit[0], row.edit[1](j.abs(G)));
    const authors = authorsOf(j.lines(), j.window());
    expect(authors.blind).toEqual([]);
    expect(attributeOutside([F, G], j.cwd, authors, OS)).toEqual({
      kept: [F],
      counted: [{ path: G, why: 'delegate' }],
    });
  });

  it.each(rows)(
    '$cli: a delegate shell call or an untargeted edit leaves the parent file unknown',
    async (row) => {
      for (const blinding of [row.shell, row.untargeted]) {
        const j = await authorsJournal(row.map);
        const d = j.startDelegate(row.map);
        j.call(j.parent, row.edit[0], row.edit[1](j.abs(F)));
        j.call(d, blinding[0], blinding[1]);
        const authors = authorsOf(j.lines(), j.window());
        expect(authors.blind).toEqual([blinding[0]]);
        expect(attributeOutside([F], j.cwd, authors, OS).counted).toEqual([
          { path: F, why: 'blind' },
        ]);
      }
    },
  );

  it.each(rows)(
    '$cli: the core check and step_done, in the name form of this CLI, do not blind; a foreign MCP tool does',
    async (row) => {
      const j = await authorsJournal(row.map);
      const d = j.startDelegate(row.map);
      j.call(j.parent, row.edit[0], row.edit[1](j.abs(F)));
      j.call(d, row.mcp('agentdeck', 'check'), { name: 'unit-tests' });
      j.start(d, row.mcp('agentdeck', 'step_done'), {});
      expect(authorsOf(j.lines(), j.window()).blind).toEqual([]);
      const foreign = row.mcp('fs', 'write_file');
      j.call(d, foreign, { path: 'x' });
      expect(authorsOf(j.lines(), j.window()).blind).toEqual([foreign]);
    },
  );
});

describe('stage 18 FIX3: the table follows the registry (F-201) and the core tool name forms (F-202)', () => {
  it('F-218: the rows whose name form is a reading of vendor source or of our own builder, not a recorded stream, are exactly kimi and gemini', () => {
    // Строка без записанного потока сверяет догадку кода с самой собой: такие строки названы здесь,
    // чтобы замена догадки записью была видимой правкой, а неверная форма — известным пределом
    // (слепой отказ закрыт, `foreign` выше: любое чужое имя вызова ослепляет).
    const guessed = rows.filter((r) => !/^recorded/.test(r.proof)).map((r) => r.cli);
    expect(guessed.sort()).toEqual(['gemini', 'kimi']);
  });

  it('every adapter of the registry is a row, except the ones with no permission gate', () => {
    const NO_GATE = ['aider', 'continue', 'cursor'];
    const ids = createAdapterRegistry().ids();
    expect(ids.filter((id) => !rows.some((r) => r.cli === id)).sort()).toEqual(NO_GATE);
  });

  it.each([
    'mcp__agentdeck__check',
    'mcp_agentdeck_check',
    'mcp.agentdeck.check',
    'agentdeck__check',
    'agentdeck.check',
    'agentdeck/check',
    'agentdeck:check',
  ])('the core check is recognised in the form %s; a look-alike server is not', (name) => {
    expect(isCoreNonWritingTool(name)).toBe(true);
    expect(isCoreNonWritingTool(name.replace('agentdeck', 'agentdeck-fs'))).toBe(false);
    expect(isCoreNonWritingTool(name.replace('agentdeck', 'myagentdeck'))).toBe(false);
  });
});
