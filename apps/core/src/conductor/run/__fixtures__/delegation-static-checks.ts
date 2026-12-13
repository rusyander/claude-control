import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { CheckRegistry } from '@agentdeck/contracts/core/records';
import type { StaticPort } from '../../../bootstrap/conductor-wiring/delegation-static.ts';
import { contextWiring } from '../../../bootstrap/verifier-wiring/context.ts';
import { tempDir } from '../../../journal/__fixtures__/journal-harness.ts';
import { LeaseLostError } from '../../../journal/journal.types.ts';
import type { LiveTask } from '../../../journal/resume.ts';
import { newId } from '../../../lib/ids/uuidv7.ts';
import { createLivenessProbe, identityOfPid } from '../../../platform/process-identity.ts';
import { readKey } from '../../../verifier/key/read.ts';
import { createCheckQueue } from '../../../verifier/queue/queue.ts';
import { createRecordStore } from '../../../verifier/store/index.ts';
import { createCheckService } from '../../checks/index.ts';

/**
 * Вход проверок ядра для стенда делегирования (ступень L3, WP4): настоящие очередь (каталог в temp),
 * хранилище записей, суд, раннер и ключ (`readKey` по рабочему дереву копии), строки
 * `check.requested/transition/recorded` — в журнал задачи стенда, как у `queue.ts`. Подменён только
 * источник реестра (обнаружение профиля — не предмет ступени): реестр копии дан готовым.
 */
export function staticCheckPort(live: () => LiveTask, registry: CheckRegistry): StaticPort {
  const dir = tempDir('deleg-checks-');
  const basics: Record<string, string> = {};
  for (const name of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'windir', 'TEMP', 'TMP']) {
    const value = process.env[name];
    if (value !== undefined) basics[name] = value;
  }
  const store = createRecordStore({ root: join(dir, 'store'), key: randomBytes(32) });
  const ready = (async () => {
    const me = await identityOfPid(process.pid);
    if (!('value' in me)) throw new Error('stand: own process identity unreadable');
    const probe = createLivenessProbe();
    const queue = createCheckQueue({
      dir: join(dir, 'queue'),
      config: () => ({ slots: 2, shareCap: 1, agingMs: 60_000, beatMs: 100 }),
      holder: { pid: process.pid, start: me.value.start, bootId: 'deleg-stand' },
      build: 'stand',
      now: Date.now,
      newId,
      isAlive: (id) => probe.isAlive(id),
    });
    return createCheckService({
      queue,
      store: () => ({ value: store }),
      registry: async () => ({ value: registry }),
      key: ({ req, entry, registry: r, unit, selection }) =>
        readKey({
          repo: req.copyDir,
          entry,
          registry: r,
          unit,
          selection,
          rev: 'worktree',
          baseRev: null,
          tools: {},
          env: {},
          envDigest: (v) => v,
        }),
      env: async () => ({ value: { ...basics } }),
      standEpoch: () => null,
      journal: (_taskId, entry) => {
        try {
          live().append({
            kind: entry.kind,
            actor: 'core',
            ...(entry.stepId ? { stepId: entry.stepId } : {}),
            data: entry.data,
          } as never);
        } catch (error) {
          // Фон проверки дописал строку после `stop()` стенда: журнал закрыт, писать некуда (F-263).
          // Любой другой сбой записи — настоящий, он идёт дальше.
          if (!(error instanceof LeaseLostError)) throw error;
        }
      },
      tempRoot: join(dir, 'tmp'),
      now: Date.now,
      newId,
      pollMs: 50,
    });
  })();
  // Отказ сборки (`identityOfPid`, очередь) до первого `service()` не должен стать необработанным
  // отказом промиса: его увидит вызывающий там, где ждёт `ready` (F-263).
  ready.catch(() => undefined);
  const { scopeOf } = contextWiring({ registry: async () => ({ value: registry }) });
  return {
    scope: scopeOf,
    service: async () => ({ value: await ready }),
  };
}
