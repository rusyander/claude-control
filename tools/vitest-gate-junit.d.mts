/** Типы для vitest.config.ts и тестов: отчёт ворот блока тестов из прогона всего набора. */
type Fingerprint = (project: string) => string | undefined;
type ReporterOptions = { name: string; repo?: string; fingerprint?: Fingerprint };
interface GateReporter {
  treeFile: string;
  tree: string | undefined;
  onInit(ctx: unknown): Promise<void>;
  onTestRunEnd(
    testModules: readonly unknown[],
    unhandledErrors: readonly unknown[],
    reason: 'passed' | 'failed' | 'interrupted',
  ): Promise<void>;
}

export function gateJunitDir(repo?: string): string;
export function reportName(pkgRoot: string, repo?: string): string;
export function treeFingerprint(project?: string): string | undefined;
// JUnitReporter — класс из `vitest/node` пакета; тип конструктора здесь не повторяется.
export function gateJunitReporterClass(
  JUnitReporter: abstract new (...args: never[]) => object,
): new (options: ReporterOptions) => GateReporter;
export function gateJunitReporters(
  configUrl: string,
  options: {
    wholeSuite: boolean;
    JUnitReporter: abstract new (...args: never[]) => object;
    repo?: string;
    env?: Record<string, string | undefined>;
    fingerprint?: Fingerprint;
  },
): GateReporter[];
