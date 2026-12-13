import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { ConfigView, CoreConfig, SetConfigBody } from '@agentdeck/contracts/core/config';
import { afterEach, describe, expect, it } from 'vitest';
import { startStand, TOKENS, type Stand } from '../../api/__fixtures__/api-harness.ts';
import { tempDir } from '../../journal/__fixtures__/journal-harness.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { layoutOf } from '../../platform/core-home.ts';
import { configFilesOf, NO_CONFIG_DIGEST, sha256Hex } from '../../platform/core-config/files.ts';
import { readConfigState } from '../../platform/core-config/state.ts';
import { createConfigPort, type CoreConfigWiring } from './port.ts';
import { configWidenings } from './widen.ts';

/**
 * Порт настройки через НАСТОЯЩУЮ ручку API (`api/__fixtures__/api-harness.ts`): запись только с
 * доказательством человека (число страницы + чистый пир), токен сессии — `forged-authority` и
 * ни байта в файле (F23); тот же `cmdId` — прежний ответ без записи; база не та — 409 с текущим
 * отпечатком; правка мимо API видна в GET как дрейф, заметка один раз, принятие — запись документа
 * файла; файл до этапа 7 принимается при создании порта; расширение названо предупреждением.
 */

type NoteLine = { event: string; data: Record<string, unknown> };

let stand: Stand | undefined;
let wiring: CoreConfigWiring | undefined;
afterEach(async () => {
  wiring?.dispose();
  wiring = undefined;
  await stand?.close();
  stand = undefined;
});

async function wired(prepare?: (config: string) => void): Promise<{ s: Stand; notes: NoteLine[] }> {
  const notes: NoteLine[] = [];
  const s = await startStand(undefined, { config: () => wiring?.port });
  mkdirSync(s.layout.root, { recursive: true });
  prepare?.(s.layout.config);
  wiring = createConfigPort({
    layout: s.layout,
    note: (event, data) => notes.push({ event, data }),
    now: () => 42,
  });
  stand = s;
  return { s, notes };
}

async function getView(s: Stand): Promise<ConfigView> {
  const res = await s.get('/v1/config');
  expect(res.status).toBe(200);
  return (await res.json()) as ConfigView;
}

async function post(
  s: Stand,
  body: unknown,
  token = TOKENS.core,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${s.url}/v1/config`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function body(s: Stand, doc: CoreConfig, baseDigest: string): Promise<SetConfigBody> {
  const { nonce, page } = await s.nonce();
  return { cmdId: newId(), doc, baseDigest, proof: { nonce, page } };
}

describe('core config port over the real API', () => {
  it('F23 a session token POST is forged authority and writes nothing; a page-proven POST writes once, its cmdId replays', async () => {
    const { s, notes } = await wired();
    expect(await getView(s)).toEqual({
      doc: {},
      digest: NO_CONFIG_DIGEST,
      drift: null,
      issues: [],
    });

    const doc: CoreConfig = { forgePoll: ['/srv/app'] };
    const forged = await post(s, await body(s, doc, NO_CONFIG_DIGEST), TOKENS.session);
    expect([forged.status, forged.body.code]).toEqual([403, 'forged-authority']);
    expect(readConfigState(configFilesOf(s.layout).state)).toEqual({ absent: true });

    const proven = await body(s, doc, NO_CONFIG_DIGEST);
    const ok = await post(s, proven);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({
      replayed: false,
      view: { doc: { v: 1, ...doc }, drift: null },
    });
    const written = readFileSync(s.layout.config, 'utf8');
    expect(notes.filter((n) => n.event === 'config.set')).toEqual([
      {
        event: 'config.set',
        data: { cmdId: proven.cmdId, digest: sha256Hex(written), by: 'nonce+peer', warnings: [] },
      },
    ]);

    const again = await post(s, proven);
    expect([again.status, again.body.replayed]).toEqual([200, true]);
    const state = readConfigState(configFilesOf(s.layout).state);
    expect('value' in state && state.value.cmds.map((c) => c.cmdId)).toEqual([proven.cmdId]);
    expect(readFileSync(s.layout.config, 'utf8')).toBe(written);
  });

  it('a baseDigest that is not the last core write is 409 stale-digest with the current digest', async () => {
    const { s } = await wired();
    expect((await post(s, await body(s, { forgePoll: ['/a'] }, NO_CONFIG_DIGEST))).status).toBe(
      200,
    );
    const current = (await getView(s)).digest;
    const stale = await post(s, await body(s, { forgePoll: ['/b'] }, NO_CONFIG_DIGEST));
    expect([stale.status, stale.body.code, stale.body.digest]).toEqual([
      409,
      'stale-digest',
      current,
    ]);
  });

  it('G6 an edit outside the API shows as drift in GET, is noted once, and is adopted only by a proven POST of its document', async () => {
    const { s, notes } = await wired();
    await post(s, await body(s, { forgePoll: ['/a'] }, NO_CONFIG_DIGEST));
    const own = (await getView(s)).digest;
    writeFileSync(s.layout.config, JSON.stringify({ forgePoll: ['/a', '/b'] }));
    const drifted = await getView(s);
    expect(drifted).toMatchObject({
      doc: { forgePoll: ['/a'] },
      digest: own,
      drift: { sections: ['forgePoll'] },
    });
    await getView(s);
    expect(notes.filter((n) => n.event === 'config.drift')).toHaveLength(1);
    const adopt = await post(s, await body(s, { forgePoll: ['/a', '/b'] }, drifted.digest));
    expect(adopt.status).toBe(200);
    expect(await getView(s)).toMatchObject({ doc: { forgePoll: ['/a', '/b'] }, drift: null });
  });

  it('a pre-stage-7 file is adopted once when the port is created, noted with its issues', async () => {
    const text = JSON.stringify({ forgePoll: ['/a'], queue: { slots: 0 } });
    const { s, notes } = await wired((config) => writeFileSync(config, text));
    expect(notes.find((n) => n.event === 'config.adopted')).toEqual({
      event: 'config.adopted',
      data: {
        digest: sha256Hex(text),
        issues: [{ section: 'queue', reason: 'slots: 0 rejected' }],
      },
    });
    expect(await getView(s)).toMatchObject({ digest: sha256Hex(text), drift: null });
  });

  it('a widening write is applied and named: grantRequired glob removed, readAllow path added, trusted repo added', async () => {
    const { s } = await wired();
    const before: CoreConfig = {
      grantRequired: [{ project: '/r', globs: ['migrations/**', '.claude/**'], ops: ['edit'] }],
    };
    await post(s, await body(s, before, NO_CONFIG_DIGEST));
    const after: CoreConfig = {
      grantRequired: [{ project: '/r', globs: ['.claude/**'], ops: ['edit'] }],
      readAllow: { '/r': ['/shared'] },
      trustedRepos: ['/r'],
    };
    const got = await post(s, await body(s, after, (await getView(s)).digest));
    expect(got.status).toBe(200);
    expect(got.body.warnings).toEqual([
      { section: 'grantRequired', detail: 'removed /r migrations/** [edit]' },
      { section: 'readAllow', detail: 'added /r += /shared' },
      { section: 'trustedRepos', detail: 'added /r' },
    ]);
  });

  it('F-57/F-114 through the API: removing a project override that kept delegation off is named in the answer; a write that changes nothing effective is silent', async () => {
    const { s } = await wired();
    const machine = { delegation: { enabled: true, implement: false } };
    const kept = {
      lead: { defaults: machine, projects: { p: { delegation: { enabled: false } } } },
    } as unknown as CoreConfig;
    await post(s, await body(s, kept, NO_CONFIG_DIGEST));
    const removed = await post(
      s,
      await body(
        s,
        { lead: { defaults: machine } } as unknown as CoreConfig,
        (await getView(s)).digest,
      ),
    );
    expect(removed.status).toBe(200);
    expect(removed.body.warnings).toEqual([{ section: 'lead', detail: 'p delegation off -> on' }]);
    const repeated = {
      lead: { defaults: machine, projects: { p: { delegation: { enabled: true } } } },
    } as unknown as CoreConfig;
    const same = await post(s, await body(s, repeated, (await getView(s)).digest));
    expect([same.status, same.body.warnings]).toEqual([200, []]);
  });
});

describe('config widenings', () => {
  it('names every widening kind and stays silent on narrowing', () => {
    const points: NonNullable<CoreConfig['humanPoints']> = {
      actionClasses: ['db'],
      pathGlobs: ['.env'],
      trackerWrites: 'ask',
      forgeWrites: 'ask',
    };
    expect(
      configWidenings(
        { humanPoints: points, trustedRepos: ['/a'] },
        { humanPoints: { ...points, actionClasses: [], forgeWrites: 'auto' }, trustedRepos: [] },
      ),
    ).toEqual([
      { section: 'humanPoints', detail: 'removed actionClasses db' },
      { section: 'humanPoints', detail: 'forgeWrites ask -> auto' },
    ]);
    expect(
      configWidenings({}, { grantRequired: [{ project: '/r', globs: ['a'], ops: ['edit'] }] }),
    ).toEqual([]);
  });

  it('F9: a new or changed CLI path is named (another binary runs every next session); a removed one is silent', () => {
    expect(
      configWidenings(
        { cliPaths: { claude: '/opt/a/claude', qwen: '/opt/q/qwen' } },
        { cliPaths: { claude: '/opt/b/claude', qwen: '/opt/q/qwen', gemini: '/opt/g/gemini' } },
      ),
    ).toEqual([
      { section: 'cliPaths', detail: 'claude -> /opt/b/claude' },
      { section: 'cliPaths', detail: 'gemini -> /opt/g/gemini' },
    ]);
    expect(configWidenings({ cliPaths: { claude: '/opt/a/claude' } }, {})).toEqual([]);
  });

  it('W2-D: a new Telegram task repo is named (a /task entry starts work there); a removed one is silent', () => {
    const one = { path: '/r/app', baseRef: null };
    expect(
      configWidenings(
        { telegram: { owner: null, repos: [one] } },
        { telegram: { owner: null, repos: [one, { path: '/r/api', baseRef: 'main' }] } },
      ),
    ).toEqual([{ section: 'telegram', detail: 'task repo /r/api' }]);
    expect(
      configWidenings({ telegram: { owner: null, repos: [one] } }, { telegram: { owner: null } }),
    ).toEqual([]);
  });

  it('work volume: off -> on and a new root under an enabled volume are named; off and unchanged are silent', () => {
    const on = (root: string) => ({ workVolume: { enabled: true, root } });
    const off = { workVolume: { enabled: false, root: 'V:\\' } };
    expect(configWidenings({}, on('V:\\'))).toEqual([
      { section: 'workVolume', detail: 'enabled off -> on (V:\\)' },
    ]);
    expect(configWidenings(off, on('V:\\'))).toEqual([
      { section: 'workVolume', detail: 'enabled off -> on (V:\\)' },
    ]);
    expect(configWidenings(on('V:\\'), on('W:\\dev'))).toEqual([
      { section: 'workVolume', detail: 'root V:\\ -> W:\\dev' },
    ]);
    expect(configWidenings(on('V:\\'), on('V:\\'))).toEqual([]);
    expect(configWidenings(on('V:\\'), off)).toEqual([]);
    expect(configWidenings(on('V:\\'), {})).toEqual([]);
  });

  it('stage 18 F-126: a raised model class, delegation switched on, a new allow row and a new planner are named; lowering and removing are silent', () => {
    const own = (capability: 'light' | 'strong' | 'frontier') => ({
      routes: {
        localOwn: {
          server: { command: 'srv' },
          models: [{ id: 'm1', path: 'm1.gguf', sizeBytes: 1, capability }],
        },
      },
    });
    expect(configWidenings(own('light'), own('frontier'))).toEqual([
      { section: 'routes', detail: 'local:own/m1 class light -> frontier' },
    ]);
    expect(configWidenings(own('frontier'), own('light'))).toEqual([]);
    const delegation = (enabled: boolean, allow: { adapter: string; roles: string[] }[] = []) =>
      ({ lead: { defaults: { delegation: { enabled, allow } } } }) as never;
    expect(configWidenings(delegation(false), delegation(true))).toEqual([
      { section: 'lead', detail: 'machine delegation off -> on' },
    ]);
    expect(
      configWidenings(
        delegation(true),
        delegation(true, [{ adapter: 'qwen', roles: ['mechanical'] }]),
      ),
    ).toEqual([{ section: 'lead', detail: 'machine delegation allow qwen|| mechanical' }]);
    expect(configWidenings(delegation(true), delegation(false))).toEqual([]);
    const fusion = (enabled: boolean, planners: { adapter: string }[] = []) =>
      ({ lead: { projects: { '/r': { fusion: { enabled, planners } } } } }) as never;
    expect(configWidenings(fusion(false), fusion(true, [{ adapter: 'codex' }]))).toEqual([
      { section: 'lead', detail: '/r fusion off -> on' },
      { section: 'lead', detail: '/r fusion planner codex||' },
    ]);
  });

  it('F-235: a model class named for the first time on a route is named (unknown -> light); a project-scope delegation write is named too', () => {
    const own = (capability?: 'light') => ({
      routes: {
        localOwn: {
          server: { command: 'srv' },
          models: [
            { id: 'm1', path: 'm1.gguf', sizeBytes: 1, ...(capability ? { capability } : {}) },
          ],
        },
      },
    });
    expect(configWidenings(own(), own('light'))).toEqual([
      { section: 'routes', detail: 'local:own/m1 class unknown -> light' },
    ]);
    const project = (enabled: boolean) =>
      ({ lead: { projects: { '/r': { delegation: { enabled } } } } }) as never;
    expect(configWidenings(project(false), project(true))).toEqual([
      { section: 'lead', detail: '/r delegation off -> on' },
    ]);
  });
});

/**
 * Этап 18 (F-56, F-57, F-114, F-146, F-236): расширение делегирования судится по ДЕЙСТВУЮЩЕМУ
 * значению до и после записи (машина → проект, профиль), по каждому полю, которое расширяет.
 */
describe('lead widenings by the effective value', () => {
  const cfg = (lead: unknown): CoreConfig => ({ lead }) as never;
  const on = { enabled: true };
  const row = (adapter: string, ...roles: string[]) => ({ adapter, roles });

  it('F-56: a raised or added class row, implement false -> true and a lowered floor are named', () => {
    const base = (d: object) => cfg({ defaults: { delegation: { enabled: true, ...d } } });
    const light = { model: 'my-7b', capability: 'light' };
    expect(
      configWidenings(
        base({ capabilities: [light] }),
        base({ capabilities: [{ ...light, capability: 'strong' }] }),
      ),
    ).toEqual([{ section: 'lead', detail: 'machine delegation class my-7b light -> strong' }]);
    expect(
      configWidenings(base({}), base({ capabilities: [{ model: '*', capability: 'frontier' }] })),
    ).toEqual([{ section: 'lead', detail: 'machine delegation class * unknown -> frontier' }]);
    expect(
      configWidenings(
        base({}),
        base({ capabilities: [{ adapter: 'qwen', route: 'local:own', ...light }] }),
      ),
    ).toEqual([
      { section: 'lead', detail: 'machine delegation class qwen|local:own|my-7b unknown -> light' },
    ]);
    expect(configWidenings(base({}), base({ implement: true }))).toEqual([
      { section: 'lead', detail: 'machine delegation implement off -> on' },
    ]);
    expect(
      configWidenings(
        base({ floors: { implement: 'strong' } }),
        base({ floors: { implement: 'light' } }),
      ),
    ).toEqual([{ section: 'lead', detail: 'machine delegation floor implement strong -> light' }]);
    expect(configWidenings(base({ floors: { implement: 'top' } }), base({ floors: {} }))).toEqual([
      { section: 'lead', detail: 'machine delegation floor implement top -> none' },
    ]);
    // Сужения молчат: класс ниже, `implement` выключен, пол выше.
    expect(
      configWidenings(
        base({ implement: true, capabilities: [{ ...light, capability: 'strong' }] }),
        base({ capabilities: [light] }),
      ),
    ).toEqual([]);
    expect(
      configWidenings(
        base({ floors: { implement: 'light' } }),
        base({ floors: { implement: 'top' } }),
      ),
    ).toEqual([]);
  });

  it('F-57/F-114: a removed project override that kept delegation or fusion off widens the project', () => {
    const machine = {
      delegation: { enabled: true, allow: [row('qwen', 'mechanical')] },
      fusion: { enabled: true, planners: [{ adapter: 'codex' }] },
    };
    const kept = cfg({
      defaults: machine,
      projects: { p: { delegation: { enabled: false }, fusion: { enabled: false } } },
    });
    const removed = cfg({ defaults: machine });
    expect(configWidenings(kept, removed)).toEqual([
      { section: 'lead', detail: 'p delegation off -> on' },
      { section: 'lead', detail: 'p delegation allow qwen|| mechanical' },
      { section: 'lead', detail: 'p fusion off -> on' },
      { section: 'lead', detail: 'p fusion planner codex||' },
    ]);
    // Обратно — проект выключили: сужение молчит.
    expect(configWidenings(removed, kept)).toEqual([]);
  });

  it('F-57: leaving the max-quality profile with delegation written on widens; entering it is silent', () => {
    const doc = (profile: string) => cfg({ defaults: { profile, delegation: { enabled: true } } });
    expect(configWidenings(doc('max-quality'), doc('balanced'))).toEqual([
      { section: 'lead', detail: 'machine delegation off -> on' },
    ]);
    expect(configWidenings(doc('balanced'), doc('max-quality'))).toEqual([]);
    // Профиль проекта: снятый «Максимум качества» проекта возвращает делегирование машины.
    const withProject = (profile?: string) =>
      cfg({ defaults: { delegation: on }, projects: { p: profile ? { profile } : {} } });
    expect(configWidenings(withProject('max-quality'), withProject())).toEqual([
      { section: 'lead', detail: 'p delegation off -> on' },
    ]);
  });

  it('F-114/F-236: a project value that repeats the machine value or changes nothing effective is silent', () => {
    const machine = { delegation: on, fusion: on };
    const before = cfg({ defaults: machine });
    const repeated = cfg({ defaults: machine, projects: { p: { delegation: on, fusion: on } } });
    expect(configWidenings(before, repeated)).toEqual([]);
    expect(configWidenings(repeated, before)).toEqual([]);
    // Тот же итог другой записью: правка проекта «включено» при включённой машине.
    const projectOff = cfg({
      defaults: machine,
      projects: { p: { delegation: { enabled: false } } },
    });
    expect(configWidenings(projectOff, repeated)).toEqual([
      { section: 'lead', detail: 'p delegation off -> on' },
    ]);
  });

  it('F-146: a project keyed `machine` neither hides nor impersonates the machine scope', () => {
    const off = { delegation: { enabled: false } };
    const before = cfg({ defaults: off, projects: { machine: off } });
    const after = cfg({
      defaults: { delegation: { enabled: true, allow: [row('qwen', 'mechanical')] } },
      projects: { machine: off },
    });
    expect(configWidenings(before, after)).toEqual([
      { section: 'lead', detail: 'machine delegation off -> on' },
      { section: 'lead', detail: 'machine delegation allow qwen|| mechanical' },
    ]);
    // Включённый проект `machine` называется проектом, а не машиной.
    expect(
      configWidenings(
        cfg({ projects: { machine: off } }),
        cfg({ projects: { machine: { delegation: on } } }),
      ),
    ).toEqual([{ section: 'lead', detail: 'project:machine delegation off -> on' }]);
  });
});

describe('port wiring outside a stand', () => {
  it('dispose stops drift notes', () => {
    const layout = layoutOf(tempDir('core-config-port-'));
    mkdirSync(layout.root, { recursive: true });
    const notes: NoteLine[] = [];
    const w = createConfigPort({ layout, note: (event, data) => notes.push({ event, data }) });
    w.dispose();
    expect(notes).toEqual([]);
  });
});
