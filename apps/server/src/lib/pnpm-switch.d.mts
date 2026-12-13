/** Типы для `pnpm-switch.mjs` — сам файл без типов: его читает `tools/doctor.mjs` голым Node. */
export function pnpmPinOf(packageManager: unknown): string | undefined;
export function pnpmSwitchVerdict(
  globalVersion: string | undefined,
  pin: string,
): {
  status: 'ok' | 'warn' | 'fail';
  title: string;
  detail?: string;
};
