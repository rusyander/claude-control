import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { TierCaptureRecord } from '../../economy/tier-capture.types.ts';
import { dlpSecretMask } from '../secret-mask.ts';
import { createTierCaptureSink, TIER_INPUTS_FILE } from './tier-capture-sink.ts';

/**
 * Приёмник снятых входов суда `tier` (этап 13, P205): строка на решение в `logs/tier-inputs.jsonl`
 * с настоящей маской секретов журнала, пути дома ядра и пользователя заменены метками, повтор того
 * же входа того же места не пишется, сбой записи назван один раз и решения не ломает.
 */

const TASK = '01920000-0000-7000-8000-0000000000a1';
const STEP = '01920000-0000-7000-8000-0000000000c1';
const VENDOR_KEY = 'sk-ant-api03-Zx9Qw8Er7Ty6Ui5Op4As3Df2Gh1Jk0LzXcVbNm';
const HOME = 'C:\\Users\\someone';
const CORE_HOME = 'C:\\Users\\someone\\.agentdeck\\core';

function record(reason: string, model = 'sonnet'): TierCaptureRecord {
  return {
    v: 1,
    site: 'step',
    input: {
      taskId: TASK,
      unitId: null,
      stepId: STEP,
      stepModel: { tier: 'ceiling' },
      allowed: [],
      ceiling: model,
      overrides: [],
    },
    decision: { ok: true, model, effort: 'high', reasons: [reason] },
  } as unknown as TierCaptureRecord;
}

function sinkIn(dir: string, extra: Partial<Parameters<typeof createTierCaptureSink>[0]> = {}) {
  let clock = 1_000;
  return createTierCaptureSink({
    logsDir: join(dir, 'logs'),
    coreHome: CORE_HOME,
    home: HOME,
    mask: dlpSecretMask,
    now: () => (clock += 1),
    ...extra,
  });
}

const linesOf = (dir: string): Record<string, unknown>[] =>
  readFileSync(join(dir, 'logs', TIER_INPUTS_FILE), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Record<string, unknown>);

describe('stage 13 tier capture sink (P205)', () => {
  it('writes one line per decision: paths become <coreHome>/<home> in any spelling, secrets are masked', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tier-sink-'));
    const sink = sinkIn(dir);
    sink(record(`copy ${CORE_HOME}\\tasks\\x · repo c:/users/someone/proj · key ${VENDOR_KEY}`));
    const [line] = linesOf(dir);
    const text = JSON.stringify(line);
    expect(line).toMatchObject({
      v: 1,
      seq: 1,
      at: 1_001,
      taskId: TASK,
      stepId: STEP,
      site: 'step',
    });
    expect(text).toContain('<coreHome>\\\\tasks\\\\x');
    expect(text).toContain('repo <home>/proj');
    expect(text).not.toContain(VENDOR_KEY);
    expect(text.toLowerCase()).not.toContain('someone');
  });

  it('F-15: a length-changing case map ("İ") before a path does not shift the cut — the home is replaced whole and no user name stays', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tier-sink-'));
    const sink = sinkIn(dir);
    const reasons = [
      'İ repo C:\\Users\\someone\\proj\\a.ts end',
      `${'İ'.repeat(12)} C:\\Users\\someone\\proj\\a.ts end`,
      `İSTANBUL ${CORE_HOME}\\tasks\\x then C:\\Users\\someone\\b`,
    ];
    for (const reason of reasons) sink(record(reason));
    const got = linesOf(dir).map((l) => (l.decision as { reasons: string[] }).reasons[0]);
    expect(got).toEqual([
      'İ repo <home>\\proj\\a.ts end',
      `${'İ'.repeat(12)} <home>\\proj\\a.ts end`,
      'İSTANBUL <coreHome>\\tasks\\x then <home>\\b',
    ]);
    expect(got.join('\n').toLowerCase()).not.toContain('some');
  });

  it('a home whose own name holds "İ" is replaced in every case of the path, and no user name stays', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tier-sink-'));
    const sink = sinkIn(dir, { home: 'C:\\Users\\İVAN' });
    sink(record('repo c:\\users\\İvan\\proj and C:/USERS/İVAN/b'));
    const [line] = linesOf(dir);
    const reason = (line?.decision as { reasons: string[] }).reasons[0];
    expect(reason).toBe('repo <home>\\proj and <home>/b');
  });

  it('the same input of the same site twice is one line; a changed decision is a second line', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tier-sink-'));
    const sink = sinkIn(dir);
    sink(record('same'));
    sink(record('same'));
    sink(record('same', 'opus'));
    const lines = linesOf(dir);
    expect(lines.map((l) => l.seq)).toEqual([1, 2]);
    expect(lines.map((l) => (l.decision as { model: string }).model)).toEqual(['sonnet', 'opus']);
  });

  it('a failed write is noted once, never throws, and the same input is tried again later', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tier-sink-'));
    const notes: [string, Record<string, unknown>][] = [];
    const written: string[] = [];
    let broken = true;
    const sink = sinkIn(dir, {
      note: (kind, data) => notes.push([kind, data as Record<string, unknown>]),
      append: (_path, line) => {
        if (broken) throw new Error(`disk full at ${HOME}\\x`);
        written.push(line);
      },
    });
    expect(() => sink(record('a'))).not.toThrow();
    expect(() => sink(record('b'))).not.toThrow();
    expect(notes).toHaveLength(1);
    expect(notes[0]?.[0]).toBe('tier.capture.failed');
    expect(String(notes[0]?.[1].error)).toContain('<home>\\x');
    broken = false;
    sink(record('a'));
    expect(written).toHaveLength(1);
    expect(existsSync(join(dir, 'logs', TIER_INPUTS_FILE))).toBe(false);
  });
});
