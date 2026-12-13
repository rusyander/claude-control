/** Типы для `node-floor.mjs` — сам файл без типов: его читает `tools/doctor.mjs` голым Node. */
export const NODE_FLOOR: string;
export function nodeVersionVerdict(version: string): {
  status: 'ok' | 'warn' | 'fail';
  detail?: string;
};
