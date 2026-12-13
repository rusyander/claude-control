import i18n from 'i18next';
import { vi } from 'vitest';

/**
 * Граница между файлами проекта `shared` (без изоляции модулей, см. tools/vitest-isolation.mjs):
 * исполняется перед каждым файлом и возвращает то общее состояние, которое предыдущий файл мог
 * оставить в живом потоке, — каждый файл стартует так же, как стартовал бы в свежем.
 */
vi.unstubAllGlobals();
vi.unstubAllEnvs();
vi.useRealTimers();
vi.restoreAllMocks();

// Язык панели по умолчанию — русский (`lng: 'ru'` в instance.ts); 89 файлов переключают его в
// beforeAll и не возвращают. Пакет i18next — один экземпляр на поток, свой модуль не грузим:
// файлу без переводов он не нужен.
if (i18n.isInitialized && i18n.language !== 'ru') await i18n.changeLanguage('ru');
