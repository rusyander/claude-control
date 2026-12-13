import type { CheckRequest, QueueClass, VerdictName } from '@agentdeck/contracts/core/records';

export interface ModelCheckContext {
  taskId: string;
  stepId: string;
  project: string;
  copyDir: string;
  class: QueueClass;
  phase: CheckRequest['phase'];
  /** Имена единиц реестра проекта — чтобы отличить единицу от имени теста в `scope`. */
  registryUnits: string[];
  /**
   * Каталоги единиц реестра (имя → `paths`): имя единицы — имя пакета (`@scope/pkg`, корень `.`), а не
   * каталог, поэтому «какую единицу просить вместо этого пути» ищется по ним. Нет записи (нет поля) —
   * каталогом единицы считается её имя (реестр без пакетных имён).
   */
  registryUnitPaths?: Record<string, string[]> | undefined;
  changedUnits: string[];
  /** Записи реестра, что гонятся по единицам (`unit: 'package'`); остальные — на всей копии `.`. */
  packageChecks: string[];
  /** Все id реестра: ответ «absent» называет их, чтобы модель не угадывала id. */
  registryChecks: string[];
  /** Значения, известные ядру секретом по имени (окружение сеанса): маска выдержки по значению (P61). */
  known?: readonly string[];
}

export type ModelCheckVerdict = VerdictName | 'running' | 'deferred' | 'refused' | 'narrowed';

export interface ModelCheckUnit {
  unit: string;
  verdict: ModelCheckVerdict;
  reason: string | null;
  recordId: string | null;
  failing: string[];
  /**
   * Последние строки журнала записи (под маской): только у красной единицы без названных падений —
   * у модели иначе нет ни одной зацепки. Дальше — `check {recordId, from}`.
   */
  logTail: string | null;
  /** Номер первой строки хвоста в журнале (с нуля): с него читать дальше. */
  tailFrom: number | null;
}

export interface ModelCheckReply {
  verdict: ModelCheckVerdict;
  reason: string | null;
  recordId: string | null;
  excerpt: string;
  units: ModelCheckUnit[];
}

/** Окно журнала записи (`check {recordId, from}`); `next` — с какой строки читать дальше, `null` — конец. */
export interface CheckLogWindow {
  recordId: string;
  from: number;
  text: string;
  next: number | null;
}

/** Журнал не прочитан: причина, пути файла в ней нет. */
export interface CheckLogRefusal {
  verdict: 'no-verdict';
  reason: string;
}

export type UnitBody = Omit<ModelCheckUnit, 'logTail' | 'tailFrom'>;

/** Маска выхода к модели (P61): одна на выдержку, хвост и окно журнала. */
export type Mask = (text: string) => string;
