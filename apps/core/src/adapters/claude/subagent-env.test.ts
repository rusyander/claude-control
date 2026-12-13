import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionLayerCarry } from '../adapter.types.ts';
import { createClaudeAdapter } from './claude.ts';
import { claudeInventory } from './layer-parts.ts';
import { claudeSubagentModelEnv, createRegistryReader } from './subagent-env.ts';

/**
 * Окружение модели подагента сеанса Claude Code (D1) по настоящим файлам во временном доме: что
 * увидит процесс CLI — пин, `env` загруженных источников настроек, `--settings` ядра; и опись,
 * которая отличает `model: inherit` от строки без модели.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const VAR = 'CLAUDE_CODE_SUBAGENT_MODEL';
const FORCE = 'CLAUDE_CODE_SUBAGENT_MODEL_FORCE';

function stand() {
  const root = mkdtempSync(join(tmpdir(), 'agentdeck-subenv-'));
  dirs.push(root);
  const cfg = join(root, 'cfg');
  const cwd = join(root, 'work');
  const put = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  const settings = (path: string, env: Record<string, string>) =>
    put(path, JSON.stringify({ env }));
  return {
    cfg,
    cwd,
    put,
    user: (env: Record<string, string>) => settings(join(cfg, 'settings.json'), env),
    project: (env: Record<string, string>) => settings(join(cwd, '.claude', 'settings.json'), env),
    local: (env: Record<string, string>) =>
      settings(join(cwd, '.claude', 'settings.local.json'), env),
    pin: { CLAUDE_CONFIG_DIR: cfg, HOME: root, USERPROFILE: root } as Record<string, string>,
  };
}

const putJson = (dir: string, name: string, settings: Record<string, unknown>) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), JSON.stringify(settings));
};

describe('claudeSubagentModelEnv', () => {
  it('nothing set → no model, not forced', () => {
    const s = stand();
    expect(claudeSubagentModelEnv(s.pin, s.cwd, true, { ran: 'on' })).toEqual({
      model: null,
      force: false,
      source: `${VAR} unset`,
    });
  });

  it('on: the user settings env reaches the CLI; inherit or empty is no model', () => {
    const s = stand();
    s.user({ [VAR]: 'sonnet' });
    expect(claudeSubagentModelEnv(s.pin, s.cwd, true, { ran: 'on' })).toEqual({
      model: 'sonnet',
      force: false,
      source: `${VAR} from user settings ${join(s.cfg, 'settings.json')}`,
    });
    s.user({ [VAR]: 'inherit' });
    expect(claudeSubagentModelEnv(s.pin, s.cwd, true, { ran: 'on' }).model).toBeNull();
    s.user({ [VAR]: '' });
    expect(claudeSubagentModelEnv(s.pin, s.cwd, true, { ran: 'on' }).model).toBeNull();
  });

  it('settings beat the launch env; local > project > user; the core --settings is above all files in on', () => {
    const s = stand();
    const pin = { ...s.pin, [VAR]: 'haiku' };
    expect(claudeSubagentModelEnv(pin, s.cwd, true, { ran: 'on' })).toMatchObject({
      model: 'haiku',
      source: `${VAR} from launch env`,
    });
    s.user({ [VAR]: 'sonnet' });
    s.project({ [VAR]: 'opus' });
    expect(claudeSubagentModelEnv(pin, s.cwd, true, { ran: 'on' }).model).toBe('opus');
    s.local({ [VAR]: 'qwen3.6:27b-coding' });
    expect(claudeSubagentModelEnv(pin, s.cwd, true, { ran: 'on' }).model).toBe(
      'qwen3.6:27b-coding',
    );
    const carry = { localLayer: { env: { [VAR]: 'haiku' } } } as unknown as SessionLayerCarry;
    expect(claudeSubagentModelEnv(pin, s.cwd, true, { ran: 'on', carry })).toMatchObject({
      model: 'haiku',
      source: `${VAR} from local layer (core --settings)`,
    });
  });

  it('on with narrowed sources: only the loaded files count', () => {
    const s = stand();
    s.user({ [VAR]: 'opus' });
    s.project({ [VAR]: 'haiku' });
    expect(claudeSubagentModelEnv(s.pin, s.cwd, true, { ran: 'on', sources: 'user' }).model).toBe(
      'opus',
    );
    const carry = { settingSources: ['project'] } as unknown as SessionLayerCarry;
    expect(claudeSubagentModelEnv(s.pin, s.cwd, true, { ran: 'on', carry }).model).toBe('haiku');
    const none = { settingSources: [] } as unknown as SessionLayerCarry;
    expect(claudeSubagentModelEnv(s.pin, s.cwd, true, { ran: 'on', carry: none }).model).toBeNull();
  });

  it('observe/off: the core --settings carries the human files (user over the local layer); an untrusted copy only the user file', () => {
    const s = stand();
    s.user({ [VAR]: 'opus' });
    s.project({ [VAR]: 'haiku' });
    const carry = { localLayer: { env: { [VAR]: 'sonnet' } } } as unknown as SessionLayerCarry;
    expect(claudeSubagentModelEnv(s.pin, s.cwd, true, { ran: 'observe', carry })).toEqual({
      model: 'haiku',
      force: false,
      source: `${VAR} from project settings (via core --settings) ${join(s.cwd, '.claude', 'settings.json')}`,
    });
    expect(claudeSubagentModelEnv(s.pin, s.cwd, false, { ran: 'off', carry }).model).toBe('opus');
  });

  it('FORCE is read as the CLI reads a boolean (1/true/yes/on), with its source', () => {
    const s = stand();
    s.user({ [VAR]: 'opus', [FORCE]: 'TRUE ' });
    expect(claudeSubagentModelEnv(s.pin, s.cwd, true, { ran: 'on' })).toEqual({
      model: 'opus',
      force: true,
      source: `${VAR} from user settings ${join(s.cfg, 'settings.json')}`,
      forceSource: `${FORCE} from user settings ${join(s.cfg, 'settings.json')}`,
    });
    for (const off of ['0', 'false', '', 'nope']) {
      s.user({ [VAR]: 'opus', [FORCE]: off });
      expect(claudeSubagentModelEnv(s.pin, s.cwd, true, { ran: 'on' }).force).toBe(false);
    }
  });

  it('a broken settings file is no layer (the CLI would not apply it either)', () => {
    const s = stand();
    s.put(join(s.cfg, 'settings.json'), '{ not json');
    expect(claudeSubagentModelEnv(s.pin, s.cwd, true, { ran: 'on' }).model).toBeNull();
  });

  it('F-06/F-41: a non-string env value is coerced as the CLI coerces it (boolean, number, null)', () => {
    const s = stand();
    const raw = (env: Record<string, unknown>) =>
      s.put(join(s.cfg, 'settings.json'), JSON.stringify({ env }));
    raw({ [VAR]: 'opus', [FORCE]: true });
    expect(claudeSubagentModelEnv(s.pin, s.cwd, true, { ran: 'on' })).toMatchObject({
      model: 'opus',
      force: true,
    });
    raw({ [VAR]: 'opus', [FORCE]: 1 });
    expect(claudeSubagentModelEnv(s.pin, s.cwd, true, { ran: 'on' }).force).toBe(true);
    // `null` CLI делает строкой "null" — она перекрывает пин FORCE=1 и не истинна.
    raw({ [FORCE]: null });
    expect(
      claudeSubagentModelEnv({ ...s.pin, [FORCE]: '1' }, s.cwd, true, { ran: 'on' }).force,
    ).toBe(false);
  });

  it('F-10: a settings file with a UTF-8 BOM is applied, as the CLI applies it', () => {
    const s = stand();
    const file = join(s.cfg, 'settings.json');
    const bom = String.fromCharCode(0xfeff);
    s.put(file, `${bom}${JSON.stringify({ env: { [VAR]: 'opus', [FORCE]: '1' } })}`);
    expect(claudeSubagentModelEnv(s.pin, s.cwd, true, { ran: 'on' })).toMatchObject({
      model: 'opus',
      force: true,
      source: `${VAR} from user settings ${file}`,
    });
  });

  it('F-11: on Windows a lower-case name in the pin or a file still counts; the last of two spellings wins', () => {
    const s = stand();
    const win = { os: 'win32' as const, managedDir: join(s.cfg, 'none'), registry: () => null };
    const pin = { ...s.pin, claude_code_subagent_model: 'haiku' };
    expect(claudeSubagentModelEnv(pin, s.cwd, true, { ran: 'on' }, win).model).toBe('haiku');
    s.put(
      join(s.cfg, 'settings.json'),
      JSON.stringify({
        env: {
          [VAR]: 'sonnet',
          claude_code_subagent_model: 'opus',
          Claude_Code_Subagent_Model_Force: 'on',
        },
      }),
    );
    expect(claudeSubagentModelEnv(s.pin, s.cwd, true, { ran: 'on' }, win)).toMatchObject({
      model: 'opus',
      force: true,
    });
    // На Linux окружение различает регистр: строчное имя — другая переменная.
    expect(
      claudeSubagentModelEnv(s.pin, s.cwd, true, { ran: 'on' }, { ...win, os: 'linux' }).model,
    ).toBe('sonnet');
  });

  it('the global config (.claude.json) env is a layer under the settings files, applied even outside on', () => {
    const s = stand();
    const global = join(s.cfg, '.claude.json');
    s.put(global, JSON.stringify({ env: { [VAR]: 'opus' } }));
    expect(claudeSubagentModelEnv(s.pin, s.cwd, true, { ran: 'off' })).toMatchObject({
      model: 'opus',
      source: `${VAR} from global config ${global}`,
    });
    s.user({ [VAR]: 'haiku' });
    expect(claudeSubagentModelEnv(s.pin, s.cwd, true, { ran: 'on' }).model).toBe('haiku');
  });

  describe('managed settings (F-33/F-34)', () => {
    const managedStand = () => {
      const s = stand();
      const dir = join(s.cfg, 'managed');
      const reg: Record<string, string | null> = { HKLM: null, HKCU: null };
      const src = {
        os: 'win32' as const,
        managedDir: dir,
        registry: (h: 'HKLM' | 'HKCU') => reg[h]!,
      };
      const run = () => claudeSubagentModelEnv(s.pin, s.cwd, true, { ran: 'on' }, src);
      return { s, dir, reg, run };
    };

    it('one managed file is above every other layer, the core --settings included', () => {
      const { s, dir, run } = managedStand();
      s.local({ [VAR]: 'haiku' });
      s.put(join(dir, 'managed-settings.json'), JSON.stringify({ env: { [VAR]: 'opus' } }));
      expect(run()).toMatchObject({
        model: 'opus',
        source: `${VAR} from managed settings ${join(dir, 'managed-settings.json')}`,
      });
    });

    it('drop-ins merge over the base file by name, the later one wins', () => {
      const { dir, run } = managedStand();
      putJson(dir, 'managed-settings.json', { env: { [VAR]: 'haiku' } });
      putJson(join(dir, 'managed-settings.d'), '10-a.json', { env: { [VAR]: 'sonnet' } });
      putJson(join(dir, 'managed-settings.d'), '20-b.json', { env: { [FORCE]: '1' } });
      expect(run()).toMatchObject({ model: 'sonnet', force: true });
    });

    it('the HKLM policy key alone applies; HKCU is ignored while an admin source exists', () => {
      const { dir, reg, run } = managedStand();
      reg.HKLM = JSON.stringify({ env: { [VAR]: 'opus' } });
      expect(run()).toMatchObject({
        model: 'opus',
        source: `${VAR} from managed settings HKLM policy key`,
      });
      reg.HKLM = null;
      reg.HKCU = JSON.stringify({ env: { [VAR]: 'haiku' } });
      expect(run().model).toBe('haiku');
      putJson(dir, 'managed-settings.json', { permissions: { deny: [] } });
      expect(run().model).toBeNull();
    });

    it('several present sources, one naming the variable → unknown (throws, the judge refuses)', () => {
      const { dir, reg, run } = managedStand();
      reg.HKLM = JSON.stringify({ permissions: { deny: [] } });
      putJson(dir, 'managed-settings.json', { env: { [VAR]: 'opus' } });
      expect(run).toThrow(/2 managed sources/);
    });

    it('drop-ins the CLI skips are skipped: a dot-file is no drop-in (`ehe`: .json, no leading dot)', () => {
      const { dir, run } = managedStand();
      putJson(join(dir, 'managed-settings.d'), '.hidden.json', { env: { [VAR]: 'opus' } });
      expect(run().model).toBeNull();
    });

    it('macOS: a managed plist the core cannot read → unknown (throws), none → no managed layer', () => {
      const { s, dir } = managedStand();
      const plist = join(s.cfg, 'com.anthropic.claudecode.plist');
      const mac = { os: 'darwin' as const, managedDir: dir, macPlists: [plist] };
      const run = () => claudeSubagentModelEnv(s.pin, s.cwd, true, { ran: 'on' }, mac);
      expect(run().model).toBeNull();
      s.put(plist, '<plist/>');
      expect(run).toThrow(/plist/);
    });

    it('server-managed naming the variable → unknown; a policy helper → unknown', () => {
      const { s, dir, run } = managedStand();
      s.put(join(s.cfg, 'remote-settings.json'), JSON.stringify({ env: { [VAR]: 'opus' } }));
      expect(run).toThrow(/server-managed/);
      s.put(join(s.cfg, 'remote-settings.json'), '{}');
      expect(run().model).toBeNull();
      putJson(dir, 'managed-settings.json', { policyHelper: { path: 'x' } });
      expect(run).toThrow(/policy helper/);
    });
  });

  it('the registry reader keeps a failure for its memo window too: a hung reg.exe is not re-run on every judgement', () => {
    let calls = 0;
    let clock = 0;
    const read = createRegistryReader(
      () => {
        calls += 1;
        throw Object.assign(new Error('spawnSync reg ETIMEDOUT'), { status: null });
      },
      () => clock,
    );
    expect(() => read('HKLM')).toThrow(/ETIMEDOUT/);
    expect(() => read('HKLM')).toThrow(/ETIMEDOUT/);
    expect(calls).toBe(1);
    clock = 60_001;
    expect(() => read('HKLM')).toThrow(/ETIMEDOUT/);
    expect(calls).toBe(2);
  });

  it('the registry reader: no key (exit 1) is null; a value is parsed out of the reg output', () => {
    const missing = createRegistryReader(() => {
      throw Object.assign(new Error('not found'), { status: 1 });
    });
    expect(missing('HKCU')).toBeNull();
    const found = createRegistryReader(
      () =>
        '\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\ClaudeCode\r\n    Settings    REG_SZ    {"env":{}}\r\n',
    );
    expect(found('HKLM')).toBe('{"env":{}}');
  });

  it('the Claude adapter exposes it to the session road', () => {
    expect(createClaudeAdapter().subagentModelEnv).toBe(claudeSubagentModelEnv);
  });
});

describe('claudeInventory: agent model keeps inherit apart from no model line (D1)', () => {
  it('model: inherit → "inherit", no line → null, named → the name', () => {
    const s = stand();
    s.put(join(s.cfg, 'agents', 'heir.md'), '---\nname: heir\nmodel: inherit\n---\nx');
    s.put(join(s.cfg, 'agents', 'plain.md'), '---\nname: plain\n---\nx');
    s.put(join(s.cfg, 'agents', 'cheap.md'), '---\nname: cheap\nmodel: haiku\n---\nx');
    const models = Object.fromEntries(
      claudeInventory(s.pin, s.cwd, true).agents.map((a) => [a.name, a.model]),
    );
    expect(models).toEqual({ heir: 'inherit', plain: null, cheap: 'haiku' });
  });
});
