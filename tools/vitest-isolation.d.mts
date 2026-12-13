/** Типы для vitest.config.ts и тестов: какие файлы теста гнать с изоляцией модулей. */
export const MODULE_REGISTRY_CALLS: RegExp;
export function sharedModulesAllowed(env?: Record<string, string | undefined>): boolean;
export function filesNeedingIsolation(root: string, dir?: string): string[];
