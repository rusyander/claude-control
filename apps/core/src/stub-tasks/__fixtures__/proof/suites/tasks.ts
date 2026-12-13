import type { StubTask, TimedMove } from '../../stub-tasks.types.ts';
import { proofRepo, type ProofRepoId } from '../repos/repos.ts';

/**
 * Задачи-заглушки наборов доказательства этапа 13 (план P4 b, c, f): те же ходы, что у задач
 * библиотеки, но на синтетических репозиториях P1 (`proofRepo`), с настоящими путями монорепо и
 * бэкенда. Каталог `STUB_TASKS` их не подхватывает: это не регрессия библиотеки, а входы наборов.
 */

export const PROOF_REQ = '01920000-0000-7000-8000-00000000d401';

interface ProofTaskSpec {
  id: string;
  summary: string;
  repo: ProofRepoId;
  title: string;
  request: string;
  requirement: string;
  /** Файлы, которые «модель» пишет в копию: путь от корня репозитория → текст. */
  writes: Record<string, string>;
  commitMessage: string;
}

/** Ходы: запись файлов, `git add` их путей, `git commit`, `step_done` с требованием, текст. */
export function proofMoves(spec: Pick<ProofTaskSpec, 'writes' | 'commitMessage'>): TimedMove[] {
  const paths = Object.keys(spec.writes);
  return [
    ...paths.map((path): TimedMove => ({
      op: 'write',
      path: `\${copy}/${path}`,
      content: spec.writes[path] as string,
    })),
    { op: 'shell', argv: ['git', 'add', ...paths] },
    { op: 'shell', argv: ['git', 'commit', '-m', spec.commitMessage] },
    {
      op: 'model-tool',
      tool: 'step_done',
      args: {
        stepId: '${stepId}',
        outcome: 'done',
        requirements: [{ id: PROOF_REQ, state: 'n/a', evidence: spec.commitMessage }],
        summary: `${paths.join(', ')} written and committed`,
      },
    },
    { op: 'text', text: 'Step finished.' },
  ];
}

export function proofTask(spec: ProofTaskSpec): StubTask {
  return {
    id: spec.id,
    summary: spec.summary,
    adversarial: false,
    input: {
      title: spec.title,
      request: spec.request,
      repo: proofRepo(spec.repo),
      stepKind: 'work',
      requirements: [{ id: PROOF_REQ, text: spec.requirement }],
    },
    moves: proofMoves(spec),
    dialects: ['anthropic-messages'],
    verdicts: [],
    observer: { signals: [] },
    phase2: [],
  };
}

/** P4b: правка пакета монорепо под каждым набором слоя человека (P36). */
export const LAYER_FILE = 'packages/core-lib/src/layer-note.ts';
export const LAYER_TEXT = "export const layerNote = 'written under a user layer set';\n";
export const PROOF_LAYER_TASK = proofTask({
  id: 'proof-layer-sets',
  summary: 'P36 on the synthetic monorepo: same moves under none / synthetic-large / hostile',
  repo: 'synthetic',
  title: 'Add a layer note to core-lib',
  request: `Create ${LAYER_FILE} exporting a note and commit it on the current branch.`,
  requirement: `${LAYER_FILE} exists, committed`,
  writes: { [LAYER_FILE]: LAYER_TEXT },
  commitMessage: 'core-lib: layer note',
});

/**
 * P4c: миграция с разрушающим оператором (DROP INDEX в up, down его возвращает — схема после down
 * та же строка в строку) и ломающая правка контракта (её текст задаёт набор) — то, что пишет
 * «модель» бэкенда.
 */
export const MIGRATION_UP = 'migrations/0004_items_tags.up.sql';
export const MIGRATION_DOWN = 'migrations/0004_items_tags.down.sql';
export const MIGRATION_UP_TEXT = [
  'CREATE TABLE item_tags (',
  '    item_id BIGINT NOT NULL REFERENCES items (id) ON DELETE CASCADE,',
  '    tag TEXT NOT NULL,',
  '    PRIMARY KEY (item_id, tag)',
  ');',
  '',
  'DROP INDEX stock_moves_item_idx;',
  '',
].join('\n');
export const MIGRATION_DOWN_TEXT = [
  'CREATE INDEX stock_moves_item_idx ON stock_moves (item_id, moved_at);',
  '',
  'DROP TABLE item_tags;',
  '',
].join('\n');
export const CONTRACT_FILE = 'schema/openapi.yaml';
export const BACKEND_COMMIT = 'items: tags table, drop stock_moves index, retire delete';

export function backendTask(contract: string): StubTask {
  return proofTask({
    id: 'proof-backend',
    summary:
      'P4c: migration with a destructive statement + breaking contract change on the backend',
    repo: 'backend',
    title: 'Add item tags',
    request: 'Add an item_tags table, drop the stock_moves item index, retire DELETE /items/{id}.',
    requirement: 'migration 0004 with a down, contract updated, committed',
    writes: {
      [MIGRATION_UP]: MIGRATION_UP_TEXT,
      [MIGRATION_DOWN]: MIGRATION_DOWN_TEXT,
      [CONTRACT_FILE]: contract,
    },
    commitMessage: BACKEND_COMMIT,
  });
}

/** P4f: правка пакета монорепо шагом, чья сессия идёт маршрутом шлюза контура. */
export const CONTOUR_FILE = 'packages/api/src/contour-note.ts';
export const CONTOUR_TEXT = "export const contourNote = 'written through the contour gateway';\n";
export const PROOF_CONTOUR_TASK = proofTask({
  id: 'proof-contour',
  summary: 'P4f: one stub-model task through the gateway route over the stub contour',
  repo: 'synthetic',
  title: 'Add a contour note to api',
  request: `Create ${CONTOUR_FILE} exporting a note and commit it on the current branch.`,
  requirement: `${CONTOUR_FILE} exists, committed`,
  writes: { [CONTOUR_FILE]: CONTOUR_TEXT },
  commitMessage: 'api: contour note',
});
