import type { ReconMap } from '@agentdeck/contracts/core/lead';
import { describe, expect, it } from 'vitest';
import { classSignalsOf, RISK_PATH_RULES } from './signals.ts';

/** Правила риска по пути: что уходит в `risk` класса задачи. */

const mapOf = (...paths: string[]): ReconMap =>
  ({ files: paths.map((path) => ({ path })) }) as unknown as ReconMap;

const riskOf = (path: string): string[] =>
  classSignalsOf({ map: mapOf(path), registry: null, items: 1 }).risk;

describe('RISK_PATH_RULES deploy (F-251)', () => {
  it.each([
    'deploy/prod.yaml',
    'infra/deploy/values.yaml',
    'k8s/api.yaml',
    'ops/kubernetes/ingress.yaml',
    'docker-compose.yml',
    'stack/docker-compose.prod.yaml',
    'charts/helm/Chart.yaml',
    'svc/Dockerfile',
    'main.tf',
  ])('%s is a deployment definition', (path) => {
    expect(riskOf(path)).toContain('path:deploy');
  });

  it.each(['src/deployment-notes.md', 'src/index.ts', 'docs/k8s-intro.md', 'composer.yml'])(
    '%s is not',
    (path) => {
      expect(riskOf(path)).not.toContain('path:deploy');
    },
  );

  it('every rule names its globs and why', () => {
    for (const rule of RISK_PATH_RULES) {
      expect(rule.globs.length).toBeGreaterThan(0);
      expect(rule.why).not.toBe('');
    }
  });
});
