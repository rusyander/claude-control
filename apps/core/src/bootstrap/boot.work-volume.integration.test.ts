import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { claudeRunFacts } from '@agentdeck/providers/claude';
import { liveRoot } from '../adapters/conformance/__fixtures__/live.ts';
import {
  fixturePath,
  installReplay,
  readDump,
} from '../adapters/conformance/__fixtures__/replay.ts';
import { writeLibraryScenario } from '../conductor/scenario/library.ts';
import { MINI_SCENARIO, tempDir } from '../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../journal/read-lines.ts';
import { newId } from '../lib/ids/uuidv7.ts';
import { layoutOf } from '../platform/core-home.ts';
import { SESSION_TEMP_PIN } from '../platform/session-temp.ts';
import { roadStart, roadTask } from './__fixtures__/road-start.ts';
import { bootCore, type BootedCore } from './boot.ts';

/**
 * Временный каталог сессии на рабочем томе по НАСТОЯЩЕЙ загрузке (S5): настройка `workVolume` в
 * доме ядра, настоящий замер тома (`Get-Volume` на Windows), дорога закрепляет каталог пином, CLI
 * сессии получает TEMP/TMP/TMPDIR = `<том>/agentdeck/tmp/<задача>/<сессия>`, каталог задачи — строка
 * ресурса `tmpdir` на конец задачи. Негодный том (порог места выше всего тома — замер настоящий,
 * решение по нему) — тихо `<каталог сессии>/tmp` и одна заметка `work-volume.fallback` с числами
 * замера. Настройка только для Windows: в Linux и macOS (контейнер `node tools/core-linux.mjs`) тот же
 * включённый раздел не действует — `<каталог сессии>/tmp`, без пина, без замера и без заметки.
 */

const WINDOWS = process.platform === 'win32';

const booted: BootedCore[] = [];
afterAll(async () => {
  for (const core of booted.splice(0)) await core.stop();
});

function coreNotes(home: string, event: string): Record<string, unknown>[] {
  const log = join(layoutOf(home).logs, 'core.jsonl');
  if (!existsSync(log)) return [];
  return readFileSync(log, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>)
    .filter((l) => l.event === event)
    .map(({ at: _at, event: _event, ...data }) => data);
}

async function bootAndLaunch(minFreeBytes: number) {
  const home = join(tempDir('boot-wv-'), 'core');
  const volumeRoot = tempDir('wv-root-');
  mkdirSync(home, { recursive: true });
  writeFileSync(
    layoutOf(home).config,
    JSON.stringify({ workVolume: { enabled: true, root: volumeRoot, minFreeBytes } }),
  );
  const core = await bootCore({
    home,
    build: 'boot-work-volume-test',
    panelAppData: null,
    loop: false,
  });
  booted.push(core);
  await writeLibraryScenario(core.layout.scenarios, MINI_SCENARIO);
  const live = liveRoot('boot-wv-');
  const bin = join(live.root, 'bin');
  mkdirSync(bin, { recursive: true });
  installReplay(bin, claudeRunFacts.binary.command);
  const task = await roadTask(core, claudeRunFacts.id);
  const dump = join(live.root, `dump-${newId()}.json`);
  const start = roadStart({
    live,
    bin,
    task,
    adapterId: claudeRunFacts.id,
    fixture: fixturePath(claudeRunFacts.id, 'permit'),
    dump,
  });
  const prepared = await core.road.prepare(start);
  if (!prepared.ok) throw new Error(prepared.reason);
  const p = prepared.prepared;
  const launched = await core.road.launch(p);
  if (!launched.ok) throw new Error(launched.reason);
  core.road.started(p, launched.handle, launched.layer);
  const session = core.road.attach({
    task,
    sessionId: p.start.sessionId,
    adapter: p.adapter,
    handle: launched.handle,
    context: p.context,
    cwd: p.start.cwd,
  });
  for (let i = 0; i < 1200 && !readDump(dump); i += 1) await new Promise((r) => setTimeout(r, 25));
  const env = readDump(dump)?.env;
  if (!env) throw new Error('the session CLI left no dump');
  const tmpdirRows = readJournalLines(task.dir, task.taskId).lines.filter(
    (l) => l.kind === 'resource.created' && (l.data as { kind?: string }).kind === 'tmpdir',
  );
  return { home, volumeRoot, task, start, env, tmpdirRows, session };
}

describe('boot: session temp on the work volume', () => {
  it.skipIf(WINDOWS)(
    'off Windows an enabled section is inert: the session dir keeps TEMP, no pin, no resource, no note',
    async () => {
      const { home, volumeRoot, start, env, tmpdirRows, session } = await bootAndLaunch(1);
      const want = join(start.dir, 'tmp');
      expect([env.TEMP, env.TMP, env.TMPDIR]).toEqual([want, want, want]);
      expect(existsSync(join(start.dir, SESSION_TEMP_PIN))).toBe(false);
      expect(tmpdirRows).toEqual([]);
      expect(coreNotes(home, 'work-volume.fallback')).toEqual([]);
      // Том не меряется и не пробуется записью: под корнем ничего не появилось.
      expect(readdirSync(volumeRoot)).toEqual([]);
      await session.end('tree');
    },
    120_000,
  );

  it.runIf(WINDOWS)(
    'a road-launched CLI gets TEMP/TMP/TMPDIR under the volume, pinned, the task dir a task-end resource',
    async () => {
      const { home, volumeRoot, task, start, env, tmpdirRows, session } = await bootAndLaunch(1);
      const taskTemp = join(volumeRoot, 'agentdeck', 'tmp', task.taskId);
      const want = join(taskTemp, start.sessionId);
      expect([env.TEMP, env.TMP, env.TMPDIR]).toEqual([want, want, want]);
      expect(existsSync(want)).toBe(true);
      expect(readFileSync(join(start.dir, SESSION_TEMP_PIN), 'utf8')).toBe(want);
      expect(tmpdirRows.map((l) => l.data)).toEqual([
        expect.objectContaining({ ref: taskTemp, release: 'task-end' }),
      ]);
      expect(coreNotes(home, 'work-volume.fallback')).toEqual([]);
      await session.end('tree');
    },
    120_000,
  );

  it.runIf(WINDOWS)(
    'a measured volume below the floor: the session dir keeps TEMP, no pin, one fallback note with the figures',
    async () => {
      const { home, volumeRoot, start, env, tmpdirRows, session } = await bootAndLaunch(
        Number.MAX_SAFE_INTEGER,
      );
      const want = join(start.dir, 'tmp');
      expect([env.TEMP, env.TMP, env.TMPDIR]).toEqual([want, want, want]);
      expect(existsSync(join(start.dir, SESSION_TEMP_PIN))).toBe(false);
      expect(tmpdirRows).toEqual([]);
      // Порог — весь том (minFraction 1 у своего порога): свободно всегда меньше, числа — из замера.
      expect(coreNotes(home, 'work-volume.fallback')).toEqual([
        { root: volumeRoot, reason: expect.stringMatching(/^volume free \d+ bytes below \d+$/) },
      ]);
      await session.end('tree');
    },
    120_000,
  );
});
