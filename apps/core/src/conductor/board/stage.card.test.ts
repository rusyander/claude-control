import { boardEntrySchema, type BoardEntry } from '@agentdeck/contracts/core/board';
import { afterEach, describe, expect, it } from 'vitest';
import { CREATED, deps, fakeClock, tempDir } from '../../journal/__fixtures__/journal-harness.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { createTaskRegistry, type TaskRegistry } from '../tasks.ts';
import { foldTask } from './read.ts';
import { entryCard, taskCard } from './stage.ts';

/**
 * Карточка задачи, начатой из записи «Входящих»: свойства тикета (исполнитель, автор, тип) идут за
 * ней и после старта, а без записи или без блока свойств — ключа `ticket` нет вовсе.
 */

const opened: TaskRegistry[] = [];
afterEach(() => {
  for (const r of opened.splice(0)) r.closeAll();
});

function entry(over: Partial<BoardEntry> = {}): BoardEntry {
  return boardEntrySchema.parse({
    entryId: newId(),
    state: 'started',
    rank: 3,
    stop: 'mr',
    preset: 'tracker-ticket',
    source: {
      kind: 'tracker',
      system: 'jira',
      key: 'PROJ-7',
      url: 'https://t.example/PROJ-7',
      title: 'Кнопка',
    },
    launch: {
      kind: 'fields',
      fields: {
        title: 'Кнопка',
        request: 'тело',
        repos: [],
        source: { kind: 'tracker', key: 'PROJ-7', title: 'Кнопка', body: 'тело', fetchedAt: 1 },
      },
    },
    createdAt: 1,
    ...over,
  });
}

async function state() {
  const dir = tempDir('board-stage-card-');
  const registry = createTaskRegistry(dir, deps({ clock: fakeClock() }));
  opened.push(registry);
  const { taskId } = await registry.create(CREATED);
  registry.closeAll();
  return foldTask(dir, taskId);
}

describe('task card keeps the ticket facts of its entry', () => {
  const ticket = {
    assignees: ['Анна Петрова'],
    author: 'Иван Ким',
    labels: ['ui'],
    components: [],
    type: 'Bug',
  };

  it('a started task shows assignee, author and type of the entry it grew from', async () => {
    const card = taskCard(await state(), entry({ ticket }));
    expect(card.ticket).toEqual(ticket);
    expect(card.entryId).toBeDefined();
  });

  it('no entry, or an entry without a ticket block, leaves the key out', async () => {
    const s = await state();
    expect(taskCard(s)).not.toHaveProperty('ticket');
    expect(taskCard(s, entry())).not.toHaveProperty('ticket');
  });

  it('an entry card still carries the same block (inbox tile and started tile read one shape)', () => {
    const card = entryCard(entry({ state: 'inbox', ticket }));
    expect(card?.ticket).toEqual(ticket);
  });
});
