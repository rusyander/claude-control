import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath, URL } from 'node:url';
import { panelHomeFile } from '../server/src/lib/brand.mjs';

const API_PORT = Number(process.env.API_PORT ?? 5178);

/**
 * Токен доступа к API. При включённом удалённом доступе сервер требует его от
 * ВСЕХ — иначе проверка не защищала бы ни от чего (Origin подделывает любой
 * не-браузерный клиент). Браузеру токен взять неоткуда, а прокси живёт на той же
 * машине и читает тот же файл, что и сервер, поэтому подставляет заголовок сам.
 * Кэш по времени изменения файла, а не по TTL: после «Сменить токен» сервер уже
 * ждёт новый, и с пятисекундным кэшем каждый клик в это окно получал 401.
 * `stat` на запрос стоит копейки, а окна не остаётся вовсе.
 */
const TOKEN_PATH = panelHomeFile('api-token');
let tokenCache = { value: '', mtimeMs: -1 };

function apiToken(): string {
  try {
    const { mtimeMs } = statSync(TOKEN_PATH);
    if (mtimeMs !== tokenCache.mtimeMs) {
      tokenCache = { value: readFileSync(TOKEN_PATH, 'utf8').trim(), mtimeMs };
    }
  } catch {
    // Файла нет или он недоступен — значит удалённый доступ не настраивали.
    tokenCache = { value: '', mtimeMs: -1 };
  }
  return tokenCache.value;
}

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@app': fileURLToPath(new URL('./src/app', import.meta.url)),
      '@pages': fileURLToPath(new URL('./src/pages', import.meta.url)),
      '@features': fileURLToPath(new URL('./src/features', import.meta.url)),
      '@entities': fileURLToPath(new URL('./src/entities', import.meta.url)),
      '@shared': fileURLToPath(new URL('./src/shared', import.meta.url)),
    },
  },
  server: {
    // Явный IPv4. По умолчанию Vite слушает localhost, а он на части систем
    // резолвится в ::1 — тогда адрес 127.0.0.1 не отвечает вовсе, и QA-скрипты
    // с инструментами, которые ходят по IPv4, до фронта не достучатся.
    host: '127.0.0.1',
    port: 8888,
    strictPort: true,
    // Вкладку браузера фронт сам не открывает: Vite делал это на каждом
    // перезапуске (сторож, правка конфига), и вкладки копились. Панель живёт в
    // окне приложения; VITE_OPEN=1 возвращает старое поведение.
    open: process.env.VITE_OPEN === '1',
    // Съёмка справки поднимает свой фронт над тем же деревом исходников, что и
    // стенд: любая чужая правка перезагружала страницу посреди сценария и
    // теряла его состояние (план, выбор). VITE_NO_RELOAD=1 снимает и слежение
    // за файлами, и HMR — фронт отдаёт код таким, каким он был при старте.
    ...(process.env.VITE_NO_RELOAD === '1' ? { hmr: false, watch: null } : {}),
    // Фронт и API живут на разных портах: проксируем, чтобы в коде были
    // относительные пути и не приходилось думать про CORS.
    proxy: {
      '/api': {
        target: `http://127.0.0.1:${API_PORT}`,
        changeOrigin: true,
        configure: (proxy) => {
          proxy.on('proxyReq', (proxyReq, req) => {
            const token = apiToken();
            if (token) proxyReq.setHeader('authorization', `Bearer ${token}`);
            // Порт клиента прокси: маршруты решений человека судят владельца ЭТОГО
            // конца (`human-only.ts`), а не сам прокси, — иначе процесс модели
            // ответил бы за человека через :8888. Заголовок ставится всегда и
            // поверх присланного: клиент его не выбирает.
            const port = req.socket.remotePort;
            if (port) proxyReq.setHeader('x-agentdeck-client-port', String(port));
            else proxyReq.removeHeader('x-agentdeck-client-port');
          });
        },
      },
    },
  },
  css: {
    preprocessorOptions: {
      scss: {
        // Токены доступны в каждом модуле без ручного импорта.
        additionalData: `@use '@shared/styles/tokens' as *;`,
      },
    },
  },
  build: {
    rolldownOptions: {
      experimental: {
        // С Rolldown 1.2 этот проход по умолчанию включён и переносит в стартовый чанк модули,
        // общие для всех импортёров ленивого раздела: стартовая загрузка росла с 228 до 389 кБ
        // gzip (тесты, markdown-it, контракты ядра). Выключен — разделы снова грузятся лениво,
        // стартовый чанк тот же, что был на Rolldown 1.1.
        chunkOptimization: { avoidRedundantChunkLoads: false },
      },
    },
  },
});
