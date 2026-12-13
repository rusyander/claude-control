import { join } from 'node:path';
import type { ReadLayer } from '../adapter.types.ts';
import { claudeGlobalConfigFiles } from './trust.ts';
import { claudeConfigDir } from './user-layer.ts';

/**
 * Что модель Claude Code читает в слое человека (F-87): каталоги навыков, правил, агентов, команд
 * и плагинов в каталоге конфигурации — ссылки навыков открываются оттуда. Учётные данные —
 * `.credentials.json` (токен входа), `settings.json` (ключи в `env`) и глобальный конфиг CLI
 * (`.claude.json` / старый `.config.json`: `primaryApiKey`, `env` серверов MCP). Имена — здесь (P108).
 */

const LAYER_DIRS = ['skills', 'rules', 'agents', 'commands', 'plugins'] as const;
const CREDENTIALS = ['.credentials.json', 'settings.json'] as const;

export function claudeReadLayer(pin: Record<string, string>): ReadLayer {
  const config = claudeConfigDir(pin);
  const global = claudeGlobalConfigFiles(pin);
  return {
    dirs: LAYER_DIRS.map((name) => join(config, name)),
    credentials: [...CREDENTIALS.map((name) => join(config, name)), global.main, global.legacy],
    // Сам CLI пишет глобальный конфиг на каждом запуске, обновляет токен входа, ведёт каталог
    // плагинов (кэш, магазины, данные плагинов) и зеркалит навыки аккаунта в `skills/synced`
    // (`manifest.json`, `.last-complete-round` на старте сеанса; живой прогон 12.12 вставал на
    // `protected-root`) — это не эффект шага. Свои навыки человека в `skills/` остаются под защитой.
    volatile: [
      global.main,
      join(config, '.credentials.json'),
      join(config, 'plugins'),
      join(config, 'skills', 'synced'),
    ],
    // Но зеркало не слепое пятно (F-05): каталог навыка, которого нет в `manifest.json` своей корзины
    // (`synced/<аккаунт>_<организация>/<skillId>/`, метка корзины `.bucket-<корзина>`), — находка.
    syncedSkills: {
      root: join(config, 'skills', 'synced'),
      manifest: 'manifest.json',
      marker: '.bucket-',
    },
    // Выбор модели и усилия в интерфейсе Claude Code пишет эти ключи в `settings.json` посреди шага
    // (23.11: смена `effortLevel` останавливала три задачи); `env`, разрешения и хуки остаются
    // под защитой.
    uiKeys: [
      { file: join(config, 'settings.json'), keys: ['model', 'effortLevel', 'modelSettings'] },
    ],
    transcripts: join(config, 'projects'),
    // Длинный вывод инструмента CLI кладёт в `tool-results/` разговора и велит прочитать файл:
    // без этого судья отказывал `outside-copy` почти в каждом большом прогоне (этап 13, 25.11).
    spill: { store: join(config, 'projects'), dir: 'tool-results' },
  };
}
