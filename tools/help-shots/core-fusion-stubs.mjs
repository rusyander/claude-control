/**
 * Подменные ответы для кадров справки «Ядро задач» о слиянии планов (этап 18, P229): выключатель и
 * строки планировщиков в «Подробно» настроек ведения, строка «Слияние планов» оценки до плана и
 * вердикт судьи в повторе оценки после плана.
 *
 * Зачем подмена. У стенда съёмки нет ни Qwen Code в PATH, ни маршрута входа Qwen, поэтому строки
 * планировщиков честно закрылись бы пометками «CLI не найден». Подменяются ТОЛЬКО ответы чтений
 * (`GET /api/providers/detect`, `GET /v1/routes` через панель, `POST /api/core/estimate`); числа,
 * имена и причины судьи выдуманы — репозиторий справки публичный. Форма ответов — та же, что у
 * настоящих (`packages/contracts/src/{provider-detect,core/routes,core/estimate}.ts`).
 */

import { ROUTES, rowOf } from './core-delegation-stubs.mjs';

const provider = (id, name, cliInstalled) => ({
  id,
  name,
  status: id === 'claude' ? 'verified' : 'experimental',
  cliCommand: id,
  cliInstalled,
  configPresent: cliInstalled,
  configPaths: [],
});

/** Ответ `GET /api/providers/detect`: Claude и Qwen Code в PATH, остальные — нет. */
export const DETECT = {
  active: 'claude',
  providers: [
    provider('claude', 'Claude Code', true),
    provider('qwen', 'Qwen Code', true),
    provider('codex', 'Codex (OpenAI)', false),
  ],
};

/** Маршруты стенда плюс вход Qwen: без него строка «Qwen Code · свой вход» закрыта пометкой. */
export const ROUTES_WITH_QWEN_LOGIN = {
  ...ROUTES,
  routes: [...ROUTES.routes, rowOf('cli-login:qwen', 'cli-login', [])],
};

/** Причины судьи на языке задачи: их пишет модель, поэтому текст идёт на языке её работы. */
const REASONS = {
  ru: [
    'C1 режет миграцию по пакетам, у C2 строже перечень проверок — берутся оба',
    'пути кусков C1 и C2 не пересекаются, общий интерфейс остаётся в куске C1',
  ],
  en: [
    'C1 cuts the migration by package and C2 has the stricter check list, so both are taken',
    'the paths of the C1 and C2 pieces do not overlap, the shared interface stays in a C1 piece',
  ],
};

/**
 * Ведение оценки со слиянием: класс L, два планировщика, цена по истории (один локальный — без
 * расхода окна, один по входу CLI — с оценкой токенов). `verdict` — повтор после плана.
 */
export function leadWithFusion(lead, lang, verdict) {
  return {
    profile: 'balanced',
    parallelism: 4,
    warnings: [],
    sessionWaitMs: null,
    ...lead,
    class: 'L',
    fusion: {
      enabled: true,
      planners: ['claude/local:own/*', 'qwen/cli-login:qwen/*'],
      slots: 2,
      classes: ['L', 'XL'],
      cost: {
        sessions: 2,
        tokens: 38_000,
        unpriced: [],
        offline: ['claude/local:own/*'],
        minutesMax: 40,
      },
      ...(verdict
        ? {
            verdict: {
              verdict: 'merge',
              picked: null,
              from: ['C1', 'C2'],
              reasons: REASONS[lang === 'en' ? 'en' : 'ru'],
            },
          }
        : {}),
    },
  };
}

/** Ответ `GET /api/providers/detect` для кадра ролей делегирования: Qwen Code нет в PATH, Claude есть. */
export const DETECT_WITHOUT_QWEN = {
  active: 'claude',
  providers: [
    provider('claude', 'Claude Code', true),
    provider('qwen', 'Qwen Code', false),
    provider('codex', 'Codex (OpenAI)', false),
  ],
};
