import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AppStore } from '../../../lib/app-store/app-store.ts';
import { hostOf } from '@agentdeck/contracts/core/forge';
import { writeSettings, writeToken } from './store.ts';
import { pickForge, saveConnection } from '../connections/connections.ts';

/**
 * GitLab и GitHub — две интеграции (владелец 10.10.2026). Когда подключены
 * обе, фордж выбирается по ссылке или по origin проекта; ключ одного форджа
 * не должен уехать в другой.
 */

let dir: string;
let store: AppStore;

const GITLAB_KEY = ['gl', 'pick', '01'].join('-');
const GITHUB_KEY = ['gh', 'pick', '02'].join('-');

function connect(kind: 'gitlab' | 'github', baseUrl: string, key: string): void {
  writeSettings(store, kind, { enabled: true, baseUrl, repo: '' });
  writeToken(dir, kind, key);
}

function repoWithOrigin(origin: string): string {
  const root = join(dir, 'repo');
  mkdirSync(root);
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['remote', 'add', 'origin', origin], { cwd: root });
  return root;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cc-forge-pick-'));
  store = new AppStore(dir);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

describe('pickForge', () => {
  it('хост адреса: https, ssh и мусор', () => {
    expect(hostOf('https://user@GitLab.Acme.local/a/b.git')).toBe('gitlab.acme.local');
    expect(hostOf('git@github.com:acme/panel.git')).toBe('github.com');
    expect(hostOf('не адрес')).toBe('');
  });

  it('ничего не подключено — форджа нет; подключён один — он, без вопросов', () => {
    expect(pickForge(store, dir)).toBeUndefined();
    connect('gitlab', 'https://gitlab.acme.local', GITLAB_KEY);
    expect(pickForge(store, dir, { url: 'https://github.com/a/b/issues/1' })).toMatchObject({
      kind: 'gitlab',
      token: GITLAB_KEY,
    });
  });

  it('подключены оба: ссылка решает, origin проекта — когда ссылки нет', () => {
    connect('gitlab', 'https://gitlab.acme.local', GITLAB_KEY);
    connect('github', '', GITHUB_KEY);
    expect(pickForge(store, dir, { url: 'https://github.com/acme/panel/issues/3' })).toMatchObject({
      kind: 'github',
      token: GITHUB_KEY,
    });
    expect(
      pickForge(store, dir, { url: 'https://gitlab.acme.local/acme/panel/-/issues/3' }),
    ).toMatchObject({ kind: 'gitlab', token: GITLAB_KEY });

    const root = repoWithOrigin('git@gitlab.acme.local:acme/panel.git');
    expect(pickForge(store, dir, { root })?.kind).toBe('gitlab');
  });

  // P207/P208: второй GitLab — дополнительное подключение со своим ключом. Ссылка и origin на его
  // хосте выбирают ЕГО и отдают ЕГО ключ; основной ключ на чужой хост не уходит.
  it('два GitLab: ссылка и origin на хосте дополнительного выбирают его ключ', () => {
    const OTHER_KEY = ['gl', 'pick', '03'].join('-');
    connect('gitlab', 'https://gitlab.acme.local', GITLAB_KEY);
    saveConnection(
      store,
      dir,
      'gitlab',
      'other',
      { label: 'Other', enabled: true, baseUrl: 'https://gitlab.other.local:8443', repo: '' },
      OTHER_KEY,
    );
    expect(
      pickForge(store, dir, { url: 'https://gitlab.other.local:8443/team/app/-/issues/3' }),
    ).toMatchObject({ kind: 'gitlab', connection: 'other', token: OTHER_KEY });
    expect(
      pickForge(store, dir, { url: 'https://gitlab.acme.local/team/app/-/issues/3' }),
    ).toMatchObject({ connection: 'gitlab', token: GITLAB_KEY });
    const root = repoWithOrigin('git@gitlab.other.local:team/app.git');
    expect(pickForge(store, dir, { root })).toMatchObject({
      connection: 'other',
      token: OTHER_KEY,
    });
  });

  it('project pin (P207): beats origin, loses to the link host, pinned and missing ⇒ no forge, never a neighbour', () => {
    const OTHER_KEY = ['gl', 'pick', '04'].join('-');
    connect('gitlab', 'https://gitlab.acme.local', GITLAB_KEY);
    saveConnection(
      store,
      dir,
      'gitlab',
      'other',
      { label: 'Other', enabled: true, baseUrl: 'https://gitlab.other.local', repo: '' },
      OTHER_KEY,
    );
    const root = repoWithOrigin('git@gitlab.acme.local:team/app.git');
    expect(pickForge(store, dir, { root, pin: 'other' })).toMatchObject({
      connection: 'other',
      token: OTHER_KEY,
    });
    expect(
      pickForge(store, dir, { url: 'https://gitlab.acme.local/t/a/-/issues/1', pin: 'other' }),
    ).toMatchObject({ connection: 'gitlab', token: GITLAB_KEY });
    expect(pickForge(store, dir, { root, pin: 'ghost' })).toBeUndefined();
    // один подключённый и закрепление на другом — тоже отказ, а не «единственный»
    saveConnection(store, dir, 'gitlab', 'other', {
      label: 'Other',
      enabled: false,
      baseUrl: 'https://gitlab.other.local',
      repo: '',
    });
    expect(pickForge(store, dir, { root, pin: 'other' })).toBeUndefined();
  });
});
