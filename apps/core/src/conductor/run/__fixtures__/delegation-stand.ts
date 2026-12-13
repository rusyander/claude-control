import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { JournalDataV1, JournalLine } from '@agentdeck/contracts/core/journal';
import type { LeadSection, TaskClass } from '@agentdeck/contracts/core/lead';
import type { CheckEntry, CheckRegistry } from '@agentdeck/contracts/core/records';
import type { Scenario } from '@agentdeck/contracts/core/scenario';
import type { SendOrigin } from '@agentdeck/contracts/core/user-layer';
import { claudeRunFacts } from '@agentdeck/providers/claude';
import { geminiRunFacts } from '@agentdeck/providers/gemini';
import { gooseRunFacts } from '@agentdeck/providers/goose';
import { kimiRunFacts } from '@agentdeck/providers/kimi';
import { opencodeRunFacts } from '@agentdeck/providers/opencode';
import { qwenRunFacts } from '@agentdeck/providers/qwen';
import { tierLadderOf } from '@agentdeck/providers/ladder';
import { call } from '@agentdeck/stub-model/clients/call';
import {
  DELEGATION_DIALECTS,
  startDelegationStub,
  stepMark,
  type DelegationPlan,
  type DelegationStub,
  type DelegationUsage,
} from '@agentdeck/stub-model/scenarios/delegation';
import type { CompatRoute } from '@agentdeck/contracts/core/routes';
import type { CliAdapter, EndpointBinding } from '../../../adapters/adapter.types.ts';
import { createClaudeAdapter } from '../../../adapters/claude/claude.ts';
import { createCodexAdapter } from '../../../adapters/codex/codex.ts';
import { createGeminiAdapter } from '../../../adapters/gemini/gemini.ts';
import { createGooseAdapter } from '../../../adapters/goose/goose.ts';
import { createKimiAdapter } from '../../../adapters/kimi/kimi.ts';
import { createOpencodeAdapter } from '../../../adapters/opencode/opencode.ts';
import { createQwenAdapter } from '../../../adapters/qwen/qwen.ts';
import { compatAdapterOf } from '../../../bootstrap/session-road/compat-gate.ts';
import { cliLoginRouteId } from '../../../routes/cli-login/cli-login.ts';
import { compat } from '../../../routes/compat/compat.ts';
import { OWN_CAPS } from '../../../routes/local/own/route/types.ts';
import { capabilitiesOf } from '../../../bootstrap/economy-wiring/capabilities.ts';
import { createRunEconomy } from '../../../bootstrap/economy-wiring/continuation.ts';
import { delegateRefusalsOf } from '../../../bootstrap/economy-wiring/route-capabilities.ts';
import type { DelegationFactsDeps } from '../../../bootstrap/economy-wiring/delegation-facts.ts';
import type { RoutingFactsDeps } from '../../../bootstrap/economy-wiring/routing-facts.ts';
import { delegationDraftHooks } from '../../../bootstrap/conductor-wiring/delegation-draft.ts';
import { delegationStaticHooks } from '../../../bootstrap/conductor-wiring/delegation-static.ts';
import { staticCheckPort } from './delegation-static-checks.ts';
import { splitHooksWith } from '../../../bootstrap/conductor-wiring/split.ts';
import type { ConductorWiringDeps } from '../../../bootstrap/conductor-wiring/conductor-wiring.types.ts';
import type { SplitEnv } from '../../estimate/estimate.types.ts';
import type { LearnedTable } from '../../../economy/learned/index.ts';
import { withoutProbe } from './no-probe.ts';
import type { TierLadder } from '../../../economy/tier.types.ts';
import { WindowBook } from '../../../economy/window/index.ts';
import { tempDir } from '../../../journal/__fixtures__/journal-harness.ts';
import type { LiveTask } from '../../../journal/resume.ts';
import { readJournalLines } from '../../../journal/read-lines.ts';
import { newId } from '../../../lib/ids/uuidv7.ts';
import { findVitestEntry } from '../../../verifier/mutate/index.ts';
import { presetStep } from '../../scenario/presets.ts';
import type { ConductorHooks } from '../run.types.ts';
import { FakePort, ROUTE, stand, type Script, type Stand } from './run-harness.ts';

/**
 * Стенд делегирования (этап 18, S1–S8) на настоящем цикле дирижёра: свёртка, суды `delegate` и
 * `tier` (`routeStep`), порт экономики загрузки (`createRunEconomy`), суд владения L2 и сброс
 * черновика — настоящие крючки проводки (`splitHooksWith` → `postStep`, `delegationDraftHooks`),
 * копия — настоящий репозиторий git во временном каталоге. Подделана только внешняя граница:
 * модель — заглушка `@agentdeck/stub-model` (сценарий `delegation`, Anthropic messages) по
 * настоящему HTTP; правка делегата — запись файла в копию, как её сделал бы CLI.
 */

export const LADDERS: Readonly<Record<string, TierLadder>> = {
  claude: tierLadderOf(claudeRunFacts) as TierLadder,
};
export const DELEGATE_MODEL = 'qwen-coder';
type Triple = JournalDataV1['task.created']['allowedRoutes'][number];
/**
 * CLI делегата или провайдера по умолчанию: Claude (пилот P1, Anthropic messages), Qwen Code (P2,
 * OpenAI chat), далее по P4 — Codex (OpenAI responses), Gemini CLI (Google generateContent), Goose,
 * Kimi Code и OpenCode (OpenAI chat). Вход CLI (`cli-login`) стенд знает у всех, кто назван в
 * `LOGIN_DIALECT` (Claude, Qwen, Kimi, OpenCode, Gemini, Goose); у остальных (Codex) входа в сеансе
 * ядра нет — стенд отказывает такому входу до запуска (`no login dialect`, F-278), а ходят они только
 * на адрес маршрута.
 */
export type DelegateCli = 'claude' | 'qwen' | 'codex' | 'gemini' | 'goose' | 'kimi' | 'opencode';
/** Настоящие переходники стенда по CLI: каждый — своя привязка адреса и свои факты способности. */
const ADAPTERS: Readonly<Record<DelegateCli, () => CliAdapter>> = {
  claude: createClaudeAdapter,
  qwen: createQwenAdapter,
  codex: createCodexAdapter,
  gemini: createGeminiAdapter,
  goose: createGooseAdapter,
  kimi: createKimiAdapter,
  opencode: createOpencodeAdapter,
};
/** Своя модель в наборе с ролью `mechanical` на CLI делегата. */
export function localTriple(
  adapter: DelegateCli = 'claude',
  roles: readonly ('mechanical' | 'implement')[] = ['mechanical'],
): Triple {
  return {
    adapter,
    route: { kind: 'local', id: 'local:own' },
    modelPattern: DELEGATE_MODEL,
    roles: [...roles],
  };
}
export const LOCAL: Triple = localTriple();
/** Вход CLI провайдера по умолчанию D: все роли, любая модель — как у Claude в `ROUTE`. */
export function defaultTriple(adapter: DelegateCli): Triple {
  return {
    adapter,
    route: { kind: 'cli-login', id: cliLoginRouteId(adapter) },
    modelPattern: '*',
  };
}
/**
 * Маршрут делегата: своя модель (`local:own`) или собственный вход CLI (`cli-login`). Своя модель
 * просит CLI знать окно, и суд `compat` пускает на неё лишь CLI с каналом пределов (Claude, Qwen
 * Code); ключ API делегату не годится (`a paid key is never a saving`).
 */
export type DelegateRoute = 'local' | 'cli-login';
/** Вход CLI делегата (id маршрута — как у реестра, `cliLoginRouteId`) в наборе с ролью `mechanical`. */
export function loginTriple(
  adapter: DelegateCli,
  roles: readonly ('mechanical' | 'implement')[] = ['mechanical'],
): Triple {
  return {
    adapter,
    route: { kind: 'cli-login', id: cliLoginRouteId(adapter) },
    modelPattern: DELEGATE_MODEL,
    roles: [...roles],
  };
}
/**
 * Диалект входа CLI — модельное API вендора из фактов поставщика: Claude говорит Anthropic
 * messages, Qwen Code (вход Qwen OAuth) — совместимым с OpenAI chat. Адреса стенд не привязывает:
 * вход CLI идёт своим способом, заглушка стоит на месте вендора.
 */
type DelegationDialect = (typeof DELEGATION_DIALECTS)[number];
const dialectOfVendor = (kind: string): DelegationDialect =>
  kind === 'anthropic' ? 'anthropic-messages' : kind === 'google' ? 'google-genai' : 'openai-chat';
const LOGIN_DIALECT: Readonly<Record<string, DelegationDialect>> = {
  claude: claudeRunFacts.vendorApi.kind === 'anthropic' ? 'anthropic-messages' : 'openai-chat',
  qwen: qwenRunFacts.vendorApi.kind === 'openai-compat' ? 'openai-chat' : 'anthropic-messages',
  // Kimi Code и OpenCode говорят совместимым с OpenAI chat, Gemini CLI — Google generateContent
  // (F-103). У Goose вендорного API нет (`none`): сеанс входа идёт в диалекте OpenAI chat заглушки.
  kimi: dialectOfVendor(kimiRunFacts.vendorApi.kind),
  opencode: dialectOfVendor(opencodeRunFacts.vendorApi.kind),
  gemini: dialectOfVendor(geminiRunFacts.vendorApi.kind),
  goose: dialectOfVendor(gooseRunFacts.vendorApi.kind),
};
/** Пределы своей модели, которые маршрут велит сказать CLI (`OWN_CAPS.limitsToTell`). */
export const OWN_LIMITS = { windowTokens: 96_000, timeoutMs: 600_000, idleMs: 120_000 };
export const PIECE = 'src/a.ts';
/** Пакет монорепо у копии (`vitest: 'package'`): свой `package.json` и `node_modules/vitest`. */
export const PKG = 'packages/pkg';

/** Сценарий: работа (механика) и ревью после неё. */
export function delegationScenario(): Scenario {
  const work = presetStep('work', 'work', 'Работа', []);
  const review = presetStep('review', 'review', 'Ревью', ['work']);
  return { id: 'delegation', version: 1, title: 't', steps: [work, review] };
}

/** Раздел ведущего: делегирование включено (уровень 2), остальное — умолчания схемы. */
export function leadOn(more: Record<string, unknown> = {}): LeadSection {
  return {
    defaults: {
      delegation: {
        enabled: true,
        implement: false,
        allow: [],
        capabilities: [],
        keepDraft: false,
        ...more,
      },
    },
  } as LeadSection;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();
}

/**
 * Репозиторий копии: база `main` с файлом куска. `vitest` — связь на vitest ядра (вне git):
 * `true` — у корня копии; `'package'` — как в монорепо pnpm: только у пакета `PKG` (свой
 * `package.json`), у корня vitest нет — ступень L4 должна найти раннер от пакета теста.
 */
export function pieceRepo(
  vitest: boolean | 'package' = false,
  baseFiles: Readonly<Record<string, string>> = {},
): string {
  const repo = join(tempDir('deleg-'), 'proj');
  mkdirSync(join(repo, 'src'), { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, PIECE), 'export const a = 1;\n');
  writeFileSync(join(repo, '.gitignore'), 'node_modules\n');
  for (const [path, body] of Object.entries(baseFiles)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), body);
  }
  if (vitest) {
    const entry = findVitestEntry(dirname(fileURLToPath(import.meta.url)));
    if (!entry) throw new Error('stand: vitest of the core not found');
    const home = vitest === 'package' ? join(repo, PKG) : repo;
    mkdirSync(join(home, 'node_modules'), { recursive: true });
    if (vitest === 'package') {
      writeFileSync(join(home, 'package.json'), '{ "name": "pkg", "type": "module" }\n');
      // Свой конфиг пакета, как в монорепо: глобальные `it`/`expect` есть только у прогона из
      // пакета — запуск от корня копии конфиг не увидит, и тест без импорта упадёт до мутантов.
      writeFileSync(
        join(home, 'vitest.config.mjs'),
        'export default { test: { globals: true } };\n',
      );
    }
    symlinkSync(realpathSync(dirname(entry)), join(home, 'node_modules', 'vitest'), 'junction');
  }
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  return repo;
}

/**
 * Порт сессий над заглушкой: отправка — один запрос к заглушке моделью, которую выбрал суд `tier`
 * (из `session.started`). Вход CLI — Anthropic messages; маршрут своей модели — диалект, который
 * назвал настоящий суд `compat` по каналам настоящего переходника сеанса, и его же привязка адреса
 * (`bindEndpoint`: окружение, argv, файл пределов) — её стенд хранит для проверки. Ответ — строка
 * `turn.usage` маршрута сессии и правки шага в копии; нет ответа (поток встал, клиент ушёл) —
 * «модель молчит», исхода нет.
 */
export interface StubWire {
  url: string;
  /** Настоящие переходники по id: сеанс на маршруте с адресом идёт их привязкой. */
  adapters: Readonly<Record<string, CliAdapter>>;
  /** Привязка адреса каждого сеанса своей модели (id сеанса → окружение, argv, файлы). */
  bindings: Record<string, EndpointBinding>;
  /** Вердикт суда `compat` по сеансам своей модели: `direct` или `via-gateway` (id сеанса → вид). */
  kinds: Record<string, string>;
  copyDir: string | null;
  /** Правки по `<stepDefId>:<round>`: путь → содержимое. */
  edits: Record<string, Record<string, string>>;
  timeoutMs: number;
  /** Свой срок ожидания ответа для модели (поверх `timeoutMs`): оборвать зависшего делегата, не трогая ход D (F-276). */
  timeoutByModel?: Readonly<Record<string, number>>;
  /**
   * Отказы самого стенда (не модели): суд `compat` не пустил сеанс, правка не записалась, строка
   * `turn.usage` не легла. Модель молчит только от сетевого сбоя; всё прочее — ошибка теста, и
   * `awaitEnd` бросает её, а не отдаёт дирижёру «шаг молчит» (F-260, F-261).
   */
  faults: string[];
}

export class StubModelPort extends FakePort {
  private readonly inFlight = new Set<string>();
  private readonly wire: StubWire;
  constructor(script: Script, wire: StubWire) {
    super(script);
    this.wire = wire;
  }

  override send(
    sessionId: string,
    text: string,
    cmdId: string,
    origin: SendOrigin = 'platform',
  ): Promise<void> {
    const sess = this.sessions.get(sessionId);
    if (!sess || sess.ended || this.inFlight.has(cmdId)) return Promise.resolve();
    if (sess.sends.some((x) => x.cmdId === cmdId)) return Promise.resolve();
    const rec = this.task.state.steps[sess.stepId];
    const started = this.task.state.sessions[sessionId];
    if (!rec || !started) return super.send(sessionId, text, cmdId, origin);
    const key = `${rec.stepDefId}:${rec.round}`;
    const model = started.modelAsked ?? 'cli-default';
    let dialect: DelegationDialect;
    try {
      dialect = this.dialectOf(sessionId, started.adapter, started.route, model);
    } catch (error) {
      // Отказ стенда, а не сеанса продукта: дирижёру он не уходит (бриф «не доставлен»), его бросит тест (F-261).
      this.wire.faults.push(error instanceof Error ? error.message : String(error));
      return Promise.resolve();
    }
    this.inFlight.add(cmdId);
    const silent = (): void => {
      this.script.model = { ...this.script.model, [key]: 'silent' };
    };
    void call(
      this.wire.url,
      dialect,
      { stream: true, model, text: `${text}\n${stepMark(key)}`, includeUsage: true },
      AbortSignal.timeout(this.wire.timeoutByModel?.[model] ?? this.wire.timeoutMs),
    )
      .then((out) => {
        if (out.reply.kind !== 'message') return silent();
        this.task.append({
          kind: 'turn.usage',
          actor: `session:${sessionId}`,
          sessionId,
          data: {
            sessionId,
            messageId: out.reply.id,
            input: out.reply.usage?.input ?? 0,
            cacheRead: 0,
            cacheWrite: 0,
            cacheWrite1h: 0,
            output: out.reply.usage?.output ?? 0,
            routeId: started.route.id,
            model,
            subagent: false,
            parentSessionId: null,
            remainder: false,
          },
        });
        for (const [path, body] of Object.entries(this.wire.edits[key] ?? {})) {
          if (!this.wire.copyDir) continue;
          mkdirSync(dirname(join(this.wire.copyDir, path)), { recursive: true });
          writeFileSync(join(this.wire.copyDir, path), body);
        }
      }, silent)
      .catch((error: unknown) => {
        // Сбой записи правки или строки журнала — стенд сломан, модель тут ни при чём (F-260).
        this.wire.faults.push(`${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        this.inFlight.delete(cmdId);
        void super.send(sessionId, text, cmdId, origin);
      });
    return Promise.resolve();
  }

  /** Диалект сеанса: вход CLI — Anthropic; маршрут с адресом — суд `compat` и привязка переходника. */
  private dialectOf(
    sessionId: string,
    adapterId: string,
    route: { kind: string; id: string },
    model: string,
  ): DelegationDialect {
    if (route.kind !== 'local') {
      const login = LOGIN_DIALECT[adapterId];
      if (!login) throw new Error(`stand: no login dialect for ${adapterId}`);
      return login;
    }
    const adapter = this.wire.adapters[adapterId];
    if (!adapter) throw new Error(`stand: adapter ${adapterId} is not on the stand`);

    const decision = compat(
      compatAdapterOf(adapter),
      OWN_ROUTE,
      { id: model, served: 'value', contextTokens: OWN_LIMITS.windowTokens, tools: true },
      {
        allowed: [{ adapter: adapterId, route: route.id, modelPattern: model }],
        dlp: { required: false, parses: [] },
        // Адрес говорит openai-chat; Codex (responses) идёт через звено шлюза — перевод звена не
        // предмет стенда, заглушка отвечает на выходе канала. Gemini на ключе Google — напрямую.
        translations: [
          { from: 'openai-responses', to: 'openai-chat' },
          { from: 'google-genai', to: 'openai-chat' },
        ],
        needsTools: true,
      },
    );
    if (
      (decision.kind !== 'direct' && decision.kind !== 'via-gateway') ||
      decision.channel.via === 'login'
    )
      throw new Error(`stand: compat ${adapterId} × ${route.id}: ${decision.kind}`);
    const channel = decision.channel;
    const bound = adapter.bindEndpoint(
      channel,
      { baseUrl: this.wire.url, dialect: channel.dialect, model, key: 'stub-key' },
      OWN_LIMITS,
    );
    if (!bound.ok) throw new Error(`stand: ${adapterId} bindEndpoint refused: ${bound.code}`);
    this.wire.bindings[sessionId] = bound.binding;
    this.wire.kinds[sessionId] = decision.kind;
    const served = DELEGATION_DIALECTS.find((d) => d === channel.dialect);
    if (!served) throw new Error(`stand: dialect ${channel.dialect} is not served here`);
    return served;
  }
}

/** Маршрут своей модели перед судом `compat`: возможности — настоящие `OWN_CAPS`. */
const OWN_ROUTE: CompatRoute = {
  id: 'local:own',
  caps: OWN_CAPS,
  availability: { state: 'value', onUnknown: 'retry-until' },
  credential: 'none',
};

export interface DelegationRun {
  stand: Stand;
  stub: DelegationStub;
  repo: string;
  /** Привязки адреса сеансов своей модели (id сеанса → привязка переходника). */
  bindings: Readonly<Record<string, EndpointBinding>>;
  /** Вид провода каждого сеанса своей модели по суду `compat`. */
  kinds: Readonly<Record<string, string>>;
  lines(): JournalLine[];
}

export interface DelegationSetup {
  plan?: DelegationPlan;
  usage?: DelegationUsage;
  edits?: Record<string, Record<string, string>>;
  post?: Script['post'];
  lead?: LeadSection;
  /** Пути куска; по умолчанию — один файл. */
  unitPaths?: string[];
  /** Покрытие проверкой из решения `classify` (покрытие ЗАДАЧИ, суд по куску его не читает); по умолчанию — покрыто. */
  checkCovered?: boolean;
  /** Класс задачи (`task.created.lead.class`); по умолчанию `S`. */
  taskClass?: TaskClass;
  /** Роль единицы 0; по умолчанию механика. */
  unitRole?: 'mechanical' | 'implement';
  /** Роли делегата в наборе маршрутов; по умолчанию механика. */
  delegateRoles?: ('mechanical' | 'implement')[];
  /** Проверка договора куска в плане; по умолчанию `unit-tests` из реестра стенда. */
  pieceCheck?: string;
  /** Реестр проверок копии; `null` — порт не подключён (покрытие куска неизвестно). */
  registry?: CheckRegistry | null;
  /** Профиль запуска задачи; по умолчанию «Сбалансировано». */
  profile?: 'economy' | 'balanced' | 'max-quality';
  /** Место карты занято (S5). */
  slotHeld?: (routeId: string) => boolean;
  /** Классы своей модели; по умолчанию делегат — `standard`. */
  routeCapabilities?: Record<string, Record<string, 'light' | 'standard' | 'strong' | 'frontier'>>;
  /** Мс ожидания ответа заглушки (поток встал — исхода нет). */
  timeoutMs?: number;
  /** Свой срок ожидания по модели (поверх `timeoutMs`): зависший делегат обрывается быстро, ход D — нет. */
  timeoutByModel?: Record<string, number>;
  /** Потолок задачи; по умолчанию `opus`, `null` — потолка нет (провайдер без лестницы). */
  modelCeiling?: string | null;
  /**
   * Провайдер по умолчанию D (`task.created.defaultAdapter`) — вход его CLI несёт все роли; по
   * умолчанию Claude. Не Claude — верх `top` суда `delegate` и пол ролей идут от класса его модели.
   */
  defaultCli?: DelegateCli;
  /** CLI делегата на своей модели; по умолчанию Claude. */
  delegateCli?: DelegateCli;
  /** Маршрут делегата; по умолчанию своя модель. */
  delegateRoute?: DelegateRoute;
  /**
   * У копии свой vitest (ступень L4 гоняет мутантов): `true` — у корня, `'package'` — только у
   * пакета `PKG`; по умолчанию нет — L4 говорит «не найден».
   */
  vitest?: boolean | 'package';
  /** Файлы базы `main` сверх куска (путь → содержимое): конфиги и соседние единицы копии. */
  baseFiles?: Record<string, string>;
  /**
   * Ступень L3 (WP4): зона `delegationStaticHooks` над настоящим входом проверок по реестру копии
   * (`registry`, иначе реестр стенда); по умолчанию нет — прочие сценарии стенда идут без неё.
   */
  staticChecks?: boolean;
  /** Мс до конца задачи; по умолчанию 15 с. */
  untilMs?: number;
  /** Поведение «модели» по `<stepDefId>:<round>` (`hold` — шаг ждёт, пока его не толкнут). */
  model?: Script['model'];
  /** Ход теста по живому стенду до ожидания конца задачи (вызовы инструментов модели и т. п.). */
  drive?: (s: Stand) => Promise<void>;
  /** Выученное ядра (`readLearned` загрузки): пробы первого прохода делегатов; нет — истории нет. */
  learned?: LearnedTable;
  /**
   * Настоящий жребий пробы понижения (~10 % единиц по хешу случайных идентификаторов); по умолчанию
   * стенд держит рукой единицы потолок (`no-probe.ts`). Включает тест о самой пробе.
   */
  probe?: boolean;
}

/**
 * Реестр проверок копии: проверка `unit-tests` гоняет единицы `app` (`src`), `contracts`
 * (`packages/contracts`) и `pkg` (`packages/pkg`, пакет монорепо) — пути куска `src/a.ts` и
 * `packages/pkg/**` она покрывает, `tools/x.ts` — нет.
 */
export const STAND_REGISTRY: CheckRegistry = {
  units: {
    app: { paths: ['src'], consumes: [] },
    contracts: { paths: ['packages/contracts'], consumes: [] },
    pkg: { paths: [PKG], consumes: [] },
  },
  machinery: [],
  checks: [
    {
      id: 'unit-tests',
      class: 'test-runner',
      argv: ['vitest', 'run'],
      cwd: '',
      unit: 'package',
      requiredAt: ['publish'],
      baseDependent: false,
      inputs: [],
      envAllow: [],
      tools: [],
      artifacts: [],
      needs: [],
      source: 'detected',
    } satisfies CheckEntry,
  ],
  rejected: [],
};

/**
 * План с куском единицы 0 (этап 18, A1): суд `delegate` судит КУСОК — проверку его договора, свои
 * пути и спецификацию читает из заявления плана (`planPieceOf`). Стенд пишет такой шаг плана в
 * журнал до запуска: шаг начат и закрыт настоящими строками, с одним куском `unit`.
 */
export function planLines(task: LiveTask, paths: readonly string[], check: string): void {
  const stepId = newId();
  const unitId = newId();
  task.append({
    kind: 'step.started',
    actor: 'core',
    unitId,
    stepId,
    data: {
      stepId,
      unitId,
      stepKind: 'plan',
      stepDefId: 'plan',
      round: 0,
      scenario: { id: 'delegation', version: 1 },
      budgetMs: 0,
    },
  });
  task.append({
    kind: 'step.transition',
    actor: 'core',
    stepId,
    data: { stepId, event: 'start', from: 'queued', to: 'running' },
  });
  task.append({
    kind: 'step.claimed',
    actor: 'core',
    stepId,
    data: {
      stepId,
      sessionId: newId(),
      claim: {
        stepId,
        outcome: 'done',
        requirements: [],
        summary: 'plan',
        units: [
          {
            name: 'unit',
            ownedPaths: [...paths],
            check,
            spec: { files: [...paths], interface: 'export const a: number', check },
          },
        ],
      },
    },
  } as never);
}

/** Решение `classify` с покрытием файлов (вход L1: делегат только под проверкой). */
export function classifyLine(
  task: LiveTask,
  checkCovered: boolean,
  taskClass: TaskClass = 'S',
): void {
  task.append({
    kind: 'decision',
    actor: 'core',
    data: {
      decisionId: newId(),
      class: 'classify',
      inputs: [],
      facts: [],
      numbers: {},
      reasons: [],
      output: { class: taskClass, signals: { checkCovered } },
    },
  });
}

/**
 * Крючки проводки под стендом: суд владения L2 и сброс черновика — настоящие. Один набор и у
 * `runDelegation`, и у `runLane`: основа шага передачи куска (`preStep`) есть у обоих (F-258).
 */
export function wiringHooks(
  live: () => LiveTask,
  layoutRoot: string,
  staticRegistry: CheckRegistry | null,
): ConductorHooks[] {
  const deps = {
    registry: { live: () => live() },
    layout: { config: join(layoutRoot, 'config.json') },
  } as unknown as ConductorWiringDeps;
  const split = splitHooksWith(deps, {} as SplitEnv);
  const l3 = staticRegistry
    ? [
        delegationStaticHooks({
          registry: deps.registry,
          verifier: { queue: staticCheckPort(live, staticRegistry) },
        }),
      ]
    : [];
  // `preStep` — основа шага передачи куска (P228) снимается на старте дочернего шага делегата.
  return [
    { preStep: split.preStep!, postStep: split.postStep! },
    ...l3,
    delegationDraftHooks(deps),
  ];
}

/**
 * Ждёт конца прогона и бросает отказ стенда, если он случился (`faults`): тест видит причину, а не
 * «задача готова» после отката на D или тайм-аут без слов (F-152, F-260, F-261).
 */
export async function awaitEnd(
  s: Stand,
  faults: readonly string[],
  done: (t: LiveTask) => boolean,
  ms: number,
): Promise<void> {
  await s.until((t) => faults.length > 0 || done(t), ms);
  if (faults.length > 0) throw new Error(`stand fault: ${faults.join('; ')}`);
}

/**
 * Тело прогона (ожидание конца, при необходимости покой после него) и остановка стенда. Остановка,
 * упавшая над уже брошенной ошибкой, её не подменяет (F-280); отказ стенда, пришедший ПОСЛЕ условия
 * конца (в том числе за `settleMs`), бросается тоже, а не теряется (F-279).
 */
export async function runThenStop(
  s: Stand,
  faults: readonly string[],
  body: () => Promise<void>,
): Promise<void> {
  let failed = false;
  let error: unknown;
  try {
    await body();
  } catch (e) {
    failed = true;
    error = e;
  }
  try {
    await s.stop();
  } catch (e) {
    if (!failed) {
      failed = true;
      error = e;
    }
  }
  if (failed) throw error;
  if (faults.length > 0) throw new Error(`stand fault: ${faults.join('; ')}`);
}

export async function runDelegation(setup: DelegationSetup = {}): Promise<DelegationRun> {
  const delegateCli = setup.delegateCli ?? 'claude';
  const defaultCli = setup.defaultCli ?? 'claude';
  // Вход CLI стенд знает не у всех (`LOGIN_DIALECT`): D всегда на входе, делегат — при `cli-login`.
  // Иначе отказ стенда выглядел бы как отказ сеанса продукта и откат на D (F-152).
  for (const cli of [defaultCli, ...(setup.delegateRoute === 'cli-login' ? [delegateCli] : [])]) {
    if (!LOGIN_DIALECT[cli]) throw new Error(`stand: no login dialect for ${cli}`);
  }
  const stub = await startDelegationStub({
    models: [DELEGATE_MODEL, 'opus'],
    ...(setup.plan ? { plan: setup.plan } : {}),
    usage: setup.usage ?? {
      [DELEGATE_MODEL]: { input: 400, output: 100 },
      opus: { input: 2000, output: 500 },
    },
  });
  // Брошенный прогон не оставляет сервер заглушки живым: закрывает его здесь, а не вызывающий (F-262).
  try {
    return await runOnStub(setup, stub, delegateCli, defaultCli);
  } catch (error) {
    await stub.close();
    throw error;
  }
}

async function runOnStub(
  setup: DelegationSetup,
  stub: DelegationStub,
  delegateCli: DelegateCli,
  defaultCli: DelegateCli,
): Promise<DelegationRun> {
  const repo = pieceRepo(setup.vitest ?? false, setup.baseFiles);
  const faults: string[] = [];
  // Настоящие переходники: D, делегат и Claude (его ступени нужны ладдеру стенда).
  const adapters: Record<string, CliAdapter> = { claude: createClaudeAdapter() };
  for (const cli of [defaultCli, delegateCli]) adapters[cli] ??= ADAPTERS[cli]();
  const bindings: Record<string, EndpointBinding> = {};
  const kinds: Record<string, string> = {};
  const economy = createRunEconomy({
    windows: new WindowBook(),
    now: () => 1_000,
    ladders: LADDERS,
    capabilities: capabilitiesOf({ all: () => Object.values(adapters) }),
    routeCapabilities: setup.routeCapabilities ?? { 'local:own': { [DELEGATE_MODEL]: 'standard' } },
    // Карта отказов `compat` — как у сборки ядра: делегат, чей сеанс не стартует, снят и назван.
    refusedBy: () =>
      delegateRefusalsOf(Object.values(adapters), [{ id: 'local:own', caps: OWN_CAPS }]),
    ...(setup.slotHeld ? { slotHeld: setup.slotHeld } : {}),
    ...(setup.learned ? { learned: () => setup.learned ?? null } : {}),
    facts: {
      leadSection: () => setup.lead ?? leadOn(),
      ...(setup.registry === null
        ? {}
        : { checkRegistry: () => ({ value: setup.registry ?? STAND_REGISTRY }) }),
    } as RoutingFactsDeps & DelegationFactsDeps,
  });
  let current: Stand | null = null;
  const script: Script = {
    journalSessions: true,
    modelCeiling: setup.modelCeiling ?? 'opus',
    lead: { profile: setup.profile ?? 'balanced', class: setup.taskClass ?? 'S' },
    defaultAdapter: defaultCli,
    routes: [
      defaultCli === 'claude' ? ROUTE : defaultTriple(defaultCli),
      setup.delegateRoute === 'cli-login'
        ? loginTriple(delegateCli, setup.delegateRoles)
        : localTriple(delegateCli, setup.delegateRoles),
    ],
    unitRole: setup.unitRole ?? 'mechanical',
    unitPaths: setup.unitPaths ?? [PIECE],
    repos: [{ repoKey: 'r1', path: repo, baseRef: 'main' }],
    copyDirOf: () => repo,
    before: (task) => {
      classifyLine(task, setup.checkCovered ?? true, setup.taskClass ?? 'S');
      planLines(task, setup.unitPaths ?? [PIECE], setup.pieceCheck ?? 'unit-tests');
    },
    economy: setup.probe ? economy : withoutProbe(economy),
    ...(setup.post ? { post: setup.post } : {}),
    ...(setup.model ? { model: { ...setup.model } } : {}),
    portOf: (s) =>
      new StubModelPort(s, {
        url: stub.url,
        adapters,
        bindings,
        kinds,
        copyDir: repo,
        edits: setup.edits ?? { 'work:0': { [PIECE]: 'export const a = 2;\n' } },
        timeoutMs: setup.timeoutMs ?? 2_000,
        ...(setup.timeoutByModel ? { timeoutByModel: setup.timeoutByModel } : {}),
        faults,
      }),
  };
  const s = await stand(
    delegationScenario(),
    script,
    wiringHooks(
      () => (current as Stand).task,
      tempDir('deleg-home-'),
      setup.staticChecks ? (setup.registry ?? STAND_REGISTRY) : null,
    ),
  );
  current = s;
  await runThenStop(s, faults, async () => {
    if (setup.drive) await setup.drive(s);
    await awaitEnd(
      s,
      faults,
      (t) => t.state.task === 'done' || t.state.task === 'failed',
      setup.untilMs ?? 15_000,
    );
  });
  return {
    stand: s,
    stub,
    repo,
    bindings,
    kinds,
    lines: () => readJournalLines(s.dir, s.taskId).lines,
  };
}

export interface TierRow {
  stepDefId: string;
  round: number;
  out: {
    adapter: string;
    route: string;
    model: string | null;
    delegated?: boolean;
    cause: { why: string } | null;
  };
  reasons: string[];
}

/** Строки `tier` по шагам: вид шага, круг, выбор и причины. */
export function tierRows(run: DelegationRun): TierRow[] {
  return run.lines().flatMap((l) => {
    if (l.kind !== 'decision' || !l.stepId) return [];
    const d = (l as JournalLine<'decision'>).data;
    const step = run.stand.task.state.steps[l.stepId];
    if (d.class !== 'tier' || !step) return [];
    return [
      {
        stepDefId: step.stepDefId,
        round: step.round,
        out: d.output as unknown as TierRow['out'],
        reasons: d.reasons,
      },
    ];
  });
}

/** Строки суда `delegate`: вердикт и причины по порядку. */
export function delegateRows(run: DelegationRun): { verdict: string; reasons: string[] }[] {
  return run.lines().flatMap((l) => {
    if (l.kind !== 'decision') return [];
    const d = (l as JournalLine<'decision'>).data;
    if (d.class !== 'delegate') return [];
    return [{ verdict: (d.output as { verdict: string }).verdict, reasons: d.reasons }];
  });
}

export interface SessionRow {
  stepDefId: string;
  round: number;
  adapter: string;
  route: string;
  modelAsked: string | null;
  /** Сеанс, который этот продолжает; `null` — свежий. */
  resumeOf: string | null;
}

/** Сеансы по порядку запуска (`session.started`): шаг, круг, CLI, маршрут, модель и продолжение. */
export function sessionsOf(run: DelegationRun): SessionRow[] {
  return run.lines().flatMap((l) => {
    if (l.kind !== 'session.started') return [];
    const d = (l as JournalLine<'session.started'>).data;
    const step = run.stand.task.state.steps[d.stepId];
    if (!step) return [];
    return [
      {
        stepDefId: step.stepDefId,
        round: step.round,
        adapter: d.adapter,
        route: d.route.id,
        modelAsked: d.modelAsked,
        resumeOf: d.resumeOf,
      },
    ];
  });
}

/** Расход по маршрутам сессий (`turn.usage` → вход + выход). */
export function spentByRoute(run: DelegationRun): Record<string, number> {
  const out: Record<string, number> = {};
  for (const l of run.lines()) {
    if (l.kind !== 'turn.usage') continue;
    const d = (l as JournalLine<'turn.usage'>).data;
    out[d.routeId] = (out[d.routeId] ?? 0) + d.input + d.output;
  }
  return out;
}
