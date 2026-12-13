import { describe, expect, it } from 'vitest';
import type { GpuMemory } from '../../../../platform/gpu.ts';
import { driftVerdict, type VramMarks } from './vram-drift.ts';

/** Излишек памяти карты при доказанно снятом дереве: дрейф чужих программ или утечка аренды. */
const MIB = 1024 ** 2;
const TOL = 256 * MIB;
const memory = (...used: number[]): GpuMemory => ({
  source: 'nvidia-smi',
  unified: false,
  devices: used.map((u, i) => ({
    id: String(i),
    name: 'gpu',
    totalBytes: 24_576 * MIB,
    usedBytes: u,
    freeBytes: 24_576 * MIB - u,
  })),
});
// Прогон P11 15.11: база 2.12 GiB (2171 MiB), после загрузки ~ +18 GiB, после — 2.59 GiB (2652 MiB).
const P11: VramMarks = {
  baselineUsedBytes: 2171 * MIB,
  baselineDevices: { '0': 2171 * MIB },
  loadedUsedBytes: 20_603 * MIB,
  loadedDevices: { '0': 20_603 * MIB },
};

describe('driftVerdict', () => {
  it('P11 desktop drift (+0.47 GiB vs a ~18 GiB footprint) is not attributed to the lease, numbers named', () => {
    const got = driftVerdict(memory(2652 * MIB), P11, TOL);
    expect(got.leak).toBe(false);
    expect(got.text).toBe(
      'excess 0.47 GiB, load footprint 18.00 GiB; device 0 excess 0.47 GiB, footprint 18.00 GiB; below half the footprint; not attributable: server tree proven stopped',
    );
  });

  it('an escaped router child holding about the footprint is a leak', () => {
    const got = driftVerdict(memory(20_000 * MIB), P11, TOL);
    expect(got).toMatchObject({ leak: true });
    expect(got.text).toMatch(/at least half the footprint$/);
  });

  it('the boundary: exactly half the footprint is a leak, just below is not', () => {
    const marks: VramMarks = { baselineUsedBytes: 1000 * MIB, loadedUsedBytes: 3000 * MIB };
    expect(driftVerdict(memory(2000 * MIB), marks, TOL).leak).toBe(true);
    expect(driftVerdict(memory(1999 * MIB), marks, TOL).leak).toBe(false);
  });

  it('per card: half the footprint of one card is a leak even when the total stays below half', () => {
    const marks: VramMarks = {
      baselineUsedBytes: 2000 * MIB,
      baselineDevices: { '0': 1000 * MIB, '1': 1000 * MIB },
      loadedUsedBytes: 12_000 * MIB,
      loadedDevices: { '0': 2000 * MIB, '1': 10_000 * MIB },
    };
    // Карта 0: след 1000, излишек 600 (≥ половины); всего излишек 600 из 10000 — меньше половины.
    const got = driftVerdict(memory(1600 * MIB, 1000 * MIB), marks, TOL);
    expect(got.leak).toBe(true);
    expect(got.text).toContain('device 0 excess 0.59 GiB, footprint 0.98 GiB');
  });

  it('a card without an after-load reading is judged as before: any excess over tolerance is a leak', () => {
    const marks: VramMarks = {
      baselineUsedBytes: 2000 * MIB,
      baselineDevices: { '0': 1000 * MIB, '1': 1000 * MIB },
      loadedUsedBytes: 12_000 * MIB,
      loadedDevices: { '1': 11_000 * MIB },
    };
    const got = driftVerdict(memory(1300 * MIB, 1000 * MIB), marks, TOL);
    expect(got.leak).toBe(true);
    expect(got.text).toContain('device 0 excess 0.29 GiB, footprint unread');
  });

  it('foreign growth in the load window does not inflate the footprint: it is capped at the model estimate, boundary at half the cap (review 1h, R2)', () => {
    // Модель — 4000 MiB по подбору; в окне загрузки чужое выросло на 6000: прочитано 10000.
    const marks: VramMarks = {
      baselineUsedBytes: 1000 * MIB,
      baselineDevices: { '0': 1000 * MIB },
      loadedUsedBytes: 11_000 * MIB,
      loadedDevices: { '0': 11_000 * MIB },
      footprintCapBytes: 4000 * MIB,
    };
    // Беглец держит половину модели: без потолка 2000 из 10000 — «дрейф», с потолком — утечка.
    const half = driftVerdict(memory(3000 * MIB), marks, TOL);
    expect(half.leak).toBe(true);
    expect(half.text).toBe(
      'excess 1.95 GiB, load footprint 3.91 GiB (read 9.77 GiB, capped at the model estimate); device 0 excess 1.95 GiB, footprint 3.91 GiB; at least half the footprint',
    );
    expect(driftVerdict(memory(2999 * MIB), marks, TOL).leak).toBe(false);
    // Потолок выше прочитанного не меняет ничего: след — прочитанный, без пометки.
    const loose = driftVerdict(
      memory(3000 * MIB),
      { ...marks, footprintCapBytes: 20_000 * MIB },
      TOL,
    );
    expect(loose).toMatchObject({ leak: false });
    expect(loose.text).not.toContain('capped');
  });

  it('two cards, foreign growth on one in the load window: that card footprint is capped at the model estimate, an escaped holder of its share is a leak, just below half the cap is not (review 1i, A)', () => {
    // Модель 8192 MiB по подбору, по 4096 на карту; на карте 0 в окне загрузки чужое +6144:
    // карта 0 прочитана 10240, карта 1 — 4096, всего 14336.
    const marks: VramMarks = {
      baselineUsedBytes: 2000 * MIB,
      baselineDevices: { '0': 1000 * MIB, '1': 1000 * MIB },
      loadedUsedBytes: 16_336 * MIB,
      loadedDevices: { '0': 11_240 * MIB, '1': 5096 * MIB },
      footprintCapBytes: 8192 * MIB,
    };
    // Беглец держит долю карты 0 (4096): след карты — оценка 8192, а не прочитанные 10240.
    const held = driftVerdict(memory(5096 * MIB, 1000 * MIB), marks, TOL);
    expect(held.leak).toBe(true);
    expect(held.text).toBe(
      'excess 4.00 GiB, load footprint 8.00 GiB (read 14.00 GiB, capped at the model estimate); device 0 excess 4.00 GiB, footprint 8.00 GiB; at least half the footprint',
    );
    expect(driftVerdict(memory(5095 * MIB, 1000 * MIB), marks, TOL).leak).toBe(false);
  });

  it('an excess within tolerance on every card and in total is no leak', () => {
    expect(driftVerdict(memory(2300 * MIB), P11, TOL).leak).toBe(false);
  });
});
