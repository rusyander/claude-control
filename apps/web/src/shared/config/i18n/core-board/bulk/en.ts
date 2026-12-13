import type { coreBoardBulkRu } from './ru.ts';

/** Board card selection and bulk moves; typed against the Russian module. */
export const coreBoardBulkEn: typeof coreBoardBulkRu = {
  select: {
    card: 'Select «{{title}}»',
    all: 'Select all ({{count}})',
    allFiltered: 'Select all filtered ({{count}})',
  },
  bar: {
    label: 'Actions on the selected cards',
    selected: 'Selected: {{count}}',
    clear: 'Clear selection',
  },
  move: {
    all: '{{label}} ({{ok}})',
    partial: '{{label}} ({{ok}} of {{total}})',
    none: 'None of the selected cards has this move right now',
  },
  merge: {
    label: 'Merge into one task',
    hint: 'The other entries fold into the first one shown: «{{title}}»',
    few: 'Select at least two inbox entries',
    many: 'One move merges at most {{max}} entries — deselect the extra ones',
    notMergeable: 'Only inbox entries merge: the selection holds others',
    pending: 'Merging…',
    done: 'Entries merged',
  },
  group: {
    label: 'Make a group',
    hint: 'The entries stay separate and their tasks share a group. The others join «{{title}}»',
    few: 'Select at least two Inbox or Queue entries',
    notGroupable: 'Only Inbox and Queue entries join a group: the selection holds others',
    mixed:
      'The selection holds entries from different groups — remove the extra ones from their groups first',
  },
  prepared:
    'Prepared by the panel assistant: «{{action}}». Check the selection and press the button',
  run: {
    progress: 'Moved {{done}} of {{total}}',
    grouped: 'Linked {{n}}',
    groupedProgress: 'Linked {{done}} of {{total}}',
    stop: 'Stop',
    stopping: 'Stopping after the current card',
    moved: 'Moved {{n}}',
    refused: 'refused {{n}}',
    rest: '{{n}} left',
    retry: 'Retry ({{n}})',
    dismiss: 'Close',
    refusals: 'Why they did not move',
    line: '«{{title}}» — {{reason}}',
    skipped: 'Cards left without this move: {{n}}',
  },
  confirm: {
    title: 'Confirm the bulk move',
    description:
      '{{move}}: {{n}} cards. They go to the core one by one; stop at any time, the cards already moved stay where they are.',
    confirm: 'Move',
  },
  drag: {
    reject: 'Reject: drop here',
    noDrop: 'Cannot drop here: the task journal drives this column',
    label: 'Drag «{{title}}»',
  },
};
