/**
 * Побочный импорт: поставить починку `fs.rmSync` в этот процесс (см. `rm-sync.mjs`). Стоит
 * ПЕРВЫМ импортом каждой точки входа процесса сервера и ядра и в setupFiles vitest: модули,
 * загруженные раньше, могли бы забрать исходный `rmSync` себе в переменную.
 */
import { installRmSyncRepair } from './rm-sync.mjs';

installRmSyncRepair();
