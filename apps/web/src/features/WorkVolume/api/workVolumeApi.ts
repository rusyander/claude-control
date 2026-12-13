import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ConfigView, SetConfigReply } from '@agentdeck/contracts/core/config';
import type { WorkVolumeStatus } from '@agentdeck/contracts/work-volume';
import { coreGet, corePost, fetchNonce, newUuidv7, pageLoadId } from '@entities/CoreTask';
import { apiClient } from '@shared/api/client';
import { coreConfigQueryOptions } from '@shared/api/coreConfigQuery';
import { queryKeys } from '@shared/api/query-keys';
import { withWorkVolume } from '../model/workVolume';

/** Сводка тома: вердикт ядра, ОС, предложенный корень. Сервер отвечает и при упавшем ядре. */
export function useWorkVolumeStatus() {
  return useQuery({
    queryKey: queryKeys.workVolume,
    queryFn: async () => (await apiClient.get<WorkVolumeStatus>('/work-volume')).data,
  });
}

/**
 * Действующая настройка ядра с отпечатком; ключ общий с экраном запуска и экономией — кэш один.
 * `enabled: false` — настройка тома на этой ОС не нужна, ядро не спрашивается.
 */
export function useCoreConfigView(enabled: boolean) {
  return useQuery({ ...coreConfigQueryOptions(coreGet<ConfigView>), enabled });
}

export interface SaveWorkVolumeInput {
  view: ConfigView;
  enabled: boolean;
  root: string;
}

/**
 * Запись раздела `workVolume` (`set-config`, строгий суд: настройка машинная, сервер панели её не
 * пишет). Ответ ядра кладёт действующий документ; после — перечитываются настройка и сводка тома.
 */
export function useSaveWorkVolume() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ view, enabled, root }: SaveWorkVolumeInput) => {
      const page = pageLoadId();
      const nonce = await fetchNonce(page);
      const { doc, baseDigest } = withWorkVolume(view, { enabled, root });
      return corePost<SetConfigReply>('/config', {
        cmdId: newUuidv7(),
        doc,
        baseDigest,
        proof: { nonce, page },
      });
    },
    // Расширение, названное ядром, показывает карточка под переключателем (`save.data.warnings`).
    onSuccess: (reply) => queryClient.setQueryData(queryKeys.core.config, reply.view),
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.core.config });
      await queryClient.invalidateQueries({ queryKey: queryKeys.workVolume });
    },
    // Отказ с причиной показывает карточка (`onError` у каждого вызова) — общий тост молчит,
    // иначе один отказ давал два тоста.
    meta: { silentError: true },
  });
}
