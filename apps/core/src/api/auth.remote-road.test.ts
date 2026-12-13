import type { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import type { CommandProof } from '../policy/authority/authority.ts';
import { decideAuthority } from '../policy/authority/authority.ts';
import {
  classifyPeer,
  FORWARDED_PEER_HEADER,
  PEER_ROAD_HEADER as CORE_ROAD_HEADER,
  type PeerDeps,
} from './auth.ts';

/** Имя на проводе — литерал: переименование константы не должно молча увести обе стороны. */
const PEER_ROAD_HEADER = 'x-agentdeck-peer-road';

/**
 * Удалённая дорога = только подпись устройства (спека 06 §Authority, P-1). Панель отмечает дорогу
 * заголовком `x-agentdeck-peer-road: remote`, когда пир панели — прокси удалённого доступа
 * (раньше она пересылала pid прокси: он не из сессии, ядро звало его `clear`, то есть человеком,
 * и число страницы вместе с токеном панели открывало `launch`/`estimate` и строгие `answer`).
 * Здесь — сторона ядра: звено с отметкой даёт `remote`, чужой отправитель отметки — `untrusted-forward`.
 */

const HOP = 7777;
const STRANGER = 4242;
const PROXY_PID = 3100;

function request(headers: Record<string, string>): IncomingMessage {
  return {
    socket: {
      remoteAddress: '127.0.0.1',
      localAddress: '127.0.0.1',
      localPort: 5190,
      remotePort: 50_000,
    },
    headers,
  } as unknown as IncomingMessage;
}

function deps(direct: number | 'unknown', owner?: () => string | null): PeerDeps {
  return {
    peerPid: async () => (direct === 'unknown' ? { unknown: 'table' } : { value: direct }),
    // Ни один pid не из сессии: прокси удалённого доступа — служба ОС, не потомок сессии.
    isSessionDescendant: async () => false,
    trustedHopPids: new Set([HOP]),
    ...(owner ? { telegramOwner: owner } : {}),
  };
}

const proof = (peer: CommandProof['peer']): CommandProof => ({
  token: 'core',
  nonce: 'valid',
  peer,
  signature: 'absent',
});

describe('classifyPeer: the remote road mark (P-1)', () => {
  it('the wire name is the one the panel sends', () => {
    expect(CORE_ROAD_HEADER).toBe(PEER_ROAD_HEADER);
  });

  it('the hop with the road mark and no pid is the remote road', async () => {
    expect(await classifyPeer(request({ [PEER_ROAD_HEADER]: 'remote' }), deps(HOP))).toBe('remote');
  });

  it('the road mark wins over a forwarded pid: a non-session pid does not turn into a human', async () => {
    expect(
      await classifyPeer(
        request({ [PEER_ROAD_HEADER]: 'remote', [FORWARDED_PEER_HEADER]: String(PROXY_PID) }),
        deps(HOP),
      ),
    ).toBe('remote');
  });

  it.each([
    ['the sender is not a hop', { [PEER_ROAD_HEADER]: 'remote' }, STRANGER],
    ['a mark with another value', { [PEER_ROAD_HEADER]: 'local' }, HOP],
    ['an empty mark', { [PEER_ROAD_HEADER]: '' }, HOP],
    ['the sender pid is unknown', { [PEER_ROAD_HEADER]: 'remote' }, 'unknown' as const],
  ])('%s → untrusted-forward', async (_name, headers, direct) => {
    expect(await classifyPeer(request(headers), deps(direct))).toBe('untrusted-forward');
  });

  it('the road mark beside a telegram claim is a mix, never telegram', async () => {
    const owner = 'a'.repeat(64);
    expect(
      await classifyPeer(
        request({
          [PEER_ROAD_HEADER]: 'remote',
          'x-agentdeck-human-channel': 'telegram',
          'x-agentdeck-telegram-owner': owner,
        }),
        deps(HOP, () => owner),
      ),
    ).toBe('untrusted-forward');
  });

  it('without the mark nothing changes: a forwarded non-session pid is still clear', async () => {
    expect(
      await classifyPeer(request({ [FORWARDED_PEER_HEADER]: String(PROXY_PID) }), deps(HOP)),
    ).toBe('clear');
  });

  it('H1: a hop that names itself as the source named no source — unknown, never a human', async () => {
    // Слушатель удалённого доступа внутри панели стучится на :5178 с её же pid: пересылка с pid
    // самого звена не называет источника (раньше — `clear`, то есть человек).
    expect(await classifyPeer(request({ [FORWARDED_PEER_HEADER]: String(HOP) }), deps(HOP))).toBe(
      'unknown',
    );
  });

  it('H1: another hop pid in the header is just as unnamed', async () => {
    const two = { ...deps(HOP), trustedHopPids: new Set([HOP, HOP + 1]) };
    expect(await classifyPeer(request({ [FORWARDED_PEER_HEADER]: String(HOP + 1) }), two)).toBe(
      'unknown',
    );
  });
});

describe('the authority verdict on the remote road (P-1 red-before: allowed with a nonce)', () => {
  it('a hop that marks the road: an unsigned estimate (human) with a valid nonce is refused', async () => {
    const peer = await classifyPeer(request({ [PEER_ROAD_HEADER]: 'remote' }), deps(HOP));
    const decision = decideAuthority('estimate', proof(peer));
    expect(decision).toMatchObject({ allow: false, code: 'signature-required' });
  });

  it('a hop that marks the road: an unsigned answer (human-strict) with a valid nonce is refused', async () => {
    const peer = await classifyPeer(request({ [PEER_ROAD_HEADER]: 'remote' }), deps(HOP));
    expect(decideAuthority('answer', proof(peer))).toMatchObject({
      allow: false,
      code: 'signature-required',
    });
  });

  it('a valid device signature still passes on the remote road (the phone signs every core command)', async () => {
    const peer = await classifyPeer(request({ [PEER_ROAD_HEADER]: 'remote' }), deps(HOP));
    expect(decideAuthority('answer', { ...proof(peer), signature: 'valid' })).toEqual({
      allow: true,
      by: 'device-signature',
    });
  });

  it('a local human (hop forwards a non-session pid, no mark) with a nonce still passes: the local road is untouched', async () => {
    const peer = await classifyPeer(
      request({ [FORWARDED_PEER_HEADER]: String(STRANGER) }),
      deps(HOP),
    );
    expect(peer).toBe('clear');
    expect(decideAuthority('estimate', proof(peer))).toEqual({ allow: true, by: 'nonce+peer' });
    expect(decideAuthority('answer', proof(peer))).toEqual({ allow: true, by: 'nonce+peer' });
  });
});
