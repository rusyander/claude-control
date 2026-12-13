import type { Capability } from '@agentdeck/contracts/core/capability';
import type { FirstPassSample, LearnedKey, SampleArm } from '@agentdeck/contracts/core/economy';
import { FIRST_PASS_RING_MAX } from '@agentdeck/contracts/core/lead';
import type { LearnedRing, LearnedRingsReply } from '@agentdeck/contracts/core/panel-api';
import type { Promotion } from '@agentdeck/contracts/core/lead';
import { compareCapability } from '../economy/capability/index.ts';
import { delegateDemotionOf, roleOfKey, type LearnedTable } from '../economy/learned/index.ts';
import type { RouteDemotion } from './route-capability.ts';

/**
 * Кольца обучения по классу способности (этап 18, §5, P201) для экрана «Выученное»: пробы всех
 * ключей таблицы собраны по (проект, роль, класс модели, которая пробу дала), в каждом кольце —
 * последнее окно по времени. Пробы без класса в кольцо не входят (журнал до этапа 18 без вывода).
 * Чистая функция: таблицу даёт загрузка, сброс ключа человеком уже учтён в ней.
 */

type Acc = { ring: LearnedRing; samples: FirstPassSample[] };

/** Модель маршрута, которую экран судит как делегата: класс и переходник — те, что показаны на карточке. */
export interface DemotionTarget {
  route: string;
  model: string | null;
  /** CLI маршрута (`routeAdapterOf`); `''` — маршрут обслуживает несколько CLI, берутся CLI таблицы. */
  adapter: string;
  /**
   * Класс модели на карточке для проекта пары: строка проекта заменяет строку машины, и суд шага берёт
   * класс по ней (`machineCapabilitiesOf`); `unknown` — априора класса нет, холодный маршрут не судится.
   */
  capability(project: string): Capability;
}

/** Пары (проект, роль) таблицы и CLI, под которыми шла каждая модель маршрута: считается один раз на таблицу. */
interface PairIndex {
  pairs: Map<
    string,
    { project: string; role: NonNullable<LearnedKey['role']>; adapters: Map<string, Set<string>> }
  >;
}

const targetIdOf = (route: string, model: string | null): string =>
  `${route}\u0000${model ?? '\u0001'}`;

const indexes = new WeakMap<LearnedTable, PairIndex>();

function indexOf(table: LearnedTable): PairIndex {
  const cached = indexes.get(table);
  if (cached) return cached;
  const pairs: PairIndex['pairs'] = new Map();
  for (const key of Object.values(table.firstPassKeys ?? {})) {
    const role = roleOfKey(key);
    if (role === null) continue;
    const id = `${key.project}\u0000${role}`;
    let pair = pairs.get(id);
    if (!pair) pairs.set(id, (pair = { project: key.project, role, adapters: new Map() }));
    const target = targetIdOf(key.route, key.model ?? null);
    let set = pair.adapters.get(target);
    if (!set) pair.adapters.set(target, (set = new Set()));
    set.add(key.adapter);
  }
  const built = { pairs };
  indexes.set(table, built);
  return built;
}

/**
 * Разжалование делегата обучением (§3.7) для модели маршрута: тот же `delegateDemotionOf`, что снимает
 * делегата шага до суда `delegate` (`conductor/scenario/route-demotion.ts` → `TierInput.demotedBy`), и те
 * же входы — класс модели (априор холодного маршрута по совокупности класса; по проекту пары, как у
 * суда шага) и переходник. Судится каждая пара (проект, роль) таблицы, а не только ключи с пробами руки
 * `delegated`: холодную модель суд снимает и без своих проб. Переходники пары — названный на карточке
 * и те, под которыми модель шла в таблице (ключ API ходит любым CLI): пара разжалована, если снимает
 * делегата хоть один; строка пары одна. Трудность куска экрану неизвестна — априор берётся по всем
 * трудностям. Окно подъёма — своё у каждого проекта (`delegation.promotion` его настройки), как у суда
 * единицы. Разжалованный — строка с названной причиной; экран показывает её как «понижен обучением».
 */
export function routeDemotionsOf(
  table: LearnedTable | null,
  promotionOf: (project: string) => Promotion,
  target: DemotionTarget,
): RouteDemotion[] {
  if (!table) return [];
  const targetId = targetIdOf(target.route, target.model);
  const out: RouteDemotion[] = [];
  for (const { project, role, adapters } of indexOf(table).pairs.values()) {
    const ran = adapters.get(targetId) ?? new Set<string>();
    const seen = [...new Set([...(target.adapter !== '' ? [target.adapter] : []), ...ran])];
    const capability = target.capability(project);
    for (const adapter of seen.length > 0 ? seen : ['']) {
      const verdict = delegateDemotionOf(
        table,
        {
          project,
          role,
          adapter,
          route: target.route,
          model: target.model,
          ...(capability !== 'unknown' ? { capability } : {}),
        },
        promotionOf(project),
      );
      if (!verdict.demoted || !verdict.basis) continue;
      out.push({
        route: target.route,
        model: target.model,
        project,
        role,
        why: verdict.why,
        basis: verdict.basis,
      });
      break;
    }
  }
  return out;
}

export function learnedRingsOf(table: LearnedTable | null, project?: string): LearnedRingsReply {
  const groups = new Map<string, Acc>();
  for (const [id, samples] of Object.entries(table?.firstPass ?? {})) {
    const key = table?.firstPassKeys?.[id];
    if (!key || (project !== undefined && key.project !== project)) continue;
    const role = roleOfKey(key);
    for (const s of samples) {
      if (!s.capability) continue;
      const gid = `${key.project}\u0000${role ?? ''}\u0000${s.capability}`;
      let acc = groups.get(gid);
      if (!acc) {
        acc = {
          ring: {
            project: key.project,
            role,
            capability: s.capability,
            samples: 0,
            passed: 0,
            rate: null,
            arms: { ceiling: 0, lowered: 0, delegated: 0 },
            inferred: 0,
          },
          samples: [],
        };
        groups.set(gid, acc);
      }
      acc.samples.push(s);
    }
  }
  const rings: LearnedRing[] = [];
  for (const { ring, samples } of groups.values()) {
    const last = samples.sort((a, b) => a.at - b.at).slice(-FIRST_PASS_RING_MAX);
    for (const s of last) {
      const arm: SampleArm = s.arm ?? 'ceiling';
      ring.arms[arm] += 1;
      if (s.passed) ring.passed += 1;
      if (s.capabilityBasis === 'inferred') ring.inferred += 1;
    }
    ring.samples = last.length;
    ring.rate = last.length === 0 ? null : ring.passed / last.length;
    rings.push(ring);
  }
  rings.sort(
    (a, b) =>
      a.project.localeCompare(b.project) ||
      (a.role ?? '').localeCompare(b.role ?? '') ||
      compareCapability(a.capability, b.capability),
  );
  return { window: FIRST_PASS_RING_MAX, rings };
}
