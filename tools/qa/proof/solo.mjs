/**
 * Дорога «один агент» прогона доказательства (этап 13, P7): задача идёт не пресетом ведущего, а
 * сценарием `solo@1` из библиотеки сценариев дома ядра — один шаг `work` с просьбой человека в
 * `knowledge.text`, без плана, разбора и ревью. Так меряется «ведущий против одного Opus» (пункт 2 сводки).
 *
 * Харнесс не может послать сценарий вне `PRESET_IDS` как пресет: оценка принимает ссылку библиотеки
 * `{id, version}` (`estimate.ts`), а файл сценария стенд кладёт в `<дом ядра>/scenarios/` при засеве.
 * Просьбу человека получают только шаги `walk` и `intake` (`conductor-wiring/scenario.ts`, REQUEST_READERS),
 * шаг `work` видит заголовок задачи и свой раздел — поэтому просьба идёт текстом знаний шага.
 *
 * Модуль без статических импортов TS: его грузят и тесты дорог без strip-types.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const SOLO_PRESET = 'solo';
export const SOLO_REF = Object.freeze({ id: 'solo', version: 1 });
/** Просьба в ядро — модель потолка (`opus`) на усилии `high`: так шли единицы эталона (F1 плана P7). */
export const SOLO_PIN = Object.freeze({ model: 'opus', effort: 'high' });
/** Порча проверки самой проверки: сценарий без текста знаний — модель не получит просьбы. */
export const SOLO_NO_TEXT = 'solo-no-text';
/** Шаги сценария по его id: на них смотрит проверка «шаги». */
export const SOLO_STEP_IDS = Object.freeze(['work', 'final-gate', 'publish', 'answer-reviewers']);

/** Шаг сценария: каждое поле схемы названо, как у шага пресета (`presetStep`, presets.ts). */
function step(id, kind, title, after, { tier, text = null, gate = [] }) {
  return {
    id,
    kind,
    title,
    after,
    knowledge: { skills: [], rules: [], hooks: [], scripts: [], ...(text ? { text } : {}) },
    // Уровень по виду шага — таблица `STEP_TIER_OF` контрактов (work и answer-reviewers — потолок).
    model: { tier },
    checks: { mid: 'narrow', required: [] },
    roundCap: 2,
    budget: {},
    overBudget: 'ask',
    userLayer: { hooks: 'on', skills: 'on' },
    gate,
  };
}

/**
 * Сценарий `solo@1`. Ворот `requirements-covered` у финальных ворот нет: разбора запроса в сценарии
 * нет, сверять извлечение некому, и ворота не открылись бы никогда (как у пресета answer-reviewers).
 * `sabotage: 'solo-no-text'` — текст знаний опущен (проверка просьбы обязана покраснеть).
 */
export function soloScenario(prepared, { sabotage = null } = {}) {
  return {
    id: SOLO_REF.id,
    version: SOLO_REF.version,
    title: 'Один агент',
    steps: [
      step('work', 'work', 'Работа', [], {
        tier: 'ceiling',
        text: sabotage === SOLO_NO_TEXT ? null : prepared.prompt,
      }),
      step('final-gate', 'final-gate', 'Финальная проверка', ['work'], {
        tier: 'lower-if-mechanical',
      }),
      step('publish', 'publish', 'Публикация', ['final-gate'], { tier: 'lower-if-mechanical' }),
      step('answer-reviewers', 'answer-reviewers', 'Ответы ревьюерам', ['publish'], {
        tier: 'ceiling',
      }),
    ],
  };
}

/** Причина отказа до стенда (код 2) или `null`. */
export function soloRefusal({ opts, road }) {
  const solo = opts.preset === SOLO_PRESET;
  if (opts.sabotage === SOLO_NO_TEXT && !(solo && opts.dry))
    return `--sabotage ${SOLO_NO_TEXT} — только с --dry --preset ${SOLO_PRESET}`;
  if (!solo) return null;
  if (road !== 'launch')
    return `--preset ${SOLO_PRESET} идёт только дорогой launch, а не ${road}: у сценария вне ведущего нет снимка источника`;
  if (opts.pair !== undefined) return `--preset ${SOLO_PRESET} не идёт с --pair: это плечо одно`;
  if (opts.localOwn) return `--preset ${SOLO_PRESET} не идёт с --local-own`;
  if (opts.intervene) return `--preset ${SOLO_PRESET} не идёт с --intervene`;
  return null;
}

/** Файл сценария в библиотеку дома ядра: `<дом>/scenarios/<id>@<v>.json` (имя обязано совпасть с id и версией). */
export function seedScenarios(coreHome, scenarios) {
  if (!scenarios?.length) return [];
  const dir = join(coreHome, 'scenarios');
  mkdirSync(dir, { recursive: true });
  return scenarios.map((s) => {
    const file = join(dir, `${s.id}@${s.version}.json`);
    writeFileSync(file, `${JSON.stringify(s, null, 2)}\n`);
    return file;
  });
}

const norm = (s) => String(s).replaceAll('\r\n', '\n').trim();

/** Тексты отправленных CLI сообщений сеанса: `t:"send"` несёт JSON хода, текст — в `message.content`. */
function sentTexts(file) {
  const out = [];
  for (const raw of readFileSync(file, 'utf8').split('\n')) {
    if (!raw.includes('"send"')) continue;
    let line;
    try {
      line = JSON.parse(raw);
    } catch {
      continue;
    }
    if (line.t !== 'send') continue;
    let text = typeof line.data === 'string' ? line.data : '';
    try {
      const turn = JSON.parse(line.data);
      const parts = turn?.message?.content;
      if (Array.isArray(parts))
        text = parts
          .filter((p) => p?.type === 'text')
          .map((p) => p.text)
          .join('\n');
      else if (typeof turn?.message?.content === 'string') text = turn.message.content;
    } catch {
      // не JSON хода — берётся как есть
    }
    out.push(text);
  }
  return out;
}

const OPUS_RUNG = /^(opus|claude-opus)/;

/**
 * Пункты `solo:` судят то, что сценарий в самом деле исполнился одним агентом: просьба дошла до CLI,
 * единица одна, шаги только сценария, модель — Opus на усилии pin. `ok: null` (○) — не применимо.
 * `lines` — строки журнала задачи, `sessionsDir` — `<задача>/sessions`, `mode` — `dry`|`real`,
 * `cliRoute` — сухой прогон входом CLI (`--dry-cli-route`).
 */
export async function soloChecks({ lines, sessionsDir, prompt, mode, cliRoute = false }) {
  const checks = [];
  // (i) просьба в отправленном шаге work
  const marker = `(work, step work of ${SOLO_REF.id}@${SOLO_REF.version}, round 0)`;
  let sent = null;
  let readError = null;
  try {
    if (existsSync(sessionsDir))
      for (const sid of readdirSync(sessionsDir)) {
        const file = join(sessionsDir, sid, 'core-io.jsonl');
        if (!existsSync(file)) continue;
        const hit = sentTexts(file).find((t) => t.includes(marker));
        if (hit) {
          sent = hit;
          break;
        }
      }
  } catch (error) {
    readError = String(error?.message ?? error);
  }
  if (readError) checks.push({ what: 'prompt', ok: false, detail: `не прочитано: ${readError}` });
  else if (sent === null)
    checks.push({ what: 'prompt', ok: false, detail: `нет отправки шага work (${marker})` });
  else {
    const has = norm(sent).includes(norm(prompt));
    checks.push({
      what: 'prompt',
      ok: has,
      detail: has ? 'просьба дошла до сессии work' : 'в брифе шага work нет просьбы человека',
    });
  }
  // (ii) одна единица
  const units = lines.filter((l) => l.kind === 'unit.created').length;
  checks.push({ what: 'one unit', ok: units <= 1, detail: `единиц ${units}` });
  // (iii) шаги только сценария
  const defs = lines.filter((l) => l.kind === 'step.started').map((l) => l.data?.stepDefId);
  const foreign = [...new Set(defs.filter((d) => !SOLO_STEP_IDS.includes(d)))];
  checks.push({
    what: 'steps',
    ok: foreign.length === 0,
    detail: foreign.length
      ? `чужие шаги: ${foreign.join(', ')}`
      : `шаги ${[...new Set(defs)].join(', ')}`,
  });
  // (iv) модель и усилие шагов с сеансами
  if (mode === 'dry' && !cliRoute)
    checks.push({
      what: 'model',
      ok: null,
      detail: 'маршрут-заглушка: модель задаёт стенд, а не pin',
    });
  else {
    const { stepFactsOf } = await import(
      pathToFileURL(
        join(
          import.meta.dirname,
          '../../../apps/core/src/stub-tasks/__fixtures__/proof/step-facts.ts',
        ),
      ).href
    );
    const facts = stepFactsOf(lines).filter((f) => f.sessions > 0);
    const real = mode === 'real';
    // Поданная модель: `session.started.modelServed`, а если CLI его не сказал (настоящий Claude CLI
    // не говорит никогда — 275 из 275 сеансов эталона), — модели ходов `turn.usage` основного
    // сеанса шага; ходы субагентов не в счёт: их модель выбирает сам CLI, не pin.
    const servedOf = (f) => {
      if (f.modelServed) return [f.modelServed];
      const models = new Set();
      for (const l of lines)
        if (l.kind === 'turn.usage' && l.stepId === f.stepId && !l.data?.subagent && l.data?.model)
          models.add(l.data.model);
      return [...models];
    };
    const servedOk = (f) => {
      const served = servedOf(f);
      return served.length > 0 && served.every((m) => m.startsWith('claude-opus'));
    };
    const bad = facts.filter(
      (f) =>
        !OPUS_RUNG.test(f.model ?? '') || f.effort !== SOLO_PIN.effort || (real && !servedOk(f)),
    );
    checks.push({
      what: 'model',
      ok: facts.length > 0 && bad.length === 0,
      detail: !facts.length
        ? 'нет шага с сеансом'
        : bad.length
          ? bad
              .map(
                (f) =>
                  `${f.kind}: ${f.model ?? '?'}/${f.effort ?? '?'}/${servedOf(f).join('+') || '?'}`,
              )
              .join('; ')
          : `${facts.length} шаг(ов) на ${SOLO_PIN.model}/${SOLO_PIN.effort}`,
    });
  }
  return checks;
}

/** Нет пункта `false`. */
export const soloOk = (checks) => !checks.some((c) => c.ok === false);

/**
 * Блок `solo` в run.json и сценарий рядом с ним (`solo-scenario.json`): по ним заморозка и сводка
 * судят, что прогон шёл сценарием одного агента. Блок `flags` не трогается — набор его ключей
 * прежний, замороженные прогоны эталона остаются допустимыми.
 */
/**
 * Повторный суд пунктов `solo:` настоящего прогона по его же журналу и сеансам — когда ошибся
 * судья, а не прогон (P7 29.11: пункт model ждал `modelServed`, которого Claude CLI не пишет).
 * Прогон уже измерил всё, что нужно; новый прогон потратил бы лимит и заменил бы выборку. Просьба —
 * `task/request.md`, она обязана совпасть с записанным `promptBytes`. Прежние пункты и причина
 * остаются в `solo.rejudged` — сводка и заморозка видят, что вердикт пересуждён.
 */
export async function rejudgeSolo(runDir, { reason, now = () => new Date().toISOString() }) {
  const runFile = join(runDir, 'run.json');
  const run = JSON.parse(readFileSync(runFile, 'utf8'));
  if (!run.solo) throw new Error(`${runDir}: в run.json нет блока solo`);
  if (run.mode !== 'real') throw new Error(`${runDir}: пересуд только настоящего прогона`);
  if (!reason) throw new Error('нужна причина пересуда');
  const prompt = readFileSync(join(runDir, 'task', 'request.md'), 'utf8');
  if (Buffer.byteLength(prompt, 'utf8') !== run.solo.promptBytes)
    throw new Error(`${runDir}: request.md не совпал с promptBytes ${run.solo.promptBytes}`);
  const lines = readFileSync(join(runDir, 'task', 'journal.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const checks = await soloChecks({
    lines,
    sessionsDir: join(runDir, 'task', 'sessions'),
    prompt,
    mode: 'real',
  });
  run.solo = {
    ...run.solo,
    checks,
    rejudged: [...(run.solo.rejudged ?? []), { at: now(), reason, previous: run.solo.checks }],
  };
  writeFileSync(runFile, `${JSON.stringify(run, null, 2)}\n`);
  return run.solo;
}

export function recordSolo(runDir, run, { scenario, prompt, pin, checks }) {
  const text = `${JSON.stringify(scenario, null, 2)}\n`;
  writeFileSync(join(runDir, 'solo-scenario.json'), text);
  run.solo = {
    scenario: `${scenario.id}@${scenario.version}`,
    scenarioSha256: createHash('sha256').update(text).digest('hex'),
    promptBytes: Buffer.byteLength(prompt, 'utf8'),
    pin: pin ?? null,
    checks,
  };
  writeFileSync(join(runDir, 'run.json'), `${JSON.stringify(run, null, 2)}\n`);
  return run.solo;
}
