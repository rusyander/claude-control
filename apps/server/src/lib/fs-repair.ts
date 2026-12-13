/**
 * Починка `fs.rmSync` в процессе сервера (`@agentdeck/fs-repair`): Node 23.0–24.13 на Windows
 * молча не удаляет путь с нелатинской буквой — у человека с кириллицей в профиле или пути проекта
 * оставались бы временные файлы, pid-файлы и файлы моделей. Одна проба на старте; обёртка — только на
 * сломанном Node.
 *
 * Побочный импорт, ПЕРВЫЙ в каждой `.ts`-точке входа процесса сервера (`index.ts`,
 * `domains/global-layer/run-side.ts`, рабочие потоки `domains/analytics/scanner/{memo,scan}-worker.ts` —
 * у потока свои модули) и в setupFiles vitest; `.mjs`-точки (`lib/dev-watch.mjs`,
 * `domains/mobile-apk/apk-build-runner.mjs`) идут без strip-types и берут пакет напрямую.
 * Список сторожит `fs-repair.entries.test.ts`.
 */
import '@agentdeck/fs-repair/install';
