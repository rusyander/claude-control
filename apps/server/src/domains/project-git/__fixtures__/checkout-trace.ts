import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { vi } from 'vitest';
import { CHECKOUT_WORKERS_ENV } from '../exec/parallel-checkout.ts';

/**
 * След настоящего git для проверки параллельной выкладки копии: trace2 называет каждый
 * запущенный процесс `git checkout--worker`. Глобальный и системный конфиг git отрезаны —
 * решает только ключ панели, а не `checkout.workers` из конфига машины.
 */

/** Окружение процесса теста под след в `root`; `workers` пусто — умолчание панели. */
export function traceCheckout(root: string, name: string, workers = ''): string {
  const trace = join(root, `trace-${name}.json`);
  const emptyConfig = join(root, 'empty.gitconfig');
  writeFileSync(emptyConfig, '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', emptyConfig);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('GIT_TRACE2_EVENT', trace);
  vi.stubEnv(CHECKOUT_WORKERS_ENV, workers);
  return trace;
}

/** Число запусков `git checkout--worker` в следе (нет файла — git не запускался: 0). */
export function checkoutWorkersIn(trace: string): number {
  let text: string;
  try {
    text = readFileSync(trace, 'utf8');
  } catch {
    return 0;
  }
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { event?: string; argv?: string[] })
    .filter((row) => row.event === 'child_start' && row.argv?.includes('checkout--worker')).length;
}
