/**
 * Типы для `rm-sync.mjs` — код пакета остаётся `.mjs` без сборки (его грузит и голый `node`),
 * а сервер, ядро и тесты видят API через это объявление.
 */
import type { RmOptions } from 'node:fs';

/** Что проба нашла: путь с нелатинской буквой остался / ссылка на каталог не снялась. */
export type RmSyncFault = 'non-ascii' | 'dir-link';

export interface RmSyncProbe {
  /** `unknown` — пробу не удалось провести (temp недоступен); обёртка не ставится. */
  state: 'healthy' | 'broken' | 'unknown';
  /** `process.version` процесса, где шла проба. */
  node: string;
  faults: RmSyncFault[];
  reason?: string;
}

export interface RmSyncVerdict extends RmSyncProbe {
  /** `fs.rmSync` этого процесса заменён обёрткой. */
  patched: boolean;
}

export type RmSyncFn = (path: string | Buffer | URL, options?: RmOptions) => void;

export declare const PROBE_PREFIX: 'agentdeck-rm-probe-';
export declare const REPAIRED: unique symbol;

export declare function removePath(path: string | Buffer | URL, options?: RmOptions): void;

export declare function repairRmSync(original: RmSyncFn): RmSyncFn;

export declare function probeRmSync(options?: {
  rmSync?: RmSyncFn;
  tmp?: string;
  platform?: NodeJS.Platform;
}): RmSyncProbe;

export declare function applyRmSyncRepair(
  target: { rmSync: RmSyncFn },
  probe: RmSyncProbe,
  sync?: () => void,
): Readonly<RmSyncVerdict>;

export declare function installRmSyncRepair(): Readonly<RmSyncVerdict>;

export declare function rmSyncVerdict(): Readonly<RmSyncVerdict> | undefined;
