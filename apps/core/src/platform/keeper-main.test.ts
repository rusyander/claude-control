import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  describeKeptExit,
  KEEPER_EXIT_FILE,
  KEEPER_MAIN,
  KEEPER_SPEC_FILE,
  readKeptExit,
} from './kept-launch.ts';

const dir = mkdtempSync(join(tmpdir(), 'keeper-main-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('F-112 keeper main — the spec file (it carries env) never outlives the keeper', () => {
  it('F-112 a spec that is not JSON → exit 125 and the spec file is gone', () => {
    const spec = join(dir, 'keeper-spec.json');
    writeFileSync(spec, '{"env":{"TOKEN":"FAKE-VENDOR-secret"}, broken');
    const run = spawnSync(
      process.execPath,
      ['--experimental-strip-types', '--no-warnings', KEEPER_MAIN, spec],
      { encoding: 'utf8', timeout: 20_000 },
    );
    expect(run.status).toBe(125);
    expect(existsSync(spec)).toBe(false);
  });

  it('F-112 JSON of the wrong shape (no command) → exit 125, spec removed', () => {
    const spec = join(dir, 'keeper-spec-2.json');
    writeFileSync(spec, JSON.stringify({ env: { A: '1' } }));
    const run = spawnSync(
      process.execPath,
      ['--experimental-strip-types', '--no-warnings', KEEPER_MAIN, spec],
      { encoding: 'utf8', timeout: 20_000 },
    );
    expect(run.status).toBe(125);
    expect(existsSync(spec)).toBe(false);
  });
});

describe('keeper main — exit 125 leaves an exit record naming the cause, never the spec contents', () => {
  const keeper = (spec: string) =>
    spawnSync(
      process.execPath,
      ['--experimental-strip-types', '--no-warnings', KEEPER_MAIN, spec],
      {
        encoding: 'utf8',
        timeout: 20_000,
      },
    );

  it('a spec that does not parse → «keeper spec malformed», the env key not in the record', () => {
    const state = join(dir, 'malformed');
    mkdirSync(state);
    writeFileSync(join(state, KEEPER_SPEC_FILE), '{"env":{"TOKEN":"FAKE-VENDOR-secret"}, broken');
    expect(keeper(join(state, KEEPER_SPEC_FILE)).status).toBe(125);
    // Без записи запуск назвал бы только «keeper gone before its identity was read».
    expect(describeKeptExit(readKeptExit(state))).toBe('refused: keeper spec malformed (exit 125)');
    expect(readFileSync(join(state, KEEPER_EXIT_FILE), 'utf8')).not.toContain('FAKE-VENDOR');
  });

  it('a spec that cannot be read → «keeper spec unread»', () => {
    const state = join(dir, 'unread');
    mkdirSync(state);
    expect(keeper(join(state, KEEPER_SPEC_FILE)).status).toBe(125);
    expect(describeKeptExit(readKeptExit(state))).toBe('refused: keeper spec unread (exit 125)');
  });
});
