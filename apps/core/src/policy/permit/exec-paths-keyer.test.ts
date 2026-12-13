import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { PermissionAsk } from '../../adapters/adapter.types.ts';
import { mapClaudePermission } from '../../adapters/claude/permission.ts';
import { decidePermit } from './permit.ts';
import type { PermitContext } from './permit.types.ts';

/**
 * Ключи путей слов команды читаются с диска раз на путь за ОДНО решение (ts-s-01f) — и только
 * за одно: ссылка в копии на дом ядра, сделанная между двумя командами, видна второй команде.
 */

const root = mkdtempSync(join(tmpdir(), 'exec-keyer-'));
const copy = join(root, 'copy');
const coreHome = join(root, 'core-home');
mkdirSync(copy, { recursive: true });
mkdirSync(coreHome, { recursive: true });
writeFileSync(join(coreHome, 'token'), 'x');
afterAll(() => rmSync(root, { recursive: true, force: true }));

const ctx: PermitContext = {
  copyRoot: copy,
  ownedPaths: [],
  deny: { paths: [], commands: [['git', 'push']], mcpTools: [], tools: [] },
  platformPaths: [coreHome],
  endpointSources: [],
  grantRequired: [],
  grants: [],
};

const shell = (command: string): PermissionAsk =>
  mapClaudePermission({ tool: 'Bash', input: { command } });

describe('exec words — path keys read per decision, never carried to the next one', () => {
  it('a junction to the core home made after a command is judged through by the next command', () => {
    const command = shell('cat docs/word1 docs/word2 docs/token docs/word3');
    expect(decidePermit(command, ctx, 'work')).toMatchObject({ allow: true });
    symlinkSync(coreHome, join(copy, 'docs'), 'junction');
    expect(decidePermit(command, ctx, 'work')).toMatchObject({
      allow: false,
      code: 'platform-path',
    });
  });

  it('many words under one ancestor are each judged: the one naming the core home is the one refused', () => {
    const words = Array.from({ length: 40 }, (_, i) => `src/w${i}.ts`);
    const command = shell(`cat ${words.join(' ')} ${join(coreHome, 'token')} README.md`);
    const verdict = decidePermit(command, ctx, 'work');
    expect(verdict).toMatchObject({ allow: false, code: 'platform-path' });
    expect(JSON.stringify(verdict)).toContain('token');
  });
});
