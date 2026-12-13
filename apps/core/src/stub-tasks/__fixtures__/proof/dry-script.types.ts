import type { TaskClass } from './library/library.types.ts';

/** Файл эталона для сухого прогона: текст после `reference.patch`, `null` — файл удалён. */
export interface DryRefFile {
  path: string;
  text: string | null;
  /** Был ли файл на базе: перезапись чужого файла CLI требует прочитать его первым. */
  existed: boolean;
}

/** Замечание эталона ревью — поля `step_done.findings`. */
export interface DryRefFinding {
  file: string;
  line: number;
  severity: 'blocking' | 'major' | 'minor' | 'nit';
  text: string;
}

/** `ref.json` харнесса P3: что сухая модель-заглушка сдаёт по шагам задачи. */
export interface DryRef {
  taskId: string;
  title: string;
  prompt: string;
  class: TaskClass;
  files: DryRefFile[];
  /** Ключ тикета трекера (дороги group / inbox). */
  ticket?: string;
  /** `kind: 'review'`: замечания, которые сдаёт шаг ревью. */
  findings?: DryRefFinding[];
  /** Дорога `group`: эталоны всех задач группы (судимая — среди них); заглушка выбирает по брифу. */
  group?: DryRef[];
}
