import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { isValidElement } from 'react';
import type { ConfigView } from '@agentdeck/contracts/core/config';
import type { LeadSettingsPatch } from '@agentdeck/contracts/core/lead';
import { i18n } from '@shared/config/i18n';
import type { DelegatePresence } from '../../model/delegationGrants';
import { fusionWith } from '../../model/fusionPlanners';
import { FusionSwitch } from './FusionSwitch';

/**
 * Слияние планов (этап 18, P229) настоящей разметкой: выключено по умолчанию, без строк; включение
 * пишет `lead.fusion` целиком; строки планировщиков — CLI и маршруты делегирования, галочка пишет
 * планировщика без модели в конец списка; больше трёх не поставить; CLI нет в PATH — новую галочку
 * не поставить.
 */

const VIEW: ConfigView = { doc: {}, digest: 'd'.repeat(64), drift: null, issues: [] };

const props = (patch: LeadSettingsPatch, seen: LeadSettingsPatch[] = []) => ({
  fusion: fusionWith(VIEW, '', patch),
  patch,
  disabled: false,
  t: i18n.t,
  onPatch: (next: LeadSettingsPatch) => seen.push(next),
});

const html = (patch: LeadSettingsPatch, presence?: DelegatePresence) =>
  renderToStaticMarkup(<FusionSwitch {...props(patch)} presence={presence} />);

function inputs(patch: LeadSettingsPatch, seen: LeadSettingsPatch[]) {
  const all: React.ReactElement<Record<string, unknown>>[] = [];
  const walk = (node: React.ReactNode): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!isValidElement<Record<string, unknown>>(node)) return;
    if (node.type === 'input') all.push(node);
    walk(node.props.children as React.ReactNode);
  };
  walk(FusionSwitch(props(patch, seen)));
  return all;
}

function click(
  patch: LeadSettingsPatch,
  marker: string,
  value: string | true,
  checked: boolean,
): LeadSettingsPatch {
  const seen: LeadSettingsPatch[] = [];
  const input = inputs(patch, seen).find((e) => e.props[marker] === value);
  (input?.props.onChange as (e: { target: { checked: boolean } }) => void)({ target: { checked } });
  return seen[0]!;
}

const ON: LeadSettingsPatch = { fusion: { enabled: true, planners: [] } };

describe('stage 18 P229 panel: fusion switch', () => {
  it('off by default: switch unticked, no planner rows', () => {
    const out = html({});
    expect(out).toContain('data-lead-fusion-on="false"');
    expect(out).not.toContain('data-lead-fusion-planners');
    expect(out).toContain(i18n.t('coreLaunch.lead.fusion.legend'));
  });

  it('ticking the switch writes lead.fusion whole', () => {
    expect(click({}, 'data-lead-fusion-switch', true, true)).toEqual(ON);
  });

  it('on: three rows, none picked is named; a tick appends a model-less planner', () => {
    const out = html(ON);
    expect(out).toContain('data-lead-fusion-none');
    for (const id of ['claude-own', 'qwen-own', 'qwen-login'])
      expect(out).toContain(`data-lead-fusion-row="${id}"`);
    const one = click(ON, 'data-lead-fusion-planner', 'qwen-login', true);
    expect(one.fusion).toEqual({ enabled: true, planners: [{ adapter: 'qwen' }] });
    const two = click(one, 'data-lead-fusion-planner', 'qwen-own', true);
    expect(two.fusion?.planners).toEqual([
      { adapter: 'qwen' },
      { adapter: 'qwen', route: 'local:own' },
    ]);
    expect(click(two, 'data-lead-fusion-planner', 'qwen-login', false).fusion?.planners).toEqual([
      { adapter: 'qwen', route: 'local:own' },
    ]);
  });

  it('three planners: the cap is named and a fourth cannot be ticked; a CLI not in PATH closes its row', () => {
    const full: LeadSettingsPatch = {
      fusion: {
        enabled: true,
        planners: [{ adapter: 'qwen' }, { adapter: 'codex' }, { adapter: 'gemini' }],
      },
    };
    const out = html(full);
    expect(out).toContain('data-lead-fusion-full');
    expect(out).toContain('data-lead-fusion-foreign');
    const own = inputs(full, []).find((e) => e.props['data-lead-fusion-planner'] === 'claude-own');
    expect(own?.props.disabled).toBe(true);
    const missing = html(ON, { installed: ['claude'] });
    expect(missing).toContain('data-lead-fusion-missing');
    const qwen = renderToStaticMarkup(
      <FusionSwitch {...props(ON)} presence={{ installed: ['claude'] }} />,
    ).match(/<input[^>]*data-lead-fusion-planner="qwen-own"[^>]*>/)?.[0];
    expect(qwen).toContain('disabled');
  });

  it('in a full list a picked row can still be unticked, and the untick writes the list without it', () => {
    const full: LeadSettingsPatch = {
      fusion: {
        enabled: true,
        planners: [
          { adapter: 'qwen' },
          { adapter: 'qwen', route: 'local:own' },
          { adapter: 'codex' },
        ],
      },
    };
    const login = inputs(full, []).find(
      (e) => e.props['data-lead-fusion-planner'] === 'qwen-login',
    );
    expect(login?.props.disabled).toBe(false);
    expect(click(full, 'data-lead-fusion-planner', 'qwen-login', false).fusion?.planners).toEqual([
      { adapter: 'qwen', route: 'local:own' },
      { adapter: 'codex' },
    ]);
  });

  it('a closed row names its cause through aria-describedby, and the id points at a caption on the page', () => {
    const out = html(ON, { installed: ['claude'] });
    const qwen = out.match(/<input[^>]*data-lead-fusion-planner="qwen-own"[^>]*>/)?.[0] ?? '';
    const id = qwen.match(/aria-describedby="([^"]*)"/)?.[1] ?? '';
    expect(id).toContain('lead-fusion-qwen-own-missing');
    for (const one of id.split(' ')) expect(out).toContain(`id="${one}"`);
  });

  it('the own login of the default provider is named: it takes a slot and gives no candidate', () => {
    const own: LeadSettingsPatch = {
      fusion: { enabled: true, planners: [{ adapter: 'claude' }] },
    };
    const claudeD = { defaultAdapter: { id: 'claude' } };
    expect(html(own, claudeD)).toContain('data-lead-fusion-ignored');
    expect(html(ON, claudeD)).not.toContain('data-lead-fusion-ignored');
  });

  it('D is the CLI the core names (F-377): Qwen Code as D skips its login at any model, Claude becomes a candidate', () => {
    const qwenD = { defaultAdapter: { id: 'qwen' } };
    const planners = (list: { adapter: string; model?: string }[]): LeadSettingsPatch => ({
      fusion: { enabled: true, planners: list },
    });
    expect(html(planners([{ adapter: 'qwen' }]), qwenD)).toContain('data-lead-fusion-ignored');
    // Ядро пропускает планировщика на входе D при любой модели (пул сверяет CLI и вид входа).
    expect(html(planners([{ adapter: 'qwen', model: 'qwen3-coder' }]), qwenD)).toContain(
      'data-lead-fusion-ignored',
    );
    expect(html(planners([{ adapter: 'claude' }]), qwenD)).not.toContain(
      'data-lead-fusion-ignored',
    );
    // Строка входа Qwen Code — вход D: помечена, новую галочку не поставить.
    const out = html(ON, qwenD);
    expect(out).toContain('data-lead-fusion-default-login');
    expect(out.match(/<input[^>]*data-lead-fusion-planner="qwen-login"[^>]*>/)?.[0]).toContain(
      'disabled',
    );
    // Ядро D не назвало — пропуск не утверждается, даже для входа Claude.
    expect(html(planners([{ adapter: 'claude' }]), { defaultAdapter: null })).not.toContain(
      'data-lead-fusion-ignored',
    );
  });

  it('F-113 a planner on a paid route or another CLI login is named: the core will not take it', () => {
    const known: DelegatePresence = {
      installed: ['claude', 'qwen'],
      routes: ['cli-login:claude', 'cli-login:qwen', 'gateway:corp'],
      defaultAdapter: { id: 'claude' },
    };
    const planners = (list: { adapter: string; route?: string }[]): LeadSettingsPatch => ({
      fusion: { enabled: true, planners: list },
    });
    const paid = html(planners([{ adapter: 'claude', route: 'gateway:corp' }]), known);
    expect(paid).toContain('data-lead-fusion-dropped');
    expect(paid).toContain('платный маршрут');
    expect(html(planners([{ adapter: 'claude', route: 'cli-login:qwen' }]), known)).toContain(
      'вход другого CLI',
    );
    expect(html(planners([{ adapter: 'qwen' }]), known)).not.toContain('data-lead-fusion-dropped');
    expect(
      html(planners([{ adapter: 'claude', route: 'gateway:corp' }]), { routes: null }),
    ).not.toContain('data-lead-fusion-dropped');
  });
});
