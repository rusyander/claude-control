import type { extraConnectionsRu } from './ru.ts';

/** English texts of «Other connections»; typed against the Russian module. */
export const extraConnectionsEn: typeof extraConnectionsRu = {
  title: 'Other connections',
  hint: 'A second site or instance of the same system, with its own address and key. The key goes only to its own site; an inbox source picks its connection itself.',
  none: 'No other connections.',
  add: 'Add a connection',
  limit: 'One system cannot have more than 10 extra connections.',
  label: 'Name',
  labelHint: 'The name the «Connected systems» strip and the «Connection» choice show.',
  idLine: 'Name for sources: {{id}} — fixed once saved.',
  token: 'Access key',
  enabled: 'On',
  off: 'off',
  enabledAria: 'Turn on connection {{name}}',
  edit: 'Edit',
  editAria: 'Edit connection {{name}}',
  check: 'Check the link',
  checkAria: 'Check the link of connection {{name}}',
  remove: 'Remove',
  removeAria: 'Remove connection {{name}}',
  removeTitle: 'Remove connection «{{name}}»?',
  removeDescription: 'The address, key and check result of the connection are removed.',
  removeSources_one:
    '{{count}} inbox source uses it — it stops reading until another connection is picked in «Sources».',
  removeSources_few:
    '{{count}} inbox sources use it — they stop reading until another connection is picked in «Sources».',
  removeSources_many:
    '{{count}} inbox sources use it — they stop reading until another connection is picked in «Sources».',
  removeSources_other:
    '{{count}} inbox sources use it — they stop reading until another connection is picked in «Sources».',
  keyMask: 'key {{mask}}',
  noKey: 'no key',
  sources_one: '{{count}} inbox source',
  sources_few: '{{count}} inbox sources',
  sources_many: '{{count}} inbox sources',
  sources_other: '{{count}} inbox sources',
};
