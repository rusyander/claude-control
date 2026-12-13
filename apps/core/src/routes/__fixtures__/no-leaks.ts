import { expect } from 'vitest';

/** Строка утечки для сообщения: `rid: причина` — дословно, как её записало освобождение. */
function leakLine(leak: unknown): string {
  if (typeof leak === 'object' && leak !== null && 'reason' in leak) {
    const { rid, reason } = leak as { rid?: unknown; reason?: unknown };
    return `${String(rid ?? '?')}: ${String(reason)}`;
  }
  return JSON.stringify(leak);
}

/**
 * Освобождение без утечек. Красное печатает каждую причину дословно: редкий «tree residual: pid N»
 * под нагрузкой иначе виден только как длина массива, и причину не восстановить по прогону.
 */
export function expectNoLeaks(leaks: readonly unknown[]): void {
  expect(leaks, `leaks:\n${leaks.map(leakLine).join('\n')}`).toEqual([]);
}
