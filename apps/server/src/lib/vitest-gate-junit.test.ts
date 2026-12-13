import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';
import { JUnitReporter } from 'vitest/node';

import {
  gateJunitDir,
  gateJunitReporterClass,
  gateJunitReporters,
  reportName,
} from '../../../../tools/vitest-gate-junit.mjs';

/**
 * Отчёт ворот из прогона всего набора (tools/vitest-gate-junit.mjs). `run --stale` засчитывает
 * пару «отчёт + отпечаток дерева» без второго прогона, поэтому отпечаток не должен встать в пару с
 * отчётом, который до конца не дописан: прерванный прогон или отчёт, обрезанный новым стартом,
 * засчитал бы чужой вердикт.
 */
const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const TREE = 'a'.repeat(64);
type Template = (vars: { filepath: string }) => string;

function repo(withTestsBlock = true): string {
  const root = mkdtempSync(join(tmpdir(), 'gate-junit-'));
  roots.push(root);
  if (withTestsBlock) mkdirSync(join(root, '.agent', 'tests'), { recursive: true });
  return root;
}

/** `import.meta.url` конфига пакета `pkg` в репозитории `root`. */
function configUrl(root: string, pkg: string): string {
  return pathToFileURL(join(root, pkg, 'vitest.config.ts')).href;
}

/** Контекст vitest, которого JUnitReporter касается при пустом прогоне. */
function ctx(root: string) {
  return { config: { root }, logger: { log() {} } };
}

describe('gate JUnit report of a whole-suite run (tools/vitest-gate-junit.mjs)', () => {
  it('only a whole-suite run in a tree with the tests block gets the reporter; the switch turns it off', () => {
    const root = repo();
    const config = configUrl(root, 'apps/server');
    const base = { JUnitReporter, repo: root, env: {}, fingerprint: () => TREE };
    expect(gateJunitReporters(config, { ...base, wholeSuite: true })).toHaveLength(1);
    expect(gateJunitReporters(config, { ...base, wholeSuite: false })).toEqual([]);
    expect(
      gateJunitReporters(config, { ...base, wholeSuite: true, env: { AGENTDECK_GATE_JUNIT: '0' } }),
    ).toEqual([]);
    // CI: `.agent/` вне git — блока тестов там нет, и отчёт некому забрать.
    const ci = repo(false);
    expect(
      gateJunitReporters(configUrl(ci, 'apps/web'), { ...base, repo: ci, wholeSuite: true }),
    ).toEqual([]);
  });

  it('the report is named after the package path and lands where gate-junit.ts reads it', () => {
    const root = repo();
    expect(reportName(join(root, 'apps', 'server'), root)).toBe('apps-server');
    expect(reportName(join(root, 'packages', 'stub-model', '/'), root)).toBe('packages-stub-model');
    // Конфиг передаёт свой `import.meta.url` — имя отчёта берётся от папки конфига.
    const [reporter] = gateJunitReporters(configUrl(root, 'packages/keys'), {
      wholeSuite: true,
      JUnitReporter,
      repo: root,
      env: {},
      fingerprint: () => TREE,
    });
    expect(reporter?.treeFile).toBe(join(gateJunitDir(root), 'packages-keys.tree'));
  });

  it('classname is the path from the repository root, so a package suite case finds its tests', () => {
    const root = repo();
    const Reporter = gateJunitReporterClass(JUnitReporter);
    const reporter = new Reporter({ name: 'packages-keys', repo: root, fingerprint: () => TREE });
    const template = (reporter as unknown as { options: { classnameTemplate: Template } }).options
      .classnameTemplate;
    expect(template({ filepath: join(root, 'packages', 'keys', 'src', 'a.test.ts') })).toBe(
      'packages/keys/src/a.test.ts',
    );
  });

  it('a finished run leaves the report and, after it, the fingerprint taken at the start', async () => {
    const root = repo();
    let taken = 0;
    const Reporter = gateJunitReporterClass(JUnitReporter);
    const reporter = new Reporter({
      name: 'apps-web',
      repo: root,
      fingerprint: () => (taken++ === 0 ? TREE : 'b'.repeat(64)),
    });
    await reporter.onInit(ctx(root));
    await reporter.onTestRunEnd([], [], 'failed');
    expect(readFileSync(join(gateJunitDir(root), 'apps-web.xml'), 'utf8')).toContain('<testsuites');
    expect(readFileSync(reporter.treeFile, 'utf8').trim()).toBe(TREE);
    expect(taken).toBe(1);
  });

  it('an interrupted run leaves no fingerprint, and a new start drops the previous one', async () => {
    const root = repo();
    const Reporter = gateJunitReporterClass(JUnitReporter);
    const reporter = new Reporter({ name: 'apps-core', repo: root, fingerprint: () => TREE });
    mkdirSync(gateJunitDir(root), { recursive: true });
    writeFileSync(reporter.treeFile, `${'c'.repeat(64)}\n`);
    await reporter.onInit(ctx(root));
    // Отчёт уже обрезан новым стартом: прошлый отпечаток к нему больше не относится.
    expect(existsSync(reporter.treeFile)).toBe(false);
    await reporter.onTestRunEnd([], [], 'interrupted');
    expect(existsSync(reporter.treeFile)).toBe(false);
  });

  it('no fingerprint at the start — the report stays unpaired', async () => {
    const root = repo();
    const Reporter = gateJunitReporterClass(JUnitReporter);
    const reporter = new Reporter({ name: 'apps-core', repo: root, fingerprint: () => undefined });
    await reporter.onInit(ctx(root));
    await reporter.onTestRunEnd([], [], 'passed');
    expect(existsSync(join(gateJunitDir(root), 'apps-core.xml'))).toBe(true);
    expect(existsSync(reporter.treeFile)).toBe(false);
  });
});
