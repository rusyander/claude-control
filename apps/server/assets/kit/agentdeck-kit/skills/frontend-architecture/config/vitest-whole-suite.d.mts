/** Types for vitest.config.ts and tests: the shared "is this a run of the whole suite?" answer. */
export type ParseCli = (argv: string[]) => { filter: readonly string[]; options: object };
export function isWholeSuite(args: readonly string[], parseCLI: ParseCli): boolean;
/** Dependency records for a whole-suite run only (see vitest-whole-suite.mjs). */
export function wholeSuiteExperimental(wholeSuite: boolean): { recordDependencies: boolean };
