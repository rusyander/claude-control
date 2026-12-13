/**
 * Нижняя граница Node для проекта — её читает `tools/doctor.mjs` голым Node, поэтому `.mjs`.
 *
 * Две границы, и выше из них — общая: сервер исполняет TypeScript через
 * `--experimental-strip-types` (с 22.6), а тесты гоняет vitest 5, которому нужен
 * `^22.12 || ^24 || >=26`. На 22.6–22.11 панель поднимется, но `pnpm test` и предкоммитная проверка
 * не запустятся. Нечётные 23 и 25 vitest не поддерживает, а панель на них работает — это
 * предупреждение, а не отказ.
 */
export const NODE_FLOOR = '22.12';

const INSTALL = 'Поставьте через nvm (в проекте есть .nvmrc).';

export function nodeVersionVerdict(version) {
  const [major, minor] = String(version).replace(/^v/, '').split('.').map(Number);
  if (!Number.isInteger(major) || !Number.isInteger(minor)) {
    return {
      status: 'fail',
      detail: `Не удалось разобрать версию «${version}». Нужен ${NODE_FLOOR} или новее. ${INSTALL}`,
    };
  }
  if (major < 22 || (major === 22 && minor < 6)) {
    return {
      status: 'fail',
      detail: `Нужен ${NODE_FLOOR} или новее: ниже 22.6 сервер не стартует (--experimental-strip-types), ниже ${NODE_FLOOR} не запускаются тесты (vitest 5). ${INSTALL}`,
    };
  }
  if (major === 22 && minor < 12) {
    return {
      status: 'fail',
      detail: `Нужен ${NODE_FLOOR} или новее: панель на этой версии стартует, но тесты и предкоммитная проверка (vitest 5) — нет. ${INSTALL}`,
    };
  }
  if (major === 23 || major === 25) {
    return {
      status: 'warn',
      detail: `Нечётная ветка Node ${major}: панель работает, но тесты (vitest 5) её не поддерживают — для них нужен 22.12+, 24 или 26+.`,
    };
  }
  return { status: 'ok' };
}
