// Процесс ядра вмешательств (этап 13, P4a): загрузка на доме из настройки (base64url JSON в
// argv[2]) с исполнителем продукта (`loops.ts`) — задачу ведёт он, тест только шлёт команды
// через API. По желанию — сценарий в библиотеку и задача-черновик; затем ждёт файла остановки
// и останавливается чисто. Убить процесс (SIGKILL) — крах ядра; перезапуск на том же доме
// прикрепляет живые сессии.
import { appendFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Scenario } from '@agentdeck/contracts/core/scenario';
import { livePin, type LiveRoot } from '../../../../adapters/conformance/__fixtures__/live.ts';
import { bootCore } from '../../../../bootstrap/boot.ts';
import { writeLibraryScenario } from '../../../../conductor/scenario/library.ts';
import { CREATED } from '../../../../journal/__fixtures__/journal-harness.ts';
import type { ChildConfig } from './interventions.types.ts';

const raw = process.argv[2];
if (!raw) throw new Error('usage: loop-child.ts <base64url config>');
const cfg = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as ChildConfig;
const notes = join(cfg.out, 'conduct.jsonl');
const note = (event: string, data: Record<string, unknown> = {}): void => {
  appendFileSync(
    notes,
    `${JSON.stringify({ at: Date.now(), pid: process.pid, runId: cfg.runId, event, ...data })}\n`,
  );
};

try {
  const core = await bootCore({
    home: cfg.home,
    build: 'proof-interventions',
    panelAppData: null,
    loginPath: async () => ({
      path: process.env.PATH ?? '',
      source: 'known-dirs',
      reason: 'proof stand login path',
    }),
    loop: {
      // Дом и профиль CLI — одноразовые: настоящий `~/.claude` человека не читается.
      pin: () => livePin({ home: cfg.cliHome } as LiveRoot),
      pathPrefix: [dirname(process.execPath)],
      sweepMs: 200,
    },
  });
  note('boot', { url: core.url });
  if (cfg.scenario) {
    const wrote = await writeLibraryScenario(core.layout.scenarios, cfg.scenario as Scenario);
    note('scenario', { wrote });
  }
  if (cfg.task) {
    const [kind, id] = cfg.routeId.split(':') as ['stub', string];
    const modelPattern = cfg.task.modelPattern ?? '*';
    const task = await core.registry.create({
      ...CREATED,
      title: cfg.task.title,
      build: 'proof-interventions',
      repos: [{ repoKey: 'r1', path: cfg.task.repo, baseRef: 'main' }],
      scenario: cfg.task.scenario,
      modelCeiling: cfg.task.ceiling,
      allowedRoutes: cfg.task.adapters.map((adapter) => ({
        adapter,
        route: { kind, id: `${kind}:${id}` },
        modelPattern,
      })),
      ...(cfg.task.planFloor ? { planFloor: cfg.task.planFloor } : {}),
    });
    note('task', { taskId: task.taskId });
  }
  const stopFile = join(cfg.out, `stop-${cfg.runId}`);
  while (!existsSync(stopFile)) await new Promise((r) => setTimeout(r, 100));
  await core.stop();
  note('stopped');
} catch (error) {
  note('error', { error: error instanceof Error ? (error.stack ?? error.message) : String(error) });
  process.exitCode = 3;
}
