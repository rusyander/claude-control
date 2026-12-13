/** Типы для теста `pnpm test:since` (tools/test-since.mjs). */
export type Step = { dir: string; action: 'run' | 'skip' | 'refuse' | 'unknown' };
export function workspacePackages(root: string): string[];
export function hasRecords(packageDir: string): boolean;
export function plan(root: string, names: readonly string[]): Step[];
export function splitArgs(argv: readonly string[]): { names: string[]; extra: string[] };
export function main(
  argv: readonly string[],
  deps?: {
    root?: string;
    run?: (root: string, dir: string, extra: string[]) => number;
    log?: (line: string) => void;
  },
): number;
