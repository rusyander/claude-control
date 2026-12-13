import type { COMMAND_FIELDS } from '@agentdeck/contracts/core/commands';
import type { z } from 'zod';
import { allowedRoutesOf } from '../../journal/reduce/fold-view.ts';
import { compatAdapterGate } from '../../routes/compat/compat.ts';
import { isFusionDefId } from '../fusion/derive.ts';
import { slotsMovedByDefault } from '../fusion/pool.ts';
import type { ApplyCommand } from './commands.types.ts';
import { reject } from './outcome.ts';
import { applyOverride, overrideJudgeOf } from './set-model.ts';

/**
 * Смена CLI (G9): правка переходника уровня строкой `override.set`; тот же суд набора, что у
 * `set-model` (`applyOverride`). Раньше набора — суд совместимости по самому переходнику
 * (W3-17a): CLI без хука и оверлея (aider, continue) отказан своим кодом `no_core_hook`, и
 * человек видит названную причину, а не «вне набора» без контура. CLI, прошедший этот суд, но
 * не входящий в набор, по-прежнему отказан `outside-allowed-set`.
 *
 * `mode` (этап 18, G8): `pin` (по умолчанию) — строка `adapter`, закрепление: выбор оставляет
 * только этот CLI. `default` — строка `defaultAdapter`: CLI становится провайдером по умолчанию D
 * (роли ведущего на нём), но чужие тройки с ролями остаются кандидатами своих ролей. CLI, которого
 * в наборе нет, D стать не может — отказ называет это прямо, а не через роли чужих троек. Когда у
 * задачи слияния кандидаты уже шли и смена D сдвинула бы их слоты, `default` отказан `state-conflict`.
 */
export const applySetCli: ApplyCommand = async (task, command, env) => {
  const f = command.fields as z.infer<(typeof COMMAND_FIELDS)['set-cli']>;
  const adapter = env.adapterOf?.(f.adapter);
  const gate = adapter ? compatAdapterGate(adapter) : null;
  if (gate) {
    const why =
      gate === 'no_core_hook'
        ? 'has neither a pre-tool hook nor a deny overlay'
        : 'is a placeholder adapter, not built';
    return reject(task, command.cmdId, gate, `compat refused: ${gate} — ${f.adapter} ${why}`);
  }
  const mode = f.mode ?? 'pin';
  if (mode === 'default') {
    const routes = allowedRoutesOf(task.state);
    if (!routes.some((r) => r.adapter === f.adapter))
      return reject(
        task,
        command.cmdId,
        'outside-allowed-set',
        `adapter ${f.adapter} is not in the allowed set: it cannot be the default provider`,
      );
    // Тройка без `roles` несёт роль ведущего, с `roles` — нет: иначе у шагов ведущего на новом D не
    // осталось бы маршрута (F-115, то же условие, что у `set-route`).
    if (!routes.some((r) => r.adapter === f.adapter && r.roles === undefined))
      return reject(
        task,
        command.cmdId,
        'outside-allowed-set',
        `adapter ${f.adapter} cannot be the default provider: every triple of it names roles, and no roles list carries the lead role, so the steps of the lead role would have no route`,
      );
  }
  // Слоты кандидатов слияния — тройки набора за вычетом входа D (`fusion/pool.ts`): когда кандидаты
  // уже шли, смена D переписала бы, чей план под какой меткой C1–C3 (F-65).
  if (
    mode === 'default' &&
    f.scope === 'task' &&
    Object.values(task.state.steps).some((s) => isFusionDefId(s.stepDefId)) &&
    slotsMovedByDefault(task.state, f.adapter)
  )
    return reject(
      task,
      command.cmdId,
      'state-conflict',
      `adapter ${f.adapter} cannot become the default provider: plan fusion candidates already ran, and the change would move their slots C1–C3`,
    );
  return applyOverride(
    task,
    command.cmdId,
    f,
    [{ field: mode === 'default' ? 'defaultAdapter' : 'adapter', value: f.adapter }],
    undefined,
    overrideJudgeOf(env),
  );
};
