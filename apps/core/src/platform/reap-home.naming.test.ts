import { describe, expect, it } from 'vitest';
import { pidsNaming, reapProcessesNaming } from './__fixtures__/reap-home.ts';

/**
 * Страховка уборки прогона по командной строке: каталог прогона назван сегментом пути — и только он.
 * Настоящий снос процессов — в reap-home.integration.test.ts; здесь сверка строк и отказ без данных.
 */

const rows = [
  {
    pid: 11,
    command: String.raw`node C:\work\core\src\session-host\main.ts C:\ProgramData\agentdeck-live\vl-Nm4Q7z\p4a\sessions\s1`,
  },
  {
    pid: 12,
    command: String.raw`node fake-router.mjs --models-preset C:\Users\RUSYAN~1\AppData\Local\Temp\VL-NM4Q7Z\preset.json`,
  },
  {
    pid: 13,
    command: String.raw`"C:\x\claude.exe" --settings "C:\ProgramData\agentdeck-live\vl-Nm4Q7z"`,
  },
  { pid: 14, command: 'node -e 1 /tmp/vl-Nm4Q7z' },
  { pid: 15, command: String.raw`node C:\ProgramData\agentdeck-live\vl-Nm4Q7zX\stand` },
  { pid: 16, command: String.raw`node C:\ProgramData\agentdeck-live\xvl-Nm4Q7z\stand` },
  { pid: 17, command: 'node -e "console.log(\'vl-Nm4Q7z\')"' },
  { pid: 18, command: 'node /tmp/vl-Nm4Q7z/stand --flag' },
];

describe('pidsNaming: the run dir as a path segment', () => {
  it('win32: separator before, separator/quote/space/end after, case folded (8.3 and long forms)', () => {
    expect(pidsNaming(rows, 'vl-Nm4Q7z', 'win32')).toEqual([11, 12, 13, 14, 18]);
  });

  it('linux: the same boundaries, case kept — VL-NM4Q7Z is another name there', () => {
    expect(pidsNaming(rows, 'vl-Nm4Q7z', 'linux')).toEqual([11, 13, 14, 18]);
  });

  it('a longer sibling name, a name glued to a prefix and a bare word are never the run dir', () => {
    const hit = pidsNaming(rows, 'vl-Nm4Q7z', 'win32');
    for (const pid of [15, 16, 17]) expect(hit).not.toContain(pid);
  });

  it('regex metacharacters in the name are literal', () => {
    const odd = [
      { pid: 1, command: '/tmp/vc-a.b/x' },
      { pid: 2, command: '/tmp/vc-aXb/x' },
    ];
    expect(pidsNaming(odd, 'vc-a.b', 'linux')).toEqual([1]);
  });
});

describe('reapProcessesNaming: what it refuses to touch', () => {
  it('own process and its parent are never stopped, even when their command line names the dir', async () => {
    const stops: number[] = [];
    const report = await reapProcessesNaming('/tmp/vl-Nm4Q7z', {
      os: 'linux',
      commandLines: async () => ({
        value: [
          { pid: process.pid, command: '/tmp/vl-Nm4Q7z/self' },
          { pid: process.ppid, command: '/tmp/vl-Nm4Q7z/parent' },
        ],
      }),
      source: {
        read: async () => {
          stops.push(-1);
          return { value: [] };
        },
      },
    });
    expect(report).toEqual({ stopped: [], residual: [] });
    expect(stops).toEqual([]);
  });

  it('unread command lines: nothing stopped, the reason named', async () => {
    const report = await reapProcessesNaming('/tmp/vl-Nm4Q7z', {
      os: 'linux',
      commandLines: async () => ({ unknown: 'command lines: timed out' }),
    });
    expect(report).toEqual({ stopped: [], residual: [], unknown: 'command lines: timed out' });
  });

  it('a named pid gone from the process table is skipped, not stopped by number alone', async () => {
    const report = await reapProcessesNaming('/tmp/vl-Nm4Q7z', {
      os: 'linux',
      commandLines: async () => ({ value: [{ pid: 2147483640, command: '/tmp/vl-Nm4Q7z/x' }] }),
      source: { read: async () => ({ value: [] }) },
    });
    expect(report).toEqual({ stopped: [], residual: [] });
  });
});
