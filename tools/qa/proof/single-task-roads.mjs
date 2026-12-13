/**
 * Дороги прогона, что ставят ровно одну задачу: плечо судит журнал одной вошедшей задачи (`--local-own`),
 * а `--delegate` и `--force-handoff` ждут один журнал с делегатом (F-129). Отдельный модуль — чтобы
 * `local-own.mjs` и `delegation.mjs` не импортировали друг друга.
 */
export const SINGLE_TASK_ROADS = new Set(['launch', 'backend-launch']);
