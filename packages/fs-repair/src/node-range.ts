/**
 * Известные диапазоны поломки — только для тестов: рабочий путь версию не читает, решает проба.
 * Windows 23.0.0–24.13.0 — путь с нелатинской буквой не удаляется (nodejs/node#56049,
 * исправлено в 24.13.1/24.14.0); 22 LTS исправен. Остальное — `unknown`, там верит пробе.
 */
export function nodeExpectation(
  version: string,
  platform: NodeJS.Platform,
): 'healthy' | 'broken' | 'unknown' {
  const [major = 0, minor = 0, patch = 0] = version.replace(/^v/, '').split('.').map(Number);
  if (major <= 22) return 'healthy';
  if (platform !== 'win32') return 'unknown';
  if (major === 23) return 'broken';
  if (major === 24 && (minor < 13 || (minor === 13 && patch === 0))) return 'broken';
  return 'unknown';
}
