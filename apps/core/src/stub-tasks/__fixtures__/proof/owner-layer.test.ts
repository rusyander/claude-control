import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ownerPathRewriter, plantOwnerLayer } from './owner-layer.ts';
import type { OwnerLayerTarget } from './owner-layer.types.ts';
import { diffDirs, snapshotDirs } from './real-dirs.ts';

/**
 * Посадка настоящего набора человека (P5) на поддельном «настоящем» доме во временной папке:
 * копируется ровно названное, секреты и уборщик не едут, пути переносятся за один проход.
 */

const dirs: string[] = [];
const temp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'owner-layer-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const put = (file: string, text: string): void => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};

const target = (root: string): OwnerLayerTarget => ({
  realHome: 'C:\\Users\\owner',
  realConfig: 'C:\\Users\\owner\\.claude',
  // Одноразовый дом лежит ПОД настоящим, как `%TEMP%` в профиле Windows.
  cliHome: `${root}\\cli-home`,
  copyConfig: `${root}\\cli-home\\.claude`,
  deadUrl: 'http://127.0.0.1:9',
});

describe('ownerPathRewriter', () => {
  const t = target('C:\\Users\\owner\\AppData\\Local\\Temp\\p5');
  const rewrite = ownerPathRewriter(t);

  it('the config dir goes to the copy in any slash form and case; the rest of the home to the cli home', () => {
    expect(rewrite('node "C:/Users/owner/.claude/hooks/stop.mjs"')).toBe(
      'node "C:/Users/owner/AppData/Local/Temp/p5/cli-home/.claude/hooks/stop.mjs"',
    );
    expect(rewrite('node "c:\\users\\OWNER\\.claude\\hooks\\a.mjs"')).toBe(
      'node "C:/Users/owner/AppData/Local/Temp/p5/cli-home/.claude\\hooks\\a.mjs"',
    );
    expect(rewrite('--token-file "C:\\Users\\owner\\.agentdeck\\api-token"')).toBe(
      '--token-file "C:/Users/owner/AppData/Local/Temp/p5/cli-home\\.agentdeck\\api-token"',
    );
  });

  it('one pass: the cli home under the real home is not rewritten again; a longer name is not the home', () => {
    const once = rewrite('C:/Users/owner/.claude');
    expect(once).toBe('C:/Users/owner/AppData/Local/Temp/p5/cli-home/.claude');
    expect(rewrite('C:/Users/owner2/x')).toBe('C:/Users/owner2/x');
    expect(rewrite('C:/Users/owner/.claude-extra/x')).toBe(
      'C:/Users/owner/AppData/Local/Temp/p5/cli-home/.claude-extra/x',
    );
  });

  it('the human’s working panel address becomes the dead one', () => {
    expect(rewrite('relay.mjs --url http://127.0.0.1:5178 --x')).toBe(
      'relay.mjs --url http://127.0.0.1:9 --x',
    );
    expect(rewrite('--url http://localhost:5178/api')).toBe('--url http://127.0.0.1:9/api');
    expect(rewrite('--url http://127.0.0.1:51780')).toBe('--url http://127.0.0.1:51780');
  });
});

describe('plantOwnerLayer', () => {
  it('copies exactly the named entries; no credentials, transcripts, tools or node_modules', () => {
    const root = temp();
    const real = join(root, 'real');
    const t = { ...target(root), realHome: root, realConfig: real };
    put(join(real, 'CLAUDE.md'), '# rules');
    put(join(real, 'rules', 'a.md'), 'a');
    put(join(real, 'skills', 's', 'SKILL.md'), 's');
    put(join(real, 'agents', 'lane.md'), 'l');
    put(join(real, 'hooks', 'stop.mjs'), 'x');
    put(join(real, 'hooks', 'node_modules', 'dep', 'i.js'), 'x');
    put(join(real, '.credentials.json'), '{"token":"t"}');
    put(join(real, '.claude.json'), '{}');
    put(join(real, 'projects', 'p', 's.jsonl'), '{}');
    put(join(real, 'tools', 'proc-reaper', 'reap.ps1'), 'kill');
    put(join(real, 'settings.local.json'), '{}');
    put(
      join(real, 'settings.json'),
      JSON.stringify({
        env: { SECRET_TOKEN: 'v-secret', NODE_OPTIONS: '--max-old-space-size=1' },
        enabledPlugins: { 'p@m': true },
        extraKnownMarketplaces: { m: { source: { repo: 'o/r' } } },
        model: 'opus',
        hooks: {
          Stop: [{ hooks: [{ type: 'command', command: `node "${real}/hooks/stop.mjs"` }] }],
        },
      }),
    );
    const manifest = plantOwnerLayer(t);
    expect(manifest.files).toEqual([
      'CLAUDE.md',
      'agents/lane.md',
      'hooks/stop.mjs',
      'rules/a.md',
      'settings.json',
      'skills/s/SKILL.md',
    ]);
    expect(manifest.droppedEnv).toEqual(['NODE_OPTIONS', 'SECRET_TOKEN']);
    expect(Object.keys(manifest.droppedKeys).sort()).toEqual([
      'enabledPlugins',
      'extraKnownMarketplaces',
    ]);
    const text = readFileSync(join(t.copyConfig, 'settings.json'), 'utf8');
    expect(text).not.toContain('v-secret');
    expect(JSON.stringify(manifest)).not.toContain('v-secret');
    const planted = JSON.parse(text) as {
      model: string;
      hooks: { Stop: { hooks: { command: string }[] }[] };
    };
    expect(Object.keys(planted).sort()).toEqual(['hooks', 'model']);
    expect(planted.hooks.Stop[0]!.hooks[0]!.command).toBe(
      `node "${t.copyConfig.replace(/\\/g, '/')}/hooks/stop.mjs"`,
    );
    expect(manifest.rewritten).toHaveLength(1);
  });
});

describe('real dirs snapshot', () => {
  it('a new file beside the live-session churn is reported; the churn itself is not; nothing is written', () => {
    const home = temp();
    put(join(home, '.claude', 'state', 'a.json'), '1');
    put(join(home, '.claude', 'projects', 'p.jsonl'), '1');
    const dirsOf = [join(home, '.claude')];
    const before = snapshotDirs(dirsOf);
    expect(snapshotDirs(dirsOf)).toEqual(before);
    put(join(home, '.claude', 'projects', 'q.jsonl'), '2');
    put(join(home, '.claude', 'state', 'b.json'), '2');
    const diff = diffDirs(before, snapshotDirs(dirsOf));
    expect(diff.map((d) => d.path.replace(home, '~').replace(/\\/g, '/'))).toEqual([
      '~/.claude/state',
      '~/.claude/state/b.json',
    ]);
    expect(diff[1]!.before).toBe('absent');
  });
});
