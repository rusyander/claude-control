/**
 * Плечо этапа 18 харнесса доказательства (WP13): делегирование куска другому CLI на своей модели
 * (`--delegate claude-local|qwen-local`) и принудительная передача между частями (`--force-handoff`).
 *
 * Здесь — чистые части: разбор флагов, отказы до стенда, наложение настройки ядра ОДНОРАЗОВОГО дома
 * (`lead.defaults.delegation` + `routes.localOwn` с классом способности своей модели — настоящий
 * `~/.claude*` и дом работающего ядра сюда не попадают никогда), правка деления человеком и три блока
 * run.json по журналам задачи: `delegation` (строки суда, ступень возврата, счёт экономии), `handoff`
 * (часть B получила правку части A) и `parts` (CLI по частям). Каждый блок несёт свои пункты ✓/✗;
 * `verifyRun` читает их из готового run.json и ничего не пересчитывает — по ней же судит CLI
 * `node tools/qa/proof/delegation.mjs verify <run.json>` (код 1, если хоть один пункт красный).
 *
 * Модуль без статических импортов TS: его грузят и тесты дорог без strip-types. Счёт экономии
 * (`economy/delegate/ledger.ts`) приходит снаружи (`ledger` = `{ ledgerPiecesOf, savingLedger }`).
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fusionBlockOf } from './fusion.mjs';
import { SINGLE_TASK_ROADS } from './single-task-roads.mjs';

/** Значения `--delegate`: какой CLI берёт механику на своей модели (маршрут — всегда `local:own`). */
export const DELEGATE_CHOICES = Object.freeze({
  'claude-local': Object.freeze({ adapter: 'claude' }),
  'qwen-local': Object.freeze({ adapter: 'qwen' }),
});
/** Класс своей модели (A7 плана: Qwen3.8-27B UD-Q4_K_XL — `light`); поставщик класса своей модели не знает. */
export const DELEGATE_OWN_CAPABILITY = 'light';
export const DELEGATE_ROUTE_ID = 'local:own';
/** Роль в разрешении делегату: механика (реализацию включает только `delegation.implement`). */
export const DELEGATE_ROLES = Object.freeze(['mechanical']);
/** Роли, которые вообще может нести делегат (`DELEGATE_GRANT_ROLES`, без `plan` из `ROUTE_GRANT_ROLES`); ведущие роли — только у D (P195). */
const DELEGATE_CARRIED = new Set(['mechanical', 'implement', 'cross-review']);

// ── флаги ────────────────────────────────────────────────────────────────────────────────────

/**
 * Достаёт флаги этапа 18 из argv ДО общего разбора (`parseRunFlags` их не знает и назвал бы
 * неизвестными): `{ argv, flags }` с остатком аргументов или `{ refused }`.
 */
export function extractDelegationFlags(argv) {
  const rest = [];
  const flags = { delegate: null, forceHandoff: false, fusion: false };
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--delegate' || a === '--force-handoff' || a === '--fusion') {
      if (seen.has(a)) return { refused: `${a} назван дважды` };
      seen.add(a);
    }
    if (a === '--delegate') {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) return { refused: '--delegate: нет значения' };
      // Только собственные ключи: `constructor` и `__proto__` из argv не должны сойти за выбор (F-145).
      if (!Object.hasOwn(DELEGATE_CHOICES, v))
        return {
          refused: `--delegate ${v}: нужно ${Object.keys(DELEGATE_CHOICES).join(' или ')}`,
        };
      flags.delegate = v;
      i += 1;
    } else if (a === '--force-handoff') flags.forceHandoff = true;
    else if (a === '--fusion') flags.fusion = true;
    else rest.push(a);
  }
  return { argv: rest, flags };
}

/**
 * Отказ до стенда (код 2) или `null`. Делегат и передача идут одним прогоном на одну задачу: пара
 * эталона, своя модель целиком, «один агент», задача настоящего репозитория и порча эталона им не
 * родня; `--intervene` разрешён — делегирование и вмешательства человека живут в одной задаче (R4).
 */
export function delegationRefusal({ flags, opts, stop, kind, road }) {
  // Плечо судит журнал одной задачи: группа и входящие разошлись бы по многим (F-129); передача без
  // делегата судит журнал одной задачи так же (F-451).
  const arm = flags.delegate ? '--delegate' : flags.forceHandoff ? '--force-handoff' : null;
  if (arm && road !== undefined && !SINGLE_TASK_ROADS.has(road))
    return `${arm} идёт только дорогами ${[...SINGLE_TASK_ROADS].join(', ')}, не ${road}`;
  if (flags.delegate) {
    const why = (f) => `--delegate не идёт с ${f}: это плечо одно`;
    if (opts.localOwn)
      return `${why('--local-own')} (там вся задача на своей модели, здесь только механика)`;
    if (opts.pair !== undefined) return why('--pair');
    if (opts.mechCeiling) return why('--mech-ceiling');
    if (opts.preset === 'solo') return why('--preset solo');
    if (opts['repo-task'] !== undefined) return why('--repo-task');
    if (opts.sabotage) return why('--sabotage');
    // Сухой план из одного куска `implement` ничего не отдаёт (суд: «implement is off», путей нет) —
    // сухому делегату нужен план с кусками механики (`--dry-mech-plan`), иначе прогон краснеет вхолостую.
    if (opts.dry && !opts.dryMechPlan)
      return '--delegate в сухом прогоне нужен план с кусками механики: добавьте --dry-mech-plan (план из одного куска ничего не отдаёт)';
    if (kind === 'review') return '--delegate: у задачи-ревью нет куска механики';
  }
  // Конфликты `--delegate` касаются и `--force-handoff` (F-454): передача судит части одной правки в
  // своей задаче, а пара эталона, своя модель целиком, порча и задача репозитория — другие плечи.
  if (flags.forceHandoff && !flags.delegate) {
    const why = (f) => `--force-handoff не идёт с ${f}: это плечо одно`;
    if (opts.localOwn) return why('--local-own');
    if (opts.mechCeiling) return why('--mech-ceiling');
    if (opts.preset === 'solo') return why('--preset solo');
    if (opts['repo-task'] !== undefined) return why('--repo-task');
    if (opts.sabotage) return why('--sabotage');
  }
  if (flags.fusion) {
    // Планировщик кандидатов — CLI делегата на своей модели: другого второго провайдера одноразовый дом
    // стенда не имеет (входы чужих CLI человека ему не отдаются), поэтому слияние без делегата не идёт.
    if (!flags.delegate)
      return '--fusion идёт только с --delegate claude-local|qwen-local: планировщик кандидатов — этот CLI на local:own (на стенде нет другого второго провайдера)';
  }
  if (flags.forceHandoff) {
    if (stop !== 'mr' || kind !== 'code')
      return `--force-handoff судит части одной правки: нужна задача с кодом и остановкой mr (у этой ${kind}/${stop})`;
    if (opts.pair !== undefined) return '--force-handoff не идёт с --pair: это плечо одно';
  }
  return null;
}

/** Каталог плеча: прогоны этапа 18 не смешиваются с прочими. */
export function delegateArmOf({ dry, delegate, forceHandoff, fusion }) {
  const base = delegate ? 'delegate' : forceHandoff ? 'handoff' : null;
  if (!base) return null;
  const arm = fusion ? `${base}-fusion` : base;
  return dry ? `${arm}-dry` : arm;
}

/**
 * Блок `flags` run.json: что из этапа 18 включено — заморозка эталона их видит. Ключ `fusion` — только у
 * прогона со слиянием: у прочих блок `flags` остаётся таким, каким был до флага.
 */
export function delegationFlagsOf(flags) {
  return {
    delegate: flags.delegate ?? null,
    forceHandoff: flags.forceHandoff === true,
    ...(flags.fusion === true ? { fusion: true } : {}),
  };
}

// ── наложение настройки ядра ─────────────────────────────────────────────────────────────────

/**
 * Наложение дома ядра стенда: `lead.defaults.delegation` (включено на уровне 2, одно разрешение —
 * CLI делегата на `local:own`, роль механика) и `routes.localOwn` из `local.overlay` с классом
 * способности у каждой модели (своей модели класс называет человек — поставщик его не знает).
 */
export function delegationOverlay({
  delegate,
  localOverlay,
  capability = DELEGATE_OWN_CAPABILITY,
  fusion = null,
}) {
  const choice = Object.hasOwn(DELEGATE_CHOICES, delegate) ? DELEGATE_CHOICES[delegate] : null;
  if (!choice) throw new Error(`delegationOverlay: делегат ${delegate} неизвестен`);
  const own = localOverlay?.routes?.localOwn;
  if (!own?.models?.length) throw new Error('delegationOverlay: нет routes.localOwn.models');
  return {
    routes: { localOwn: { ...own, models: own.models.map((m) => ({ ...m, capability })) } },
    lead: {
      defaults: {
        delegation: {
          enabled: true,
          implement: false,
          allow: [
            { adapter: choice.adapter, route: DELEGATE_ROUTE_ID, roles: [...DELEGATE_ROLES] },
          ],
          // Класс ведущего (D — Claude) берётся из фактов CLI; своей модели класс назвала `routes.localOwn`.
          capabilities: [],
          keepDraft: false,
        },
        // Слияние планов (`--fusion`): настройка уже разобрана схемой контрактов (`fusionSettingOf`).
        ...(fusion ? { fusion } : {}),
      },
    },
  };
}

// ── правка деления: передача между частями ───────────────────────────────────────────────────

/** Пакет пути: `packages/<x>` и подобные, иначе первый сегмент. */
const groupOf = (p) =>
  /^((?:packages|apps|services|tools)\/[^/]+)\//.exec(p)?.[1] ?? p.split('/')[0] ?? p;
/** Предел длины имени единицы в `edit-split` (`line(200)`) и запас под `-callers-NNN`. */
const NAME_STEM_MAX = 180;
/** Начало имени для части: не рвёт суррогатную пару посреди знака. */
const shortName = (name) => {
  if (name.length <= NAME_STEM_MAX) return name;
  const cut = name.slice(0, NAME_STEM_MAX);
  return /[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut;
};
/** Пакет с объявлением (подпись) — общая библиотека; от него зависят вызывающие. */
const SIGNATURE_PKG = /(^|\/)(core-lib|lib|core|common|shared|types)(\/|$)/i;

/**
 * Правка человека (`edit-split`) для передачи между частями: единица, где подпись и вызывающие вместе
 * (пути из ≥ 2 пакетов), делится — пути вызывающих уходят в новую часть `<имя>-callers` с зависимостью
 * от части подписи. Часть B обязана взять правку части A: ветка от ветки (02:73). Деление, где подпись
 * и вызывающие уже в разных частях (или всё в одном пакете), правки не просит — `null`.
 * Вход — единицы вида `view.split.units`; выход — поля команды `edit-split` и описание переноса.
 */
export function splitHandoffEdit(units) {
  const names = new Set(units.map((u) => u.name));
  for (const u of units) {
    const groups = [...new Set(u.ownedPaths.map(groupOf))];
    if (groups.length < 2) continue;
    const signature = groups.find((g) => SIGNATURE_PKG.test(g)) ?? groups[0];
    const mine = u.ownedPaths.filter((p) => groupOf(p) === signature);
    const callers = u.ownedPaths.filter((p) => groupOf(p) !== signature);
    // Имя части — не длиннее `line(200)` схемы `edit-split`: длинное имя единицы урезается под суффикс (F-452).
    const stem = shortName(u.name);
    let to = `${stem}-callers`;
    for (let n = 2; names.has(to); n += 1) to = `${stem}-callers-${n}`;
    // Единицы вида задачи несут `repoKey` (`split.proposed`), команда ядра принимает его как `repo` (F-109).
    const edit = (x) => ({
      name: x.name,
      ownedPaths: [...x.ownedPaths],
      deps: [...x.deps],
      repo: x.repoKey ?? x.repo ?? null,
      contract: x.contract,
    });
    const edited = units.map((x) => (x === u ? { ...edit(x), ownedPaths: mine } : edit(x)));
    edited.push({
      name: to,
      ownedPaths: callers,
      deps: [u.name],
      // Вызывающие остаются в репозитории единицы, из которой вынесены (F-110).
      repo: edit(u).repo,
      contract: u.contract,
    });
    return { units: edited, moved: { from: u.name, to, signature: mine, callers } };
  }
  return null;
}

// ── журналы ──────────────────────────────────────────────────────────────────────────────────

/**
 * Строки журналов прогона: задача и её дети XL (`children/<id>/`), по порядку каталогов. Каждая строка
 * несёт `journal` — чей она (`'task'` или id ребёнка): `seq` у каждого журнала свой, и причину возврата
 * (`cause.seq`) без метки находили в чужом журнале (F-85). Оборванная ПОСЛЕДНЯЯ строка (ядро убито
 * посреди записи, как у читателя журнала ядра) пропускается; битая строка в середине — ошибка с
 * названием файла и строки, а не молчаливая потеря (F-131).
 */
export function journalLinesOf(runDir) {
  const journals = [{ id: 'task', file: join(runDir, 'task', 'journal.jsonl') }];
  const kids = join(runDir, 'children');
  if (existsSync(kids))
    for (const id of readdirSync(kids).sort())
      journals.push({ id, file: join(kids, id, 'journal.jsonl') });
  return journals
    .filter((j) => existsSync(j.file))
    .flatMap((j) => {
      // Номер строки — в файле, а не в массиве без пустых строк (F-453).
      const raw = readFileSync(j.file, 'utf8')
        .split('\n')
        .map((text, i) => ({ text, no: i + 1 }))
        .filter((r) => r.text);
      return raw.flatMap(({ text, no }, i) => {
        try {
          return [{ ...JSON.parse(text), journal: j.id }];
        } catch (error) {
          if (i === raw.length - 1) return [];
          throw new Error(`журнал ${j.file}: строка ${no} не разобрана (${error.message})`, {
            cause: error,
          });
        }
      });
    });
}

/** Пути изменённых файлов из `final.diff` итога (`diff --git a/<путь> b/<путь>`). */
export function diffPathsOf(text) {
  return [...String(text ?? '').matchAll(/^diff --git (.+)$/gm)].map((m) => newPathOfHeader(m[1]));
}

const GIT_ESCAPES = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, '"': 34, '\\': 92 };

/**
 * Путь в кавычках git: восьмеричные байты (`\303\251`) и обычные escape-последовательности. Копия
 * `unquoteGitPath` ядра (`apps/core/src/lib/git-path/git-path.ts`; инструменты не импортируют код ядра):
 * тело читается по кодовым точкам, не по единицам UTF-16 — эмодзи не рвётся на половинки (F-02, F-448).
 */
function unquoteGitPath(token) {
  if (token.length < 2 || !token.startsWith('"') || !token.endsWith('"')) return token;
  const bytes = [];
  const body = token.slice(1, -1);
  const push = (ch) => bytes.push(...Buffer.from(ch, 'utf8'));
  const charAt = (i) => String.fromCodePoint(body.codePointAt(i));
  let i = 0;
  while (i < body.length) {
    const ch = charAt(i);
    i += ch.length;
    if (ch !== '\\') {
      push(ch);
      continue;
    }
    const octal = /^[0-3][0-7]{2}/.exec(body.slice(i, i + 3));
    if (octal) {
      bytes.push(Number.parseInt(octal[0], 8));
      i += 3;
    } else if (i >= body.length) bytes.push(92);
    else {
      const next = charAt(i);
      i += next.length;
      const code = GIT_ESCAPES[next];
      if (code === undefined) push(next);
      else bytes.push(code);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

/**
 * Новый путь из заголовка `diff --git <a> <b>`: с пробелами в имени (`a/x y b/x y`), у переименования
 * (берётся путь после — до него файла уже нет) и в кавычках git (юникод и спецсимволы) (F-456).
 */
function newPathOfHeader(rest) {
  let second;
  if (rest.startsWith('"')) {
    // Закрывающая кавычка — первая не экранированная: байт после `\` пропускается целиком, иначе
    // имя, кончающееся обратной чертой (`"a/x\\"`), съедало кавычку своей же половины (FP-7).
    let end = 1;
    while (end < rest.length && rest[end] !== '"') end += rest[end] === '\\' ? 2 : 1;
    second = rest.slice(end + 2);
  } else if (rest.includes(' "b/')) second = rest.slice(rest.indexOf(' "b/') + 1);
  else {
    // Без кавычек: путь не менялся — две половины равны; иначе переименование — по последнему " b/".
    const half = (rest.length - 5) / 2;
    second =
      Number.isInteger(half) && half > 0 && rest.slice(2, 2 + half) === rest.slice(5 + half)
        ? rest.slice(3 + half)
        : rest.slice(rest.lastIndexOf(' b/') + 1);
  }
  return unquoteGitPath(second).replace(/^b\//, '');
}

const decisions = (lines, cls) =>
  lines.flatMap((l, at) =>
    l?.kind === 'decision' && l.data?.class === cls ? [{ ...l, at, out: l.data.output ?? {} }] : [],
  );

/** Строки суда `delegate`: вердикт, трудность, пол, причины — по порядку записи. */
export function judgeRowsOf(lines) {
  return decisions(lines, 'delegate').map((l) => ({
    at: l.at,
    unitId: l.unitId ?? null,
    stepId: l.stepId ?? null,
    verdict: l.out.verdict ?? null,
    difficulty: l.out.difficulty ?? null,
    floor: l.out.floor ?? null,
    reasons: l.data.reasons ?? [],
  }));
}

/** Ступень, на которой делегат провалился: по строке причины (`cause.seq`) и по пометке `(L<n>)`. */
function failedRungOf(lines, delegated, back) {
  const cause = back.out.cause ?? {};
  // `seq` — порядковый номер внутри ОДНОГО журнала: причину ищем в журнале строки возврата (F-85).
  const mine = (l) => l?.journal === back.journal;
  const target = lines.find((l) => mine(l) && l?.seq === cause.seq);
  const between = lines.slice(delegated.at, back.at).filter(mine);
  const marked =
    /\((L[1-5])\)/.exec(JSON.stringify(target ?? '')) ??
    between.map((l) => /\((L[1-5])\)/.exec(JSON.stringify(l))).find(Boolean);
  let rung = marked?.[1] ?? null;
  if (!rung && target?.kind?.startsWith('check.')) rung = 'L1';
  if (!rung && target?.kind === 'step.ended') rung = 'ended';
  return { rung, causeSeq: cause.seq ?? null, causeKind: target?.kind ?? null };
}

/** Строки суда `tier` с делегатом и возвраты на D (`delegated-failure`) — по единицам. */
export function delegatedPiecesOf(lines) {
  const stepInfo = new Map();
  for (const l of lines)
    if (l?.kind === 'step.started')
      stepInfo.set(l.data.stepId, {
        unitId: l.data.unitId,
        stepKind: l.data.stepKind,
        stepDefId: l.data.stepDefId,
        round: l.data.round,
      });
  const tiers = decisions(lines, 'tier').map((l) => ({ ...l, step: stepInfo.get(l.stepId) }));
  const pieces = new Map();
  for (const t of tiers) {
    const unitId = t.step?.unitId ?? t.unitId;
    if (!unitId) continue;
    if (t.out.delegated === true) {
      const piece = pieces.get(unitId) ?? {
        unitId,
        adapter: t.out.adapter ?? null,
        route: t.out.route ?? null,
        model: t.out.model ?? null,
        role: t.out.role ?? null,
        stepDefId: t.step?.stepDefId ?? null,
        delegatedAt: t.at,
        returned: false,
        failedRung: null,
        redelegated: false,
      };
      if (piece.returned) piece.redelegated = true;
      pieces.set(unitId, piece);
    } else if (t.out.cause?.why === 'delegated-failure' && pieces.has(unitId)) {
      const piece = pieces.get(unitId);
      if (!piece.returned) {
        const delegated = tiers.find((x) => x.at === piece.delegatedAt);
        piece.returned = true;
        piece.returnedTo = { adapter: t.out.adapter ?? null, route: t.out.route ?? null };
        piece.failedRung = failedRungOf(lines, delegated, t);
      }
    }
  }
  return [...pieces.values()];
}

/**
 * Порядок строк ПО ШАГУ (P200): решение `delegate` шага записано раньше его строки `tier`, а строка `tier`
 * — раньше сеанса шага. По шагу, не по общей ленте: после смерти ядра (вмешательство `core-kill`) новое
 * ядро пересуждает уровни ДРУГИХ шагов между строками этого, а прикреплённый сеанс (`loop.reattach`)
 * новой строки `session.started` не пишет — общий порядок «delegate, tier, session подряд» там ложно краснел.
 */
function decisionOrderProblems(lines) {
  const problems = [];
  const stepOf = (l) => l.stepId ?? l.data?.stepId ?? null;
  lines.forEach((l, i) => {
    if (l?.kind !== 'decision' || l.data?.class !== 'delegate') return;
    const step = stepOf(l);
    if (!step) {
      problems.push(`delegate #${i}: у строки нет шага`);
      return;
    }
    const tier = lines.findIndex(
      (x, j) => j > i && x?.kind === 'decision' && x.data?.class === 'tier' && stepOf(x) === step,
    );
    if (tier < 0) {
      problems.push(`delegate #${i}: у шага ${step} нет строки tier после решения`);
      return;
    }
    const early = lines.findIndex(
      (x, j) => j < tier && x?.kind === 'session.started' && stepOf(x) === step,
    );
    if (early >= 0)
      problems.push(
        `delegate #${i}: сеанс шага ${step} открыт (#${early}) раньше строки tier (#${tier})`,
      );
  });
  return problems;
}

const finite = (n) => typeof n === 'number' && Number.isFinite(n);

/**
 * Маршрут без окна D: только своя модель на машине (`local:own`, `DELEGATE_ROUTE_ID`), а не любой `local:…` —
 * одно правило для счёта и вида ядра (`economy/delegate/view.ts`, F-457).
 */
export const isOfflineRoute = (routeId) => routeId === DELEGATE_ROUTE_ID;

/**
 * Цена куска на верхнем выборе D (`topEstimate(unitId)` блока `delegation`) — та, что считает ядро
 * для вида задачи (`delegationViewOf`, блок `delegation.saving` вида задачи): вид отдаёт
 * по куску знаковую экономию, а расходы по статьям тот же журнал даёт при нулевой цене верха, поэтому
 * верх = экономия + делегат + повтор + ревью. Своей оценки здесь нет. Хоть один кусок вид не оценил
 * (`saving.unpriced`, нечем измерить верх) или не показал — функции нет (`null`): частичный итог
 * выдал бы неоценённый кусок за убыточный. Отдельных проверок на `unpriced` и на число кусков
 * нет: вид строит `saving.pieces` только из оценённых кусков журнала (`delegationViewOf`), поэтому
 * неоценённый кусок в виде не показан и поиск `shown` ниже отказывает. `ledger` — `{ ledgerPiecesOf }` ядра, `viewOf` —
 * `delegationViewOf` ядра.
 */
export function topEstimateOf(lines, { ledger, viewOf }) {
  if (!ledger || !viewOf) return null;
  const view = viewOf(lines, isOfflineRoute);
  if (!view) return null;
  const costs = ledger.ledgerPiecesOf(lines, () => 0, isOfflineRoute);
  if (costs.length === 0) return null;
  const top = new Map();
  for (const c of costs) {
    const shown = view.saving.pieces.find((p) => p.unitId === c.unitId);
    if (!shown || !finite(shown.saving)) return null;
    top.set(c.unitId, shown.saving + c.delegateCost + c.redoCost + c.reviewCost);
  }
  return (unitId) => top.get(unitId) ?? 0;
}

/**
 * Блок `delegation`: строки суда, куски у делегата, ступень возврата и счёт экономии. `ledger` —
 * `{ ledgerPiecesOf, savingLedger }` ядра; `topEstimate(unitId)` — цена куска на верхнем выборе D
 * (нет — экономия не считается, остаются расходы по статьям: оценку ведёт ядро, не журнал).
 */
export function delegationBlockOf(
  lines,
  { delegate, real = false, ledger = null, topEstimate = null },
) {
  const want = DELEGATE_CHOICES[delegate];
  const judge = judgeRowsOf(lines);
  const pieces = delegatedPiecesOf(lines);
  const order = decisionOrderProblems(lines);
  let ledgerBlock = null;
  if (ledger) {
    const raw = ledger.ledgerPiecesOf(lines, topEstimate ?? (() => 0), isOfflineRoute);
    const saving = topEstimate ? ledger.savingLedger(raw) : null;
    ledgerBlock = {
      topEstimateKnown: Boolean(topEstimate),
      pieces: raw.map((p) => ({
        unitId: p.unitId,
        route: p.route,
        delegateCost: p.delegateCost,
        redoCost: p.redoCost,
        reviewCost: p.reviewCost,
        returned: p.returned,
        ...(saving ? { saving: saving.pieces.find((s) => s.unitId === p.unitId)?.saving } : {}),
      })),
      ...(saving ? { total: saving.total, lines: saving.lines } : {}),
    };
  }
  const rows = [];
  const row = (what, ok, detail = '', extra = {}) =>
    rows.push({ what, ok: Boolean(ok), detail, ...extra });
  row(
    'суд delegate вынес строки',
    judge.length > 0,
    judge.length
      ? `${judge.length}: ${judge.map((j) => j.verdict).join(', ')}`
      : 'ни одной строки: настройка не дошла до суда',
  );
  // Настоящий план может не дать куска механики — тогда доказывать нечего (как пара без механики).
  const applicable = !(real && pieces.length === 0 && judge.length > 0);
  row(
    `кусок отдан делегату (${delegate})`,
    pieces.length > 0,
    pieces.length
      ? pieces.map((p) => `${p.unitId}: ${p.adapter}/${p.route}/${p.model}`).join('; ')
      : `ни одного: ${[...new Set(judge.flatMap((j) => j.reasons))].slice(0, 3).join('; ') || 'суд не отдал'}`,
    applicable ? {} : { measured: false },
  );
  row(
    'делегат — названный CLI на local:own',
    pieces.every((p) => p.adapter === want?.adapter && String(p.route).includes(DELEGATE_ROUTE_ID)),
    pieces
      .filter((p) => p.adapter !== want?.adapter || !String(p.route).includes(DELEGATE_ROUTE_ID))
      .map((p) => `${p.unitId}: ${p.adapter}/${p.route}`)
      .join('; '),
  );
  row(
    'делегат несёт только свои роли, ведущие остаются на D',
    pieces.every((p) => DELEGATE_CARRIED.has(p.role)),
    pieces
      .filter((p) => !DELEGATE_CARRIED.has(p.role))
      .map((p) => `${p.unitId}: роль ${p.role}`)
      .join('; '),
  );
  row('решение записано раньше строки tier и сеанса', order.length === 0, order.join('; '));
  const returned = pieces.filter((p) => p.returned);
  row(
    'возвращённый кусок называет ступень и не отдаётся снова',
    returned.every((p) => p.failedRung?.rung && !p.redelegated),
    returned
      .map(
        (p) =>
          `${p.unitId}: ${p.failedRung?.rung ?? 'ступень не названа'}${p.redelegated ? ', отдан снова' : ''}`,
      )
      .join('; ') || 'возвратов нет',
  );
  if (ledgerBlock) {
    const bad = ledgerBlock.pieces.filter(
      (p) =>
        ![p.delegateCost, p.redoCost, p.reviewCost].every((n) => finite(n) && n >= 0) ||
        (String(p.route).includes(DELEGATE_ROUTE_ID) && p.delegateCost !== 0),
    );
    row(
      'счёт экономии: по куску на отданную единицу, расходы по статьям, своя модель окна не тратит',
      ledgerBlock.pieces.length === pieces.length && bad.length === 0,
      `кусков ${ledgerBlock.pieces.length} из ${pieces.length}${bad.length ? `; негодные: ${bad.map((p) => p.unitId).join(', ')}` : ''}${ledgerBlock.total === undefined ? '; цена верхнего выбора не измерена' : `; итог ${ledgerBlock.total}`}`,
    );
  } else row('счёт экономии прочитан', false, 'счёт ядра не подан сборщику');
  return {
    delegate,
    adapter: want?.adapter ?? null,
    real,
    judge,
    pieces,
    ledger: ledgerBlock,
    rows,
    passed: rows.every((r) => r.ok || r.measured === false),
  };
}

const toSlashes = (path) => path.replace(/\\/g, '/').replace(/^\.\//, '');

/** Любое число каталогов (`**` + `/` в маске). */
const ANY_DIRS = '(?:.*/)?';

/** Класс `[…]` → класс RegExp без `/`; незакрытая `[` — буква (как `charClass` ядра). */
function globClass(glob, from) {
  let i = from + 1;
  let negate = false;
  if (glob[i] === '!' || glob[i] === '^') {
    negate = true;
    i += 1;
  }
  let body = '';
  if (glob[i] === ']') {
    body += '\\]';
    i += 1;
  }
  for (; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === ']') return { source: `[${negate ? '^/' : ''}${body}]`, end: i };
    if (ch === '/') return null;
    body += ch === '\\' || ch === '^' || ch === '[' ? `\\${ch}` : ch;
  }
  return null;
}

/**
 * Маска своих путей единицы — копия `compile` режима `rooted` из `apps/core/src/lib/glob/glob.ts` (этот
 * модуль без статических импортов TS, см. шапку): `**` с косой чертой после — любое число каталогов, `**` в конце — всё, `*` и
 * `?` внутри имени, `[…]`; маска покрывает и всё под собой (`src/api` = `src/api/**`). Сходство с
 * ядром держит тест на выборке масок (F-86, F-453).
 */
export function rootedGlobRe(glob) {
  let clean = toSlashes(glob).replace(/\/+$/, '');
  clean = clean.replace(/^\/+/, '');
  let body = '';
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i] ?? '';
    if (ch === '*' && clean[i + 1] === '*') {
      if (clean[i + 2] === '/') {
        // Подряд идущие `**/` — один и тот же «любое число каталогов»: цепочка вложенных групп давала
        // экспоненциальный перебор на непохожем пути (F-450).
        if (!body.endsWith(ANY_DIRS)) body += ANY_DIRS;
        i += 2;
      } else {
        body += '.*';
        i += 1;
      }
    } else if (ch === '*') body += '[^/]*';
    else if (ch === '?') body += '[^/]';
    else if (ch === '[' && globClass(clean, i)) {
      const cls = globClass(clean, i);
      body += cls.source;
      i = cls.end;
    } else body += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  try {
    return new RegExp(`^${body}(?:/.*)?$`);
  } catch {
    // Маску движок не принял (обратный диапазон класса `[z-a]`): читается буквально, а не роняет сверку (F-456).
    const literal = clean.replace(/[.+*?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`^${literal}(?:/.*)?$`);
  }
}

const hasGlob = (p) => /[*?[]/.test(p);

/**
 * Совместимы ли два имени одного уровня: общее имя находится у обоих. Буквальное имя — равенство или
 * совпадение с маской; две маски — когда начала и концы не противоречат (`a*.ts` и `b*.ts` — нет).
 */
function segmentsMeet(x, y) {
  if (x === y) return true;
  if (!hasGlob(x) && !hasGlob(y)) return false;
  if (!hasGlob(x)) return rootedGlobRe(y).test(x);
  if (!hasGlob(y)) return rootedGlobRe(x).test(y);
  const head = (s) => s.slice(0, s.search(/[*?[]/));
  const tail = (s) =>
    s.slice(Math.max(s.lastIndexOf('*'), s.lastIndexOf('?'), s.lastIndexOf(']')) + 1);
  const [hx, hy, tx, ty] = [head(x), head(y), tail(x), tail(y)];
  return (hx.startsWith(hy) || hy.startsWith(hx)) && (tx.endsWith(ty) || ty.endsWith(tx));
}

/** Последнее имя с расширением (`a.ts`, `*.ts`) — файл. */
const FILE_NAME = /[^/]\.[^./]+$/;

/**
 * Пересекаются ли две маски своих путей: найдётся ли путь, под который попадают обе (маска покрывает и
 * всё под собой, как у `rootedGlobRe`: `src/api` = `src/api/**`). Идёт по именам каталогов: `**` — любое
 * их число, остальные — `segmentsMeet`. Без перебора литералов: `src/*.ts` и `src/a/*.ts` не
 * пересекаются, `**\/x.ts` и `src` — да (F-86, F-449, F-457). Имя с `**` внутри (`a**b`) считается
 * любым — пересечение там заявляется консервативно. Имя с расширением (`a.ts`, `*.ts`) — файл, под ним
 * ничего нет (две маски с разными именами файла не пересекаются); прочее последнее имя — каталог, как у
 * `rootedGlobRe` (`src/api` покрывает всё под собой).
 */
export function pathsOverlap(x, y) {
  const split = (p) => {
    const names = toSlashes(p)
      .replace(/^\/+|\/+$/g, '')
      .split('/')
      .filter(Boolean);
    return FILE_NAME.test(names.at(-1) ?? '') ? names : [...names, '**'];
  };
  const a = split(x);
  const b = split(y);
  const any = (s) => s === '**' || s.includes('**');
  const memo = new Map();
  const meet = (i, j) => {
    const key = `${i}:${j}`;
    if (memo.has(key)) return memo.get(key);
    let got;
    if (i === a.length && j === b.length) got = true;
    else if (i === a.length) got = b.slice(j).every(any);
    else if (j === b.length) got = a.slice(i).every(any);
    else if (any(a[i]) && (meet(i + 1, j) || meet(i, j + 1))) got = true;
    else if (any(b[j]) && (meet(i, j + 1) || meet(i + 1, j))) got = true;
    else got = !any(a[i]) && !any(b[j]) && segmentsMeet(a[i], b[j]) && meet(i + 1, j + 1);
    memo.set(key, got);
    return got;
  };
  return meet(0, 0);
}

/**
 * Правка итога задела хоть один из своих путей части: маска — по правилам ядра (`rootedGlobRe`), а имя
 * без знаков маски находит и само себя буквально — `app/[id]/page.tsx` для маски класс `[id]` (F-458).
 */
function touches(owned, diffPaths) {
  return owned.some((p) => {
    const re = rootedGlobRe(p);
    const literal = toSlashes(p).replace(/\/+$/, '');
    return diffPaths.some((d) => {
      const path = toSlashes(d);
      return re.test(path) || path === literal || path.startsWith(`${literal}/`);
    });
  });
}

/**
 * Блок `handoff`: части A → B по `unit.created.after`. B взяла правку A: A кончила работу (`done`)
 * раньше первого шага работы B, ветка B от ветки A (`after`), пути не пересекаются, итоговый дифф
 * несёт пути обеих. `forced` — что харнесс сделал правкой деления (из журнала политики).
 *
 * `done` берётся ПОСЛЕДНИЙ у работы A (F-130): повторная работа A после старта B значит, что ветка B
 * взята от неполной A и итоговой правки A в ней нет — «не взята» верно, красный пункт не ложный.
 * Без итогового диффа (`diffPaths === null`) порядок и пути судятся, а передача по диффу — «не
 * измерена»: зелёной её не объявить (F-87).
 */
export function handoffBlockOf(
  lines,
  { forced = null, diffPaths = null, requested, real = false },
) {
  const units = new Map();
  const works = new Map();
  lines.forEach((l, at) => {
    if (l?.kind === 'unit.created')
      units.set(l.data.unitId, {
        unitId: l.data.unitId,
        name: l.data.name,
        paths: l.data.ownedPaths ?? [],
        after: l.data.after ?? [],
        at,
      });
    if (l?.kind === 'step.started' && l.data.stepKind === 'work') {
      const w = works.get(l.data.unitId) ?? { first: at, doneAt: null };
      works.set(l.data.unitId, w);
    }
  });
  const stepUnit = new Map();
  lines.forEach((l) => {
    if (l?.kind === 'step.started') stepUnit.set(l.data.stepId, l.data);
  });
  lines.forEach((l, at) => {
    if (l?.kind !== 'step.ended' || l.data.outcome !== 'done') return;
    const s = stepUnit.get(l.data.stepId);
    if (s?.stepKind === 'work') {
      const w = works.get(s.unitId);
      if (w) w.doneAt = at;
    }
  });
  const pairs = [];
  for (const b of units.values())
    for (const aId of b.after) {
      const a = units.get(aId);
      if (!a) continue;
      const wa = works.get(a.unitId);
      const wb = works.get(b.unitId);
      const shared = a.paths.flatMap((pa) => b.paths.filter((pb) => pathsOverlap(pa, pb)));
      pairs.push({
        a: { unitId: a.unitId, name: a.name, paths: a.paths },
        b: { unitId: b.unitId, name: b.name, paths: b.paths },
        branchStacked: true,
        aDoneBeforeB:
          wa?.doneAt !== null &&
          wa?.doneAt !== undefined &&
          wb !== undefined &&
          wa.doneAt < wb.first,
        disjoint: shared.length === 0,
        // единица без своих путей (сборка после частей) в диффе не различима — по ней дифф не судится
        diffHasBoth:
          diffPaths === null || a.paths.length === 0 || b.paths.length === 0
            ? null
            : touches(a.paths, diffPaths) && touches(b.paths, diffPaths),
      });
    }
  // хоть одна связка с путями у обеих частей обязана быть видна в диффе: иначе дифф не судился вовсе
  const diffKnown = diffPaths !== null;
  const diffSeen = diffKnown && pairs.some((p) => p.diffHasBoth === true);
  const orderOk = pairs.length > 0 && pairs.every((p) => p.aDoneBeforeB && p.disjoint);
  const consumed = orderOk && diffSeen && pairs.every((p) => p.diffHasBoth !== false);
  const diffUnmeasured = orderOk && !diffKnown;
  const rows = [];
  // Настоящий план, чьё деление правки не просит (подпись и вызывающие уже врозь или в одном пакете):
  // пункт правки — «не измерено» всегда (F-88: красный пункт при зелёной передаче), остальные — только
  // когда и связок нет, передавать нечего. Сухой прогон такой пустоты не прощает.
  const editNotNeeded = real && requested && forced?.notNeeded === true;
  const notApplicable = editNotNeeded && pairs.length === 0;
  const row = (what, ok, detail = '', unmeasured = notApplicable) =>
    rows.push({ what, ok: Boolean(ok), detail, ...(unmeasured ? { measured: false } : {}) });
  if (requested) {
    row(
      'правка деления: вызывающие вынесены в часть после подписи',
      forced?.applied === true,
      forced?.applied
        ? `${forced.from} → ${forced.to}: ${forced.callers.join(', ')}`
        : (forced?.reason ?? 'правка деления не посылалась'),
      editNotNeeded,
    );
  }
  row(
    'части связаны: B после A',
    pairs.length > 0,
    pairs.length
      ? pairs.map((p) => `${p.a.name} → ${p.b.name}`).join('; ')
      : 'в журнале нет ни одной единицы с after',
  );
  row(
    'часть B взяла правку части A',
    consumed,
    diffUnmeasured
      ? 'итогового диффа нет — передача по диффу не измерена (порядок и пути частей в порядке)'
      : [
          ...pairs
            .filter((p) => !p.aDoneBeforeB || !p.disjoint || p.diffHasBoth === false)
            .map(
              (p) =>
                `${p.a.name} → ${p.b.name}: ${!p.aDoneBeforeB ? 'A не кончила раньше B' : !p.disjoint ? 'пути пересекаются' : 'в диффе нет путей обеих'}`,
            ),
          ...(pairs.length > 0 && diffKnown && !diffSeen
            ? ['в диффе нет связки с путями обеих частей']
            : []),
        ].join('; '),
    notApplicable || diffUnmeasured,
  );
  return {
    requested: Boolean(requested),
    forced,
    pairs,
    consumed,
    rows,
    passed: rows.every((r) => r.ok || r.measured === false),
  };
}

/**
 * Блок `parts`: CLI по частям — сеансы единицы (вид шага, CLI, маршрут, модель). У каждого сеанса
 * названы CLI и маршрут; у делегата `qwen-local` в задаче обязаны быть оба CLI (Qwen Code автор,
 * Claude на ревью — A6 плана).
 */
export function partsBlockOf(lines, { delegate = null, real = false, delegated = true } = {}) {
  const stepUnit = new Map();
  const names = new Map();
  for (const l of lines) {
    if (l?.kind === 'step.started') stepUnit.set(l.data.stepId, l.data);
    if (l?.kind === 'unit.created') names.set(l.data.unitId, l.data.name);
  }
  const byUnit = new Map();
  for (const l of lines) {
    if (l?.kind !== 'session.started') continue;
    const step = stepUnit.get(l.data.stepId);
    if (!step) continue;
    const part = byUnit.get(step.unitId) ?? [];
    part.push({
      stepKind: step.stepKind,
      adapter: l.data.adapter ?? null,
      route: l.data.route?.id ?? null,
      model: l.data.modelServed ?? l.data.modelAsked ?? null,
    });
    byUnit.set(step.unitId, part);
  }
  const units = [...byUnit].map(([unitId, sessions]) => ({
    unitId,
    name: names.get(unitId) ?? null,
    sessions,
    clis: [...new Set(sessions.map((s) => s.adapter))],
  }));
  const clis = [...new Set(units.flatMap((u) => u.clis))];
  const rows = [];
  const row = (what, ok, detail = '', unmeasured = false) =>
    rows.push({ what, ok: Boolean(ok), detail, ...(unmeasured ? { measured: false } : {}) });
  row(
    'у каждой части назван CLI и маршрут каждого сеанса',
    units.length > 0 && units.every((u) => u.sessions.every((s) => s.adapter && s.route)),
    units.length ? `частей ${units.length}` : 'в журнале нет сеансов частей',
  );
  if (delegate === 'qwen-local')
    row(
      'части на разных CLI: Qwen Code автор, Claude ревьюер',
      clis.includes('qwen') && clis.includes('claude'),
      `CLI задачи: ${clis.join(', ') || '—'}`,
      // Настоящий план оставил все куски на D (суд `keep`): автору на своей модели взяться неоткуда —
      // «не измерено», как у блока `delegation`; сухой прогон и отданный кусок такого не прощают (F-89).
      real && !delegated,
    );
  return { units, clis, rows, passed: rows.every((r) => r.ok || r.measured === false) };
}

/** Блоки по журналам прогона (`delegation`, `handoff`, `parts`, `fusion`); нужных флагов нет — блока нет. */
export function proofBlocksOf(
  lines,
  { flags, real, ledger, topEstimate, forced, diffPaths, fusion = null },
) {
  const out = {};
  if (flags.delegate)
    out.delegation = delegationBlockOf(lines, {
      delegate: flags.delegate,
      real,
      ledger,
      topEstimate,
    });
  if (flags.forceHandoff || flags.delegate) {
    if (flags.forceHandoff)
      out.handoff = handoffBlockOf(lines, { forced, diffPaths, requested: true, real });
    out.parts = partsBlockOf(lines, {
      delegate: flags.delegate ?? null,
      real,
      delegated: delegatedPiecesOf(lines).length > 0,
    });
  }
  if (flags.fusion === true)
    out.fusion = fusionBlockOf(lines, {
      planners: fusion?.planners ?? [],
      libraryClass: fusion?.libraryClass ?? null,
    });
  return out;
}

/** Факты правки деления из журнала политики: что харнесс послал и чем кончилось. */
export function forcedFactsOf(policyLog) {
  const log = policyLog ?? [];
  // Правка могла уйти не раз (повтор после 503/409) — судит последний ответ (F-463).
  const sent = log.findLast((e) => e.act === 'edit-split');
  const refused = log.findLast((e) => e.act === 'handoff-refused');
  if (sent) {
    // Код и причина отказа ядра — в пункт: «rejected» без них не говорит, что поправить (F-95).
    const why = [refused?.code, refused?.reason].filter(Boolean).join(': ');
    return {
      applied: sent.status === 'applied',
      status: sent.status ?? null,
      ...sent.handoff,
      ...(sent.status === 'applied'
        ? {}
        : { reason: `edit-split: ${sent.status ?? 'нет ответа'}${why ? ` (${why})` : ''}` }),
    };
  }
  const skipped = log.find((e) => e.act === 'handoff-not-needed');
  // Деление у предела схемы (`limit`): правка была нужна, но не поместилась — доказать передачу нечем,
  // это красный пункт, а не «правка не нужна» с пустым зелёным блоком (F-462).
  if (skipped?.limit === true) return { applied: false, notNeeded: false, reason: skipped.why };
  return skipped
    ? { applied: false, notNeeded: true, reason: skipped.why }
    : { applied: false, reason: 'деление не показывалось человеку' };
}

// ── суд готового run.json ────────────────────────────────────────────────────────────────────

const BLOCKS = ['delegation', 'handoff', 'parts', 'fusion'];

/**
 * Пункты блоков run.json этапа 18: `{ rows, passed }`. Блок, названный флагом, но отсутствующий, —
 * красный пункт; блок без пунктов — тоже (пустой блок ничего не доказывает).
 */
export function verifyRun(run) {
  const flags = run?.flags ?? {};
  const want = {
    delegation: Boolean(flags.delegate),
    handoff: flags.forceHandoff === true,
    parts: Boolean(flags.delegate) || flags.forceHandoff === true,
    fusion: flags.fusion === true,
  };
  const rows = [];
  for (const name of BLOCKS) {
    // Блок без названного флага — флаги стёрты или блок подложен: судить не по чему, красный.
    if (!want[name] && run?.[name])
      rows.push({
        block: name,
        what: `блок ${name} назван флагом прогона`,
        ok: false,
        detail: 'флага нет',
      });
    if (!want[name]) continue;
    const block = run[name];
    if (!block) {
      rows.push({ block: name, what: `блок ${name} есть в run.json`, ok: false, detail: 'нет' });
      continue;
    }
    if (!Array.isArray(block.rows) || block.rows.length === 0) {
      rows.push({ block: name, what: `блок ${name} несёт пункты`, ok: false, detail: 'пусто' });
      continue;
    }
    // Пункт не объект (`null`, число) — красный пункт, а не TypeError на разыменовании (F-459).
    const isRow = (r) => r !== null && typeof r === 'object' && !Array.isArray(r);
    if (!block.rows.every(isRow)) {
      rows.push({
        block: name,
        what: `пункты блока ${name} — объекты`,
        ok: false,
        detail: `не объект: ${block.rows.filter((r) => !isRow(r)).length} из ${block.rows.length}`,
      });
      continue;
    }
    for (const r of block.rows) rows.push({ block: name, ...r });
    // Пункт блока, переписанный задним числом (`passed` не сходится с пунктами), — красный.
    const calc = block.rows.every((r) => r.ok || r.measured === false);
    if (block.passed !== calc)
      rows.push({
        block: name,
        what: `итог блока ${name} сходится с пунктами`,
        ok: false,
        detail: `passed ${block.passed}, по пунктам ${calc}`,
      });
  }
  return { rows, passed: rows.every((r) => r.ok || r.measured === false) };
}

/** Печатная строка пункта. */
export const rowLine = (r) =>
  `  ${r.measured === false ? '○' : r.ok ? '✓' : '✗'} ${r.block ? `${r.block}: ` : ''}${r.what}${r.detail ? ` — ${r.detail}` : ''}`;

// CLI: `node tools/qa/proof/delegation.mjs verify <run.json>` — код 0 / 1 (красный пункт) / 2 (нет файла).
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [cmd, file] = process.argv.slice(2);
  if (cmd !== 'verify' || !file) {
    console.error('usage: node tools/qa/proof/delegation.mjs verify <run.json>');
    process.exit(2);
  }
  if (!existsSync(file)) {
    console.error(`Не проверено: ${file} не найден`);
    process.exit(2);
  }
  // Битый или не объект — «не проверено» (код 2), а не трассировка исключения (F-459).
  let run;
  try {
    run = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    console.error(`Не проверено: ${file} не разобран (${error.message})`);
    process.exit(2);
  }
  if (run === null || typeof run !== 'object' || Array.isArray(run)) {
    console.error(`Не проверено: ${file} — не объект run.json`);
    process.exit(2);
  }
  // Схема run.json сборщика: `version: 1` у каждого, `flags` — объект, если есть. Чужой объект
  // (`{}`, `package.json`) — «не проверено», а не «судить нечего» с кодом 0 (F-173).
  const flagsOk =
    run.flags === undefined ||
    (run.flags !== null && typeof run.flags === 'object' && !Array.isArray(run.flags));
  if (run.version !== 1 || !flagsOk) {
    console.error(
      `Не проверено: ${file} — не run.json (${run.version !== 1 ? 'нет version: 1' : 'flags не объект'})`,
    );
    process.exit(2);
  }
  const verdict = verifyRun(run);
  for (const r of verdict.rows) console.log(rowLine(r));
  if (verdict.rows.length === 0) console.log('  нет блоков этапа 18 в run.json — судить нечего');
  process.exit(verdict.passed ? 0 : 1);
}
