import type { ReviewModeChoice } from './launch.types';

/** Черновик формы «ревью MR по ссылке»: строки как их набрал человек и выбор режима моделей. */
export interface ReviewLinkDraft {
  url: string;
  repo: string;
  /** Нет или `'setting'` — режим решит настройка ведущего; иначе явный выбор формы. */
  mode?: ReviewModeChoice;
}
