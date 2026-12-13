import { describe, expect, it } from 'vitest';
import {
  cachedProcessName,
  PEER_ROAD_HEADER,
  PROCESS_NAME_TTL_MS,
  ROAD_REMOTE,
  roadOf,
  type ProcessNameOf,
} from './remote-road.ts';

/**
 * Дорога запроса по образу звонящего (P-1): прокси удалённого доступа — удалённая дорога,
 * любой другой узнанный процесс — этот компьютер, неузнанный — «unverified» (ядру pid 0).
 */

const request = { headers: {}, socket: {} } as unknown as Parameters<typeof roadOf>[0];
const road = (pid: number, nameOf: ProcessNameOf) =>
  roadOf(request, { requesterPid: async () => pid, nameOf });

describe('roadOf', () => {
  it('the wire constants are the ones the core reads', () => {
    expect(PEER_ROAD_HEADER).toBe('x-agentdeck-peer-road');
    expect(ROAD_REMOTE).toBe('remote');
  });

  it.each(['tailscaled.exe', 'tailscaled', 'TAILSCALED.EXE', 'tailscale-ipn.exe'])(
    '%s is the remote road',
    async (name) => {
      expect(await road(3100, async () => name)).toEqual({ road: 'remote' });
    },
  );

  it.each(['node.exe', 'chrome.exe', 'nginx', 'cloudflared.exe'])(
    '%s is this computer (cloudflared joins with the tunnel road, not here)',
    async (name) => {
      expect(await road(4242, async () => name)).toEqual({ road: 'local', pid: 4242 });
    },
  );

  const unverified: [string, number, string | null | undefined][] = [
    ['the table names nobody', 0, 'tailscaled.exe'],
    ['a negative pid', -5, 'tailscaled.exe'],
    ['the process is gone', 4242, null],
    ['the OS does not answer', 4242, undefined],
  ];
  it.each(unverified)('%s → unverified, never a guess', async (_name, pid, name) => {
    expect(await road(pid, async () => name)).toEqual({ road: 'unverified' });
  });

  describe('cachedProcessName', () => {
    it('a known name is remembered for the ttl, then asked again', async () => {
      let clock = 1_000;
      const asked: number[] = [];
      const read = cachedProcessName(
        async (pid) => {
          asked.push(pid);
          return 'node.exe';
        },
        () => clock,
      );
      await read(5);
      await read(5);
      await read(6);
      expect(asked).toEqual([5, 6]);
      clock += PROCESS_NAME_TTL_MS + 1;
      await read(5);
      expect(asked).toEqual([5, 6, 5]);
    });

    it('a gone process and a silent OS are never remembered', async () => {
      const answers: (string | null | undefined)[] = [null, undefined, 'tailscaled.exe'];
      let calls = 0;
      const read = cachedProcessName(async () => answers[calls++]);
      expect([await read(9), await read(9), await read(9), await read(9)]).toEqual([
        null,
        undefined,
        'tailscaled.exe',
        'tailscaled.exe',
      ]);
      expect(calls).toBe(3);
    });
  });

  it('the name is asked for the pid the table named', async () => {
    const asked: number[] = [];
    await road(77, async (pid) => {
      asked.push(pid);
      return 'node';
    });
    expect(asked).toEqual([77]);
  });
});
