import type { CheckRecord } from '@agentdeck/contracts/core/records';
import type { RedInput, RedOutcome } from './red.types.ts';
import { unnamedRerun } from './rerun.ts';
import { fileLevel, isAbsoluteForm, sameFileTail, sameRun, sameTest } from './test-path.ts';

/**
 * Класс красного (04:78-81, R:S2-13, P75) — чистая функция. Дефект → шаг исправления; стенд и
 * окружение → действие над окружением, никогда правка кода; устаревший (красный и на базе, вне
 * изменения) → только итоговый отчёт: старые красные — не наша работа (владелец). Сомнение — не
 * «устарел»: без записи базы вне замыкания ответ `need-base`, внутри замыкания — дефект.
 */

type Failing = CheckRecord['failing'][number];

/**
 * Красное базы: fail — его список; pass — пусто (база зелёная); иначе — неизвестно. fail без
 * единого названного теста — `unnamed` (F7): раннер упал до тестов (pnpm отказал запускать,
 * сломан импорт конфигурации), и такая база не доказывает ни «красный и на базе», ни «на базе
 * зелёный».
 */
function baseRed(base: CheckRecord | null): Failing[] | 'green' | 'unnamed' | undefined {
  if (base === null) return undefined;
  if (base.verdict.kind === 'fail' && base.verdict.reason === 'red')
    return base.failing.length > 0 ? base.failing : 'unnamed';
  if (base.verdict.kind === 'pass') return 'green';
  return undefined;
}

export function classifyRed(input: RedInput): RedOutcome {
  const { final } = input;
  const verdict = final.verdict;
  if (verdict.kind === 'pass')
    throw new Error(`classifyRed: запись ${final.id} зелёная — классифицировать нечего`);
  if (verdict.kind === 'pass-flaky')
    return {
      kind: 'class',
      red: 'flaky',
      why: `доказанный переход на повторе: ${verdict.retries.join(', ')}`,
    };
  if (verdict.kind === 'no-verdict') {
    if (verdict.reason === 'stand')
      return { kind: 'class', red: 'stand', why: 'стенд перезапускался во время прогона' };
    if (verdict.reason === 'aborted')
      return { kind: 'rerun', why: 'прогон прерван — это не красный (04:63)' };
    if (verdict.reason === 'selection')
      return {
        kind: 'class',
        red: 'stale',
        why: 'узкая выборка не нашла ни одного теста — имя теста в привязке устарело',
      };
    return { kind: 'class', red: 'env', why: `нет вердикта: ${verdict.reason}` };
  }
  if (verdict.reason === 'absent')
    return {
      kind: 'class',
      red: 'defect',
      why: `проверка ${final.checkId} запрошена, но её нет в реестре`,
    };
  return classifyFail(input);
}

/** Сравнивать финал не с чем: база красная, но раннер не назвал ни одного теста (F7). */
const unnamedBase = (input: RedInput): RedOutcome => ({
  kind: 'class',
  red: 'env',
  why: `база ${input.base?.id ?? ''} красная без единого названного теста — раннер упал до тестов, сравнить не с чем`,
});

/**
 * Законченный прогон того же ключа и разряда: fail(red) с названными тестами. Без имён (раннер упал
 * до тестов), без вердикта или узкий повтор (другой разряд) не говорит, какие тесты прошли. Сама
 * запись финала среди них ничего не меняет: каждый её красный в её же списке. Итог раннера у
 * проверки читается (он есть хоть у одной записи) — законченный прогон назвал каждого упавшего:
 * прогон без итога (pnpm бросил пакеты, (d) rr-l-01) или с итогом больше имён тесты не доиграл.
 */
function completeRuns(input: RedInput): CheckRecord[] {
  const { final } = input;
  const runs = input.sameKeyRuns ?? [];
  const counted = [final, ...runs].some((r) => r.failedCount !== undefined);
  return runs.filter(
    (r) =>
      r.key === final.key &&
      r.grade === final.grade &&
      r.verdict.kind === 'fail' &&
      r.verdict.reason === 'red' &&
      r.failing.length > 0 &&
      (!counted || r.failedCount === r.failing.length),
  );
}

/**
 * `p` — тест под красным `t`, названным по describe: vitest падает на уровне набора (хук, импорт
 * набора), и красный несёт имя describe, а не теста. Листовой тест детей не имеет — для него всегда
 * `false`. Файл сверяется по хвосту, как у `sameTest`.
 */
function childOf(t: Failing, p: Failing): boolean {
  if (!p.name.startsWith(`${t.name} > `)) return false;
  return t.file === undefined || p.file === undefined || sameFileTail(t.file, p.file);
}

/**
 * Тест прошёл в законченном прогоне того же ключа: id этого прогона, иначе `undefined`. Красный по
 * describe не прошёл, пока в прогоне красен хоть один тест под ним (набор тот же — упал и ребёнок).
 */
function passedIn(runs: readonly CheckRecord[], t: Failing): string | undefined {
  return runs.find((r) => !r.failing.some((b) => sameRun(b, t) || childOf(t, b)))?.id;
}

/**
 * Повторы того же ключа, начатые после финала (F10): более ранний про этот красный ничего не говорит.
 * Повтор без вердикта (`asked`) только показывает, каких тестов просили: его списки ничего не доказывают.
 */
function retriesAfter(input: RedInput, asked = false): CheckRecord[] {
  const { final } = input;
  return (input.retry?.runs ?? []).filter(
    (r) =>
      r.key === final.key &&
      r.grade === 'retry' &&
      r.startedAt > final.startedAt &&
      (asked || r.verdict.kind !== 'no-verdict'),
  );
}

/** Флаг регулярки имени у vitest/jest/playwright — тот, что шаблон ставит перед `{tests}`. */
const NAME_FLAG = /^(?:-t|--testNamePattern|--test-name-pattern|-g|--grep)$/;
const NAME_FLAG_EQ = /^(?:--testNamePattern|--test-name-pattern|--grep)=/;

interface Selection {
  pattern: RegExp;
  files: string[];
}

const selections = new WeakMap<CheckRecord, Selection | null>();

/** Выборка команды повтора: регулярка имени и файлы argv; не прочесть — `null`. */
function selectionOf(r: CheckRecord): Selection | null {
  const cached = selections.get(r);
  if (cached !== undefined) return cached;
  let out: Selection | null = null;
  const at = r.argv.findIndex((a) => NAME_FLAG.test(a) || NAME_FLAG_EQ.test(a));
  const flag = r.argv[at];
  if (flag !== undefined) {
    const split = NAME_FLAG.test(flag);
    const source = split ? r.argv[at + 1] : flag.slice(flag.indexOf('=') + 1);
    const skip = split ? at + 1 : at;
    try {
      if (source !== undefined)
        out = {
          pattern: new RegExp(source),
          files: r.argv.filter(
            (a, i) =>
              i !== at && i !== skip && !a.startsWith('-') && /[\\/]/.test(a) && /\.\w+$/.test(a),
          ),
        };
    } catch {
      out = null;
    }
  }
  selections.set(r, out);
  return out;
}

/**
 * Повтор ВЫБРАЛ тест `t` своей командой (не назвал — выбрал): регулярка имени совпадает с именем так,
 * как её сверяет раннер (без якорей, `selectionArgs`), и файл теста среди файлов argv, если argv их
 * называет. Выборку не прочесть (раннер без регулярки имени, битая регулярка) — `false`: ни
 * доказательства по детям describe, ни второго круга (как до D2/D3).
 */
function selects(r: CheckRecord, t: Failing): boolean {
  const s = selectionOf(r);
  if (s === null || !s.pattern.test(t.name)) return false;
  const file = t.file;
  return file === undefined || s.files.length === 0 || s.files.some((f) => sameFileTail(f, file));
}

/** Разбор назвал каждый упавший повтора (A1r2-F04): итога раннера нет или он сходится с именами. */
const namedAll = (r: CheckRecord): boolean =>
  r.failedCount === undefined || r.failedCount === r.failing.length;

/**
 * Повтор после финала назвал тест прошедшим: id этого повтора, иначе `undefined`. Повтор идёт в
 * пакете теста (F10 c) и называет файл от каталога пакета — сверка по хвосту (`sameTest`), не
 * строкой, иначе доказанный переход не узнавался и итог просил тот же повтор по кругу (F11
 * rr-l-01). Красный файла целиком доказан повтором, что прогнал этот файл (назвал в нём прошедший)
 * и красного файла в нём не нашёл.
 */
function retriedGreen(retries: readonly CheckRecord[], t: Failing): string | undefined {
  const file = t.file;
  if (fileLevel(t) && file !== undefined)
    return retries.find(
      (r) =>
        (r.passing ?? []).some((p) => p.file !== undefined && sameFileTail(p.file, file)) &&
        !r.failing.some((f) => fileLevel(f) && f.file !== undefined && sameFileTail(f.file, file)),
    )?.id;
  // Красный по describe (набор, не тест): повтор по имени гоняет весь набор и называет прошедшими его
  // тесты `имя > …` — их проход доказывает набор, если ни один тест под ним не красен (rr-l-01 real2:
  // без этого тот же повтор просился каждый круг, пока не кончились круги итога). Только повтор, что
  // выбрал сам `t`: лист `a > b` рядом с describe `a > b` повтор одного `a > b > c` не гонял; и только
  // с полным списком красных — упавший хук набора разбор может не назвать.
  return retries.find(
    (r) =>
      (r.passing ?? []).some((p) => sameTest(p, t)) ||
      ((r.passing ?? []).some((p) => childOf(t, p)) &&
        selects(r, t) &&
        namedAll(r) &&
        !r.failing.some((f) => sameTest(f, t) || childOf(t, f))),
  )?.id;
}

function classifyFail(input: RedInput): RedOutcome {
  const runs = completeRuns(input);
  const retries = retriesAfter(input);
  const transient = input.final.failing.flatMap((t) => {
    const at = passedIn(runs, t) ?? retriedGreen(retries, t);
    return at === undefined ? [] : [{ t, at }];
  });
  if (transient.length === 0) return classifyOpen(input, new Set());
  const note = `нестабильны по прогонам того же ключа: ${transient[0]?.t.name ?? ''} (прошёл в ${transient[0]?.at ?? ''})${transient.length > 1 ? ` +${transient.length - 1}` : ''}`;
  const proven = new Set(transient.map((x) => x.t));
  if (proven.size === input.final.failing.length)
    return { kind: 'class', red: 'flaky', why: `доказанный переход без повтора — ${note}` };
  const out = classifyOpen(input, proven);
  return out.kind === 'class' ? { ...out, why: `${out.why}; ${note}` } : out;
}

/** Класс по красным финала без `transient` — тестов, уже доказанных флаки прогонами того же ключа. */
function classifyOpen(input: RedInput, transient: ReadonlySet<Failing>): RedOutcome {
  const { final, quarantined, changed } = input;
  const base = baseRed(input.base);
  const all = final.failing.filter((t) => !transient.has(t));
  const inQuarantine = (t: Failing): boolean =>
    quarantined.some((q) => sameTest({ name: q.test, ...(q.file ? { file: q.file } : {}) }, t));
  const open = all.filter((t) => !inQuarantine(t));

  if (all.length > 0 && open.length === 0) {
    // Красны только тесты в карантине: дефект, если хоть один зелёный на базе (P75).
    if (base === undefined)
      return { kind: 'need-base', why: 'красны только тесты в карантине — нужна база' };
    if (base === 'unnamed') return unnamedBase(input);
    const greenOnBase = all.filter((t) => base === 'green' || !base.some((b) => sameRun(b, t)));
    if (greenOnBase.length > 0)
      return {
        kind: 'class',
        red: 'defect',
        why: `тест в карантине красный на финале и зелёный на базе: ${greenOnBase[0]?.name ?? ''}`,
      };
    return {
      kind: 'class',
      red: 'flaky',
      why: 'красны только тесты в карантине, они красные и на базе',
    };
  }

  // «Вне изменения» — только доказуемо: файл назван, сводится к пути репо и не совпал ни с одним
  // изменённым (раннер печатает от своего корня и с `\` — сверка по хвосту). Абсолютный путь с
  // неизвестным корнем вне изменения не доказывает — дефект, не «устарел».
  const outside = (t: Failing): boolean => {
    if (!input.inChangedClosure) return true;
    const file = t.file;
    return (
      file !== undefined && !isAbsoluteForm(file) && !changed.some((c) => sameFileTail(c, file))
    );
  };
  const retry = deltaRetry(input, open, outside, base);
  if (retry) return retry;
  // Неразобранный красный (без имён тестов) вне замыкания ещё может быть старым, внутри — дефект.
  const candidate =
    !input.scenarioRequired && (open.length > 0 ? open.every(outside) : !input.inChangedClosure);
  if (!candidate) {
    const inside = input.scenarioRequired ? [] : open.filter((t) => !outside(t));
    return {
      kind: 'class',
      red: 'defect',
      why: input.scenarioRequired
        ? `проверку ${final.checkId} сценарий называет обязательной`
        : 'красный в изменённом замыкании на финальном дереве',
      ...(inside.length > 0 ? { tests: inside } : {}),
    };
  }
  if (base === undefined)
    return { kind: 'need-base', why: 'красный вне изменения — нужен прогон базы' };
  // Финал без имён против базы без имён — правило «неразобранный вне замыкания» как было: устарел.
  if (base === 'unnamed' && open.length > 0) return unnamedBase(input);
  // Красный без имён, база зелёная: дефект или сбой окружения — решает один перепрогон финала.
  if (base === 'green' && open.length === 0) {
    const again = unnamedRerun(input);
    if (again) return again;
  }
  // F12: слово повтора базы о красных дельты. Назвал красным — нестабилен на базе; судятся остальные.
  const words = base === 'unnamed' ? new Map<Failing, BaseWord>() : baseWords(input, open, base);
  const unstable = open.filter((t) => words.get(t)?.red === true);
  const note =
    unstable.length > 0
      ? `${UNSTABLE}: ${unstable[0]?.name ?? ''}${unstable.length > 1 ? ` +${unstable.length - 1}` : ''}`
      : '';
  const judged = open.filter((t) => !unstable.includes(t));
  if (unstable.length > 0 && judged.length === 0) return { kind: 'class', red: 'flaky', why: note };
  const staleOnBase =
    base !== 'green' &&
    (judged.length > 0
      ? base !== 'unnamed' && judged.every((t) => base.some((b) => sameRun(b, t)))
      : base === 'unnamed');
  if (staleOnBase)
    return {
      kind: 'class',
      red: 'stale',
      why: `красный и на базе, вне изменения — только в итоговый отчёт${note ? `; ${note}` : ''}`,
    };
  const added = judged.filter(
    (t) => base === 'green' || (Array.isArray(base) && !base.some((b) => sameRun(b, t))),
  );
  const said = added.map((t) => words.get(t)).find((w) => w !== undefined && !w.red);
  return {
    kind: 'class',
    red: 'defect',
    why: `на базе этот тест не красный — красный внесён задачей${said && !said.red ? `; ${said.why}` : ''}`,
    ...(added.length > 0 ? { tests: added } : {}),
  };
}

const UNSTABLE = 'красный и на повторе базы — нестабилен на базе, не внесён задачей';

/** Слово повтора базы о тесте (F12): красный — нестабилен на базе; иначе — почему это дефект. */
type BaseWord = { red: true } | { red: false; why: string };

/** Начало первого повтора финала, назвавшего тест красным (подтвердившего его); нет — `undefined`. */
function confirmedAt(retries: readonly CheckRecord[], t: Failing): number | undefined {
  const at = retries.filter((r) => r.failing.some((f) => sameTest(f, t))).map((r) => r.startedAt);
  return at.length > 0 ? Math.min(...at) : undefined;
}

/**
 * Повторы на дереве базы, что говорят о тесте (F12): ключ базы, разряд `retry`, начаты после записи
 * базы И после повтора финала, подтвердившего тест красным — повтор базы прежнего финала или другой
 * задачи на том же ключе о нём не говорит (один красный повтор не освобождает тест навсегда); и
 * прогнали его файл (файл в argv) или назвали сам тест. Красный файла целиком и тест без файла
 * повтором файла не судятся.
 */
function baseRetriesFor(
  input: RedInput,
  t: Failing,
  retries: readonly CheckRecord[],
): CheckRecord[] {
  const { base } = input;
  const file = t.file;
  const after = confirmedAt(retries, t);
  if (!base || !input.baseRetry || file === undefined || fileLevel(t) || after === undefined)
    return [];
  return input.baseRetry.runs.filter(
    (r) =>
      r.key === base.key &&
      r.grade === 'retry' &&
      r.startedAt > base.startedAt &&
      r.startedAt > after &&
      ([...r.failing, ...(r.passing ?? [])].some((p) => sameTest(p, t)) ||
        r.argv.some((a) => sameFileTail(a, file))),
  );
}

/**
 * Слово повтора базы о красных финала вне изменения, которых нет в записи базы (F12). Один такой
 * повтор окончателен: назвал тест красным — нестабилен на базе; иначе — дефект с причиной: зелёный на
 * файле теста (имена прошедших не нужны — раннер их может не печатать), без вердикта, красный файлом
 * целиком или не этим тестом — правило до F12. Красный и в записи базы — устарел, не «нестабилен».
 */
function baseWords(
  input: RedInput,
  open: readonly Failing[],
  base: Failing[] | 'green',
): Map<Failing, BaseWord> {
  const retries = retriesAfter(input);
  const words = new Map<Failing, BaseWord>();
  for (const t of open) {
    if (base !== 'green' && base.some((b) => sameRun(b, t))) continue;
    const runs = baseRetriesFor(input, t, retries);
    if (runs.length === 0) continue;
    if (runs.some((r) => r.failing.some((f) => sameTest(f, t)))) {
      words.set(t, { red: true });
      continue;
    }
    const last = runs.reduce((a, b) => (b.startedAt > a.startedAt ? b : a));
    const v = last.verdict;
    const why =
      v.kind === 'pass' || v.kind === 'pass-flaky'
        ? `повтор базы ${last.id} зелёный на файле теста`
        : v.kind === 'no-verdict'
          ? `повтор базы ${last.id} без вердикта (${v.reason})`
          : last.failing.some(fileLevel)
            ? `повтор базы ${last.id} красный файлом целиком, не этим тестом`
            : `повтор базы ${last.id} красный, но не этим тестом`;
    words.set(t, { red: false, why });
  }
  return words;
}

/**
 * Повтор дельты (F10, 04:60-61): до класса «дефект» красные финала, которых нет на базе (внутри
 * изменения — все открытые), повторяются по имени. Не повторяется: проверка без повтора (`retry`
 * нет), итог раннера не сходится с именами (A1r2-F04 — повтор названных спрятал бы неназванный),
 * имя читается раннером как флаг; тест дельты, уже названный повтором после финала, второго круга не
 * получает (снова — только выбранные повтором и не названные).
 * Красные вне изменения при неизвестной базе — сначала база: без неё дельту не назвать.
 */
function deltaRetry(
  input: RedInput,
  open: readonly Failing[],
  outside: (t: Failing) => boolean,
  base: Failing[] | 'green' | 'unnamed' | undefined,
): RedOutcome | null {
  const { final } = input;
  if (!input.retry || final.failing.length === 0) return null;
  if (final.failedCount === undefined || final.failedCount !== final.failing.length) return null;
  const inside = open.filter((t) => input.scenarioRequired || !outside(t));
  const out = open.filter((t) => !inside.includes(t));
  if (out.length > 0 && base === undefined)
    return {
      kind: 'need-base',
      why: 'красный вне изменения — нужен прогон базы, чтобы назвать дельту',
    };
  if (out.length > 0 && base === 'unnamed') return null;
  const absent = out.filter(
    (t) => base === 'green' || (Array.isArray(base) && !base.some((b) => sameRun(b, t))),
  );
  // Красный файла целиком по имени не выбрать (F11): в повтор идут только тесты; файл доказывает
  // повтор теста этого файла (`retriedGreen`), иначе он судится базой.
  const delta = open.filter((t) => (inside.includes(t) || absent.includes(t)) && !fileLevel(t));
  if (delta.length === 0 || delta.some((t) => t.name.startsWith('-'))) return null;
  const retries = retriesAfter(input);
  // Повтор назвал файл от каталога пакета — сверка по хвосту, как у `retriedGreen`.
  const seen = (t: Failing): boolean =>
    retries.some((r) =>
      [...r.failing, ...(r.passing ?? [])].some(
        (p) => sameTest(p, t) || (childOf(t, p) && selects(r, t)),
      ),
    );
  // Круг один НА ТЕСТ. Ни один не назван — повтор всей дельты. Иначе снова просятся только тесты, что
  // повтор ВЫБРАЛ и не назвал: кусок умер без вердикта (команда не влезла, раннер упал), а другие
  // куски ответили (rr-l-01 real2: 48 тестов мёртвого куска ушли в «дефект»). Тест, которого не
  // выбрал ни один повтор (вне пакетов шаблона, один длиннее строки), повторить нельзя — он идёт в
  // класс, а не просится каждый круг до отказа `record-missing` без имён.
  const unseen = delta.filter((t) => !seen(t));
  const asked = retriesAfter(input, true);
  const again =
    unseen.length === delta.length
      ? unseen
      : unseen.filter((t) => asked.some((r) => selects(r, t)));
  if (again.length > 0)
    return {
      kind: 'retry',
      tests: again,
      why: `дельта с базой: ${again[0]?.name ?? ''}${again.length > 1 ? ` +${again.length - 1}` : ''} — повтор по имени до класса`,
    };
  return baseConfirm(input, absent, retries);
}

/**
 * Повтор на базе (F12): красный вне изменения, которого нет в записи базы и который повтор финала
 * снова назвал красным, — улика несимметрична (два красных на финале против одного зелёного на базе),
 * а нестабильный на самой базе тест иначе считался внесённым задачей (rr-s-01 mr-state). До класса
 * «дефект» его ФАЙЛ прогоняется на дереве базы целиком, без фильтра имён — в условиях записи базы:
 * красный только в одиночку (зависит от порядка) — не нестабильность. Один круг: тест, о котором уже
 * есть повтор базы после подтвердившего повтора финала (`baseRetriesFor`), не просится снова — слово
 * повтора окончательно. Поля `baseRetry` нет (раннер без фильтра файлов) — правило F10. Внутри
 * изменения и у обязательной по сценарию проверки — правило F10 как было (их нет в `absent`).
 */
function baseConfirm(
  input: RedInput,
  absent: readonly Failing[],
  retries: readonly CheckRecord[],
): RedOutcome | null {
  if (!input.baseRetry || !input.base) return null;
  const ask = absent.filter(
    (t) =>
      !fileLevel(t) &&
      t.file !== undefined &&
      confirmedAt(retries, t) !== undefined &&
      baseRetriesFor(input, t, retries).length === 0,
  );
  if (ask.length === 0) return null;
  return {
    kind: 'retry-base',
    tests: ask,
    why: `красный дважды на финале и не красный на базе: ${ask[0]?.name ?? ''}${ask.length > 1 ? ` +${ask.length - 1}` : ''} — прогон его файла на базе до класса`,
  };
}
