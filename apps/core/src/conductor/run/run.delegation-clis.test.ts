import { codexRunFacts } from '@agentdeck/providers/codex';
import { geminiRunFacts } from '@agentdeck/providers/gemini';
import { gooseRunFacts } from '@agentdeck/providers/goose';
import { kimiRunFacts } from '@agentdeck/providers/kimi';
import { capabilityFactsOf } from '@agentdeck/providers/ladder';
import { opencodeRunFacts } from '@agentdeck/providers/opencode';
import { afterEach, describe, expect, it } from 'vitest';
import { createCodexAdapter } from '../../adapters/codex/codex.ts';
import { createGeminiAdapter } from '../../adapters/gemini/gemini.ts';
import { createGooseAdapter } from '../../adapters/goose/goose.ts';
import { createKimiAdapter } from '../../adapters/kimi/kimi.ts';
import { createOpencodeAdapter } from '../../adapters/opencode/opencode.ts';
import { capabilitiesOf } from '../../bootstrap/economy-wiring/capabilities.ts';
import { compatAdapterOf } from '../../bootstrap/session-road/compat-gate.ts';
import { capabilityOn } from '../../economy/tier-delegate.ts';
import type { AllowedRoute } from '../../economy/tier.types.ts';
import { compat } from '../../routes/compat/compat.ts';
import { OWN_CAPS } from '../../routes/local/own/route/types.ts';
import { LOGIN_ID, compatDelegation } from './__fixtures__/delegation-compat.ts';
import {
  DELEGATE_MODEL,
  delegateRows,
  runDelegation,
  spentByRoute,
  tierRows,
  type DelegateCli,
  type DelegationRun,
} from './__fixtures__/delegation-stand.ts';

/**
 * Пять CLI как делегат (этап 18, P4, P230) — одна таблица вместо пяти копий файла. Класс модели
 * CLI по умолчанию — факт поставщика (`defaultCapability`), переходник отдаёт его суду; на цикле
 * дирижёра суд делегирования читает класс настоящего переходника. Своя модель просит CLI знать
 * окно и сроки (`limitsToTell`), а у этих CLI канала пределов нет — суд `compat` отказывает
 * `window_untellable`, и сеанс на своей модели не стартует, сквозного прогона на ней нет. Сквозной
 * прогон «делегат прошёл ступени» идёт на маршруте вендора (`cli-login:<cli>`, S4); у Codex на
 * стенде нет диалекта входа, поэтому S4 у него — не строка таблицы.
 */

let run: DelegationRun | null = null;
afterEach(async () => {
  await run?.stub.close();
  run = null;
});

const LOCAL_ID = 'local:own';
const D_LABEL = 'cli-login:claude-login';

type Capability = 'light' | 'standard' | 'strong' | 'frontier';

interface CliRow {
  readonly cli: Exclude<DelegateCli, 'claude'>;
  readonly title: string;
  readonly create: () => ReturnType<typeof createCodexAdapter>;
  readonly facts: Parameters<typeof capabilityFactsOf>[0];
  /** Класс модели CLI по умолчанию — факт поставщика. */
  readonly defaultCapability: Capability;
  /** S4: ожидаемый диалект запроса делегата; `null` — не утверждаем; нет `s4` — строки S4 нет. */
  readonly s4: {
    readonly dialect: string | null;
    readonly routeCapabilities?: Record<string, Record<string, Capability>>;
  } | null;
}

const ROWS: readonly CliRow[] = [
  {
    cli: 'codex',
    title: 'Codex',
    create: createCodexAdapter,
    facts: codexRunFacts,
    defaultCapability: 'strong',
    s4: null,
  },
  {
    cli: 'gemini',
    title: 'Gemini CLI',
    create: createGeminiAdapter as CliRow['create'],
    facts: geminiRunFacts,
    defaultCapability: 'strong',
    s4: {
      dialect: 'google-genai',
      // Класс модели на маршруте входа Gemini судья берёт из таблицы маршрута, не из фактов CLI.
      routeCapabilities: { 'cli-login:gemini': { [DELEGATE_MODEL]: 'strong' } },
    },
  },
  {
    cli: 'goose',
    title: 'Goose',
    create: createGooseAdapter as CliRow['create'],
    facts: gooseRunFacts,
    defaultCapability: 'standard',
    // У Goose нет своего вендорского API: стенд отдаёт ему OpenAI chat, диалект не утверждаем.
    s4: { dialect: null },
  },
  {
    cli: 'kimi',
    title: 'Kimi Code',
    create: createKimiAdapter as CliRow['create'],
    facts: kimiRunFacts,
    defaultCapability: 'strong',
    s4: { dialect: 'openai-chat' },
  },
  {
    cli: 'opencode',
    title: 'OpenCode',
    create: createOpencodeAdapter as CliRow['create'],
    facts: opencodeRunFacts,
    defaultCapability: 'standard',
    s4: { dialect: 'openai-chat' },
  },
];

/** Своя модель перед судом `compat`: возможности — настоящие `OWN_CAPS`. */
const OWN_ROUTE = {
  id: LOCAL_ID,
  caps: OWN_CAPS,
  availability: { state: 'value', onUnknown: 'retry-until' },
  credential: 'none',
} as const;

describe.each(ROWS)('stage 18 P4/P230: $title as a delegate', (row) => {
  it('the adapter hands the provider class facts to the judge (P230)', () => {
    const adapter = row.create();
    // Ожидание собрано из фактов поставщика прямо, а не той же `capabilityFactsOf`, что и переходник:
    // потерянные ступени (`rungs`) или имена классов (`names`) здесь краснеют (F-288).
    const names = (row.facts.modelClassNames ?? []).map((n) => ({ ...n }));
    expect(adapter.capability).toEqual({
      rungs: (row.facts.modelRungs ?? []).map((r) => ({
        model: r.model,
        ids: [...r.ids],
        capability: r.capability,
      })),
      defaultCapability: row.defaultCapability,
      ...(names.length > 0 ? { names } : {}),
    });
    expect(adapter.capability).toEqual(capabilityFactsOf(row.facts));
    // Класс по умолчанию — из фактов; имена моделей (`names`) в них ходят вместе с классом.
    expect(adapter.capability?.defaultCapability).toBe(row.defaultCapability);
    expect(capabilitiesOf({ all: () => [adapter] })).toEqual({ [row.cli]: adapter.capability });
  });

  it('S1 the own model is refused: no limits channel to tell the window (window_untellable); the delegate is dropped before the judges and named, the piece stays on D', () => {
    const adapter = row.create();
    expect(adapter.caps.limitsChannel).toBeNull();
    const verdict = compat(
      compatAdapterOf(adapter),
      OWN_ROUTE,
      { id: DELEGATE_MODEL, served: 'value', contextTokens: 96_000, tools: true },
      {
        allowed: [{ adapter: row.cli, route: LOCAL_ID, modelPattern: DELEGATE_MODEL }],
        dlp: { required: false, parses: [] },
        // Перевод звена разрешён: отказ не из-за диалекта, а из-за пределов.
        translations: [
          { from: 'openai-responses', to: 'openai-chat' },
          { from: 'google-genai', to: 'openai-chat' },
        ],
        needsTools: true,
      },
    );
    expect(verdict).toMatchObject({ kind: 'refused', code: 'window_untellable' });
    // Карта сборки — тот же судья над настоящими переходниками: Claude на своей модели годен.
    const got = compatDelegation(adapter);
    expect(got.refusedBy).toEqual({ [`${adapter.id}@${LOCAL_ID}`]: 'window_untellable' });
    expect(got.verdict.verdict).toBe('keep');
    expect(got.tier.ok && [got.tier.adapter, got.tier.route.id]).toEqual(['claude', LOGIN_ID]);
    expect(got.tier.reasons).toContain(
      `delegate ${adapter.id}/${LOCAL_ID}/${DELEGATE_MODEL} skipped: compat refuses window_untellable`,
    );
    // Контроль: без карты тот же кусок ушёл бы делегату, чей сеанс не стартует.
    expect(got.control.verdict.verdict).toBe('delegate');
    expect(got.control.tier.ok && got.control.tier.adapter).toBe(adapter.id);
  });

  it(`S2 on a vendor route that declares no class the provider class is the class; on the own route it stays unknown`, () => {
    const caps = capabilitiesOf({ all: () => [row.create()] });
    const vendor = {
      adapter: row.cli,
      route: { kind: 'api-key', id: `api-key:${row.cli}` },
      modelPattern: '*',
    } as AllowedRoute;
    const own = {
      adapter: row.cli,
      route: { kind: 'local', id: LOCAL_ID },
      modelPattern: DELEGATE_MODEL,
    } as AllowedRoute;
    // Красное до этапа 18: у переходника не было фактов класса — `unknown` и там, и там.
    expect(capabilityOn({ capabilities: caps }, vendor, null)).toBe(row.defaultCapability);
    expect(capabilityOn({ capabilities: caps }, own, DELEGATE_MODEL)).toBe('unknown');
    expect(capabilityOn({ capabilities: {} }, vendor, null)).toBe('unknown');
  });

  it('S3 on the conductor a declared-class delegate compat refuses is dropped and named in the delegate and tier rows: the piece is kept on D, nothing is spent on it', async () => {
    run = await runDelegation({ delegateCli: row.cli });
    const drop = `delegate ${row.cli}/${LOCAL_ID}/${DELEGATE_MODEL} skipped: compat refuses window_untellable`;
    expect(run.stand.task.state.task).toBe('done');
    expect(delegateRows(run)[0]?.verdict).toBe('keep');
    expect(delegateRows(run)[0]?.reasons).toContain(drop);
    expect(tierRows(run)[0]?.reasons).toContain(drop);
    expect(tierRows(run)[0]?.out).toMatchObject({
      adapter: 'claude',
      route: D_LABEL,
      delegated: false,
    });
    expect(spentByRoute(run)[LOCAL_ID]).toBeUndefined();
  });

  const s4 = row.s4;
  it.runIf(s4 !== null)(
    'S4 on the vendor login route the delegate passes every rung: the piece is delegated and spent on that route, the request goes in the CLI vendor dialect (F-103)',
    async () => {
      run = await runDelegation({
        delegateCli: row.cli,
        delegateRoute: 'cli-login',
        ...(s4?.routeCapabilities ? { routeCapabilities: s4.routeCapabilities } : {}),
      });
      expect(run.stand.task.state.task).toBe('done');
      expect(delegateRows(run)[0]?.verdict).toBe('delegate');
      expect(tierRows(run)[0]?.out).toMatchObject({
        adapter: row.cli,
        route: `cli-login:${row.cli}`,
        delegated: true,
      });
      expect(run.bindings).toEqual({});
      expect(spentByRoute(run)).toEqual({ [`cli-login:${row.cli}`]: 500, 'claude-login': 2500 });
      if (s4?.dialect) {
        const asked = run.stub.stub.requests.filter((q) => q.model === DELEGATE_MODEL);
        expect(asked.map((q) => q.dialect)).toEqual([s4.dialect]);
      }
    },
  );
});
