/** Типы для vitest.config.ts и тестов: общий ответ «это прогон всего набора?». */
export type ParseCli = (argv: string[]) => { filter: readonly string[]; options: object };
export function isWholeSuite(args: readonly string[], parseCLI: ParseCli): boolean;
/** Записи зависимостей только у прогона всего набора (см. vitest-whole-suite.mjs). */
export function wholeSuiteExperimental(wholeSuite: boolean): { recordDependencies: boolean };
