import type { FirstPassSample } from '@agentdeck/contracts/core/economy';
import type { Lowering } from '@agentdeck/contracts/core/lead';
import type { WorkKind } from '@agentdeck/contracts/core/risk';
import { meetsFloor } from '../capability/index.ts';
import { keyOf } from './derive.ts';
import type {
  LearnedTable,
  LoweringArmPick,
  LoweringOutcome,
  LoweringQuery,
} from './learned.types.ts';

/**
 * Выученное понижение с пробой (этап 18, ref §3.0 Q5, P224; развилки A3, F4, F6). Ключ понижения —
 * ключ базового выбора потолка × вид работы × ступень риска × класс задачи; пробы обеих рук лежат
 * под ключом потолка (строка `tier` пишет его и пониженному шагу), рука — `arm` пробы.
 *
 * Пониженные пробы ключа идут по времени:
 * - растяжка (`catastrophic`) ⇒ `frozen` до сброса человеком (`learned-reset` убирает пробы до него);
 * - пойманный провал (первый проход не засчитан или переделан после ревью) ⇒ `probing`, счёт с нуля
 *   (F4: из `lowered-default` тоже);
 * - другая модель или версия CLI, чем у прошлой пониженной пробы, ⇒ `probing`, счёт с нуля
 *   (испытание версии); то же, если дорога сейчас отдаст не ту версию CLI, на которой счёт набран (`current`;
 *   сборка ядра подаёт только версию — модель до запуска сеанса дорога не знает, смену модели ловит
 *   первая же проба на новой, F-148);
 * - `minClean` чистых подряд ⇒ `lowered-default` (n_min 12, ref A-2). Не хуже руки потолка — по
 *   построению: любой провал сбрасывает счёт, серия чистая целиком; доля потолка названа в `why`.
 * Ключ, который понижать нельзя вовсе, — `ceiling`: R2/R3 (ноль по построению, ref Q1), вид
 * `review`/`plan`, подъём по обучению > 0, ступени ниже нет, ступень ниже `autoFloor` без потолка
 * человека (F6: Haiku автоматика не берёт), понижение выключено, доля пробы ступени — 0.
 * Чистая функция; где проба и где удержание, решает `loweringArmOf` по (задача, единица).
 */

const NEVER_LOWERED: readonly WorkKind[] = ['review', 'plan'];

/**
 * Метка «версия CLI ещё читается» (`CLI_VERSION_UNREAD` из `tier-lowering.ts`: тот модуль зависит от
 * этого, обратное ребро — цикл). Совпадение значений закреплено тестом. В объяснении это не версия.
 */
const CLI_UNREAD = 'unread';

const versionOf = (served: string | null | undefined, cli: string | null | undefined): string =>
  `${served ?? '?'}@${cli === CLI_UNREAD ? '(version not read yet)' : (cli ?? '?')}`;

const pct = (x: number): string => `${Math.round(x * 100)} %`;

const rateOf = (xs: readonly FirstPassSample[]): number | null =>
  xs.length === 0 ? null : xs.filter((s) => s.passed).length / xs.length;

interface Walk {
  state: 'probing' | 'lowered-default';
  streak: FirstPassSample[];
  /** Последние НАЗВАННЫЕ модель и версия, на которых набран счёт; `null` — ещё ни одной. */
  lastServed: string | null;
  lastCli: string | null;
  frozen: FirstPassSample | null;
  why: string[];
}

/** Неназванное (заглушка версии, пустое) разницей не считается ни с одной стороны (F-25, F-77). */
const differs = (now: string | null | undefined, then: string | null | undefined): boolean =>
  typeof now === 'string' && typeof then === 'string' && now !== then;

const lastOf = (w: Walk): string => versionOf(w.lastServed, w.lastCli);

function walk(lowered: readonly FirstPassSample[], minClean: number): Walk {
  const w: Walk = {
    state: 'probing',
    streak: [],
    lastServed: null,
    lastCli: null,
    frozen: null,
    why: [],
  };
  for (const s of lowered) {
    if (s.catastrophic) {
      w.frozen = s;
      return w;
    }
    // Модель и версия сравниваются порознь с последним названным значением: проба без версии не
    // «другая версия» и не стирает названную (`w.last*` обновляются только названным).
    if (differs(s.served, w.lastServed) || differs(s.cliVersion, w.lastCli)) {
      w.why.push(
        `lowered ${s.sampleId} ran ${versionOf(s.served ?? w.lastServed, s.cliVersion ?? w.lastCli)}, the count was on ${lastOf(w)}: back to probing, count reset`,
      );
      w.state = 'probing';
      w.streak = [];
    }
    if (typeof s.served === 'string') w.lastServed = s.served;
    if (typeof s.cliVersion === 'string') w.lastCli = s.cliVersion;
    if (!s.passed || s.reworked) {
      w.why.push(
        `lowered ${s.sampleId} ${s.passed ? 'reworked after review' : 'failed its first pass'}${w.state === 'lowered-default' ? ' while lowered-default' : ''}: back to probing, count reset`,
      );
      w.state = 'probing';
      w.streak = [];
      continue;
    }
    w.streak.push(s);
    if (w.state === 'probing' && w.streak.length >= minClean) w.state = 'lowered-default';
  }
  return w;
}

const outcome = (
  state: LoweringOutcome['state'],
  w: Walk,
  policy: Lowering,
  why: string[],
  shares: { probeShare?: number; holdout?: number } = {},
): LoweringOutcome => ({
  state,
  probeShare: shares.probeShare ?? 0,
  holdout: shares.holdout ?? 0,
  clean: w.streak.length,
  needed: policy.minClean,
  evidence: w.frozen ? [w.frozen.sampleId] : w.streak.map((s) => s.sampleId),
  why: [...w.why, ...why],
});

export function loweringOf(
  q: LoweringQuery,
  samples: readonly FirstPassSample[],
  policy: Lowering,
): LoweringOutcome {
  const mine = samples
    .filter((s) => s.workKind === q.workKind && s.riskTier === q.riskTier && s.class === q.class)
    .sort((a, b) => a.at - b.at);
  const lowered = mine.filter((s) => s.arm === 'lowered');
  const ceilingRate = rateOf(mine.filter((s) => (s.arm ?? 'ceiling') === 'ceiling'));
  const w = walk(lowered, policy.minClean);
  const at = `${q.workKind} ${q.riskTier} ${q.class ?? 'no class'}`;
  if (w.frozen)
    return outcome('frozen', w, policy, [
      `tripwire on lowered ${w.frozen.sampleId} (${w.frozen.catastrophic}): ${at} frozen at the ceiling until a human learned-reset`,
    ]);
  const stop = (why: string) => outcome('ceiling', w, policy, [why]);
  // Политика — константа (`LOWERING_DEFAULT`, поля в настройках ведущего нет, F-127): ветка «выключено»
  // для рабочей сборки недостижима и держится только для тестов и будущей настройки.
  if (!policy.enabled) return stop('learned lowering is off');
  if (q.riskTier === 'R2' || q.riskTier === 'R3')
    return stop(`${q.riskTier}: never lowered, the ceiling holds by construction`);
  if (NEVER_LOWERED.includes(q.workKind)) return stop(`${q.workKind} is never lowered`);
  if (q.promotionRungs > 0)
    return stop(`the ceiling key is promoted ${q.promotionRungs} rung(s): no lowering`);
  if (q.lowerTo === null) return stop('no rung below the ceiling');
  // Ранг классов читает только модуль способности; `unknown` не проходит ни один пол.
  if (!q.ceilingHuman && !meetsFloor(q.lowerTo.capability, policy.autoFloor))
    return stop(
      `${q.lowerTo.model} is ${q.lowerTo.capability}, below ${policy.autoFloor}: only a human ceiling lowers onto it`,
    );
  // Испытание версии без новой пробы: сравнивается только названное с обеих сторон (модель — как её
  // пишет `modelServed` сеанса, версия — как `cliVersion`), с последним названным значением счёта;
  // неназванное — с дороги или у пробы — не сбрасывает.
  const moved =
    differs(q.current?.served, w.lastServed) || differs(q.current?.cliVersion, w.lastCli);
  if (w.state === 'lowered-default' && moved) {
    w.why.push(
      `the route now serves ${versionOf(q.current?.served ?? w.lastServed, q.current?.cliVersion ?? w.lastCli)}, the count was on ${lastOf(w)}: probation, count reset`,
    );
    w.state = 'probing';
    w.streak = [];
  }
  // Доля пробы 0 на ступени — человек закрыл понижение там: заработанное прежде тоже не действует.
  const share = q.riskTier === 'R0' ? policy.probe.R0 : policy.probe.R1;
  // Корзины — целые 0–99 (`loweringArmOf`): доля меньше половины процента не пускает ни одной единицы.
  if (Math.round(share * 100) === 0) return stop(`probe share at ${q.riskTier} is 0`);
  const ceilingNote = `ceiling arm first pass ${ceilingRate === null ? 'unmeasured' : pct(ceilingRate)}`;
  if (w.state === 'lowered-default')
    return outcome(
      'lowered-default',
      w,
      policy,
      [
        `${w.streak.length} clean lowered first passes in a row (≥ ${policy.minClean}), ${ceilingNote}: lowered by default, ${pct(policy.holdout)} held at the ceiling`,
      ],
      { holdout: policy.holdout },
    );
  return outcome(
    'probing',
    w,
    policy,
    [
      `${w.streak.length}/${policy.minClean} clean lowered first passes, ${ceilingNote}: probing ${pct(share)} of units at ${q.riskTier}`,
    ],
    { probeShare: share },
  );
}

/** Ключ понижения над таблицей: пробы ключа потолка (обе руки, с последнего сброса). */
export const loweringFor = (
  table: LearnedTable,
  q: LoweringQuery,
  policy: Lowering,
): LoweringOutcome => loweringOf(q, table.firstPass?.[keyOf(q.key)] ?? [], policy);

/** FNV-1a 32 бита по кодовым единицам строки → корзина 0–99. */
export function bucketOf(text: string): number {
  let h = 0x81_1c_9d_c5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01_00_01_93);
  }
  return (h >>> 0) % 100;
}

/**
 * Рука единицы (ref Q5): `probing` понижает единицы, чья корзина пробы ниже доли пробы;
 * `lowered-default` держит на потолке единицы, чья корзина удержания ниже доли удержания. Корзины —
 * детерминированный хэш (задача, единица) с разной солью: повтор того же решения даёт ту же руку.
 */
export function loweringArmOf(
  o: Pick<LoweringOutcome, 'state' | 'probeShare' | 'holdout'>,
  taskId: string,
  unitId: string,
): LoweringArmPick {
  if (o.state === 'probing') {
    const bucket = bucketOf(`probe|${taskId}|${unitId}`);
    const probe = bucket < Math.round(o.probeShare * 100);
    return { arm: probe ? 'lowered' : 'ceiling', probe, holdout: false, bucket };
  }
  if (o.state === 'lowered-default') {
    const bucket = bucketOf(`holdout|${taskId}|${unitId}`);
    const holdout = bucket < Math.round(o.holdout * 100);
    return { arm: holdout ? 'ceiling' : 'lowered', probe: false, holdout, bucket };
  }
  return { arm: 'ceiling', probe: false, holdout: false, bucket: -1 };
}
