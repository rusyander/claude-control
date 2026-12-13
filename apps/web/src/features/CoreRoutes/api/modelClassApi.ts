import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { CapabilityClass } from '@agentdeck/contracts/core/capability';
import type { ConfigView, SetConfigReply } from '@agentdeck/contracts/core/config';
import { coreGet, corePost, fetchNonce, newUuidv7, pageLoadId } from '@entities/CoreTask';
import { coreConfigQueryOptions } from '@shared/api/coreConfigQuery';
import { queryKeys } from '@shared/api/query-keys';
import { withModelClass } from '../model/modelClass';

/**
 * Настройка ядра для выбора класса своей модели. Копия `useCoreConfig` экрана запуска (кросс-срезовый
 * импорт между фичами запрещён): ключ запроса общий, поэтому запись отсюда обновляет и тот экран;
 * параметры выборки — общие (`coreConfigQueryOptions`), своих здесь нет.
 */
export function useRoutesConfig() {
  return useQuery(coreConfigQueryOptions(coreGet<ConfigView>));
}

export interface SaveModelClassInput {
  view: ConfigView;
  routeId: string;
  modelId: string;
  /** `null` — снять названный человеком класс. */
  cls: CapabilityClass | null;
}

/**
 * Запись класса своей модели (`set-config`, строгий суд, отпечаток — как запись уровня ведения);
 * после — перечитать настройку и маршруты: класс и его источник приходят от ядра.
 */
export function useSaveModelClass() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ view, routeId, modelId, cls }: SaveModelClassInput) => {
      const edit = withModelClass(view, routeId, modelId, cls);
      if (!edit) throw new Error(`model ${modelId} of ${routeId} is not in the core settings`);
      const page = pageLoadId();
      const nonce = await fetchNonce(page);
      return corePost<SetConfigReply>('/config', {
        cmdId: newUuidv7(),
        doc: edit.doc,
        baseDigest: edit.baseDigest,
        proof: { nonce, page },
      });
    },
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.core.config }),
        queryClient.invalidateQueries({ queryKey: queryKeys.core.routes }),
      ]),
  });
}
