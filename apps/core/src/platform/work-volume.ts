import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Fact } from '@agentdeck/contracts/core/facts';
import { reasonOf } from './os-kind.ts';
import { powershellExe, runTool, type ToolRun } from './run-tool.ts';

/**
 * Здоровье рабочего тома (настройка ядра `workVolume`): что за том под корнем, сколько на нём
 * места и можно ли писать в корень. Только Windows: выигрыш Dev Drive — режим производительности
 * Defender и ReFS, в Linux и macOS настройки нет, и решения тома (`bootstrap/work-volume/state.ts`)
 * там замер не зовут. Права администратора не нужны: `Get-Volume` по букве диска (`fs.statfs` на
 * Windows тип ФС не отдаёт, `fsutil devdrv` без прав отказывает) плюс проба записи. Доверие Dev Drive
 * без прав не читается и здесь не судится.
 */

export interface VolumeFacts {
  /** Тип ФС (`ReFS`, `NTFS`, …). */
  fs: string;
  label: string;
  freeBytes: number;
  sizeBytes: number;
  /** `Healthy` или то, что сказала ОС. */
  health: string;
}

export interface VolumeIo {
  run(file: string, args: readonly string[]): Promise<ToolRun>;
  /** Корень создан (если не было) и в него пишется; бросает с причиной. */
  probeWrite(root: string): void;
}

export const realVolumeIo: VolumeIo = {
  run: (file, args) => runTool(file, args, { timeoutMs: 15_000 }),
  probeWrite(root) {
    mkdirSync(root, { recursive: true });
    const probe = join(root, `.agentdeck-probe-${process.pid}-${Date.now().toString(36)}`);
    writeFileSync(probe, 'probe');
    rmSync(probe, { force: true });
  },
};

const HEALTH_NAMES = ['Healthy', 'Warning', 'Unhealthy', 'Unknown'];

/** Разбор `Get-Volume … | ConvertTo-Json -Compress`; перечисления PowerShell 5 — числами. */
export function parseGetVolume(stdout: string): VolumeFacts | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout.trim());
  } catch {
    return undefined;
  }
  const one = Array.isArray(raw) ? raw[0] : raw;
  if (!one || typeof one !== 'object') return undefined;
  const v = one as Record<string, unknown>;
  const free = Number(v.SizeRemaining);
  const size = Number(v.Size);
  if (!Number.isFinite(free) || !Number.isFinite(size) || size <= 0) return undefined;
  const health =
    typeof v.HealthStatus === 'number'
      ? (HEALTH_NAMES[v.HealthStatus] ?? String(v.HealthStatus))
      : String(v.HealthStatus ?? 'Unknown');
  return {
    fs: String(v.FileSystemType ?? v.FileSystem ?? ''),
    label: String(v.FileSystemLabel ?? ''),
    freeBytes: free,
    sizeBytes: size,
    health,
  };
}

async function windowsVolume(root: string, io: VolumeIo): Promise<Fact<VolumeFacts>> {
  const letter = /^([A-Za-z]):/.exec(root)?.[1];
  if (!letter) return { unknown: `root ${root} is not on a drive letter` };
  // Буква проверена регулярным выражением: в команду не попадает ничего, кроме [A-Za-z].
  const script =
    `Get-Volume -DriveLetter ${letter.toUpperCase()} -ErrorAction Stop | ` +
    'Select-Object FileSystemType,FileSystemLabel,SizeRemaining,Size,HealthStatus | ' +
    'ConvertTo-Json -Compress';
  const got = await io.run(powershellExe(), ['-NoProfile', '-NonInteractive', '-Command', script]);
  // Нет тома с такой буквой — `Get-Volume` выходит с 1 (ошибка командлета) или молчит.
  if (!got.ok) {
    if (got.code === 1) return { absent: true };
    return { unknown: `Get-Volume ${letter.toUpperCase()}: ${got.reason}` };
  }
  if (!got.stdout.trim()) return { absent: true };
  const facts = parseGetVolume(got.stdout);
  return facts ? { value: facts } : { unknown: `Get-Volume ${letter}: unparsed output` };
}

/** Замер тома под корнем (Windows); корень не на букве диска — `unknown`, без пробы записи. */
export async function volumeHealth(
  root: string,
  io: VolumeIo = realVolumeIo,
): Promise<Fact<VolumeFacts>> {
  const volume = await windowsVolume(root, io);
  if (!('value' in volume)) return volume;
  try {
    io.probeWrite(root);
  } catch (error) {
    return { unknown: `root ${root} is not writable: ${reasonOf(error)}` };
  }
  return volume;
}

/** Решение по фактам тома: годен — да, иначе причина для заметки отката. */
export function volumeVerdict(
  fact: Fact<VolumeFacts>,
  root: string,
  minFreeBytes: number,
): { ok: true; facts: VolumeFacts } | { ok: false; reason: string } {
  if ('unknown' in fact) return { ok: false, reason: fact.unknown };
  if ('absent' in fact) return { ok: false, reason: `no volume under ${root}` };
  const v = fact.value;
  if (v.health !== 'Healthy') return { ok: false, reason: `volume health ${v.health}` };
  if (v.freeBytes < minFreeBytes)
    return { ok: false, reason: `volume free ${v.freeBytes} bytes below ${minFreeBytes}` };
  return { ok: true, facts: v };
}
