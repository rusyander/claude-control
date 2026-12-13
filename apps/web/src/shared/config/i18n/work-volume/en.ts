import type { workVolumeRu } from './ru.ts';

/** English texts of the «Work volume» card in Settings → General; typed against the Russian module. */
export const workVolumeEn: typeof workVolumeRu = {
  title: 'Work volume',
  toggle: 'Work volume for copies and temporary files',
  lead: 'A separate fast volume for what agents write as thousands of small files: temporary folders of sessions and checks, task and branch copies. Main projects and settings stay where they are. Off by default.',
  allClis:
    'Applies to all ten CLIs: the core sets the session temporary folder before launching any of them — Claude Code, Codex, Gemini, Qwen, Continue, Goose, Kimi, Cursor, OpenCode and Aider.',

  state_off: 'Off',
  state_ready: 'In use',
  state_fallback: 'On, but not in use',
  state_issue: 'Setting not in effect',
  'state_core-down': 'Core is not answering',
  loading: 'Reading the volume state…',
  loadFailed: 'Could not read the volume state: {{reason}}',

  whyTitle: 'Why it is faster',
  whyIntro:
    'Tests, dependency installs and branch copies are thousands of small files: create, write, read, delete. On the system drive two things slow every such operation down — the antivirus scans the file on each open, and the file system keeps a full journal for it.',
  whyDevDrive:
    'Dev Drive is a Windows volume on the ReFS file system. Microsoft Defender scans it in performance mode: the file opens at once and the scan follows without holding the work up. ReFS copies by blocks without rewriting the data. Measured on this machine: branch copy 19.1 → 10.8 s, dependency install 30 → 10.5 s, a core test subset 360 → 308 s, interface tests 34.2 → 28.2 s.',
  whyWhatMoves:
    'Goes to the volume: temporary folders of sessions, checks and installs, task and branch copies, mutation-check copies. Stays: main project folders, CLI and panel settings, the core task journal.',
  notNeeded:
    'This system does not need the setting. On Windows a separate volume speeds work up because Microsoft Defender scans every file on open on the system drive, while on Dev Drive the scan follows without holding the file. Here the antivirus does not scan every opened file and the native file system already handles thousands of small files fast, so copies and temporary folders stay where they are.',

  root: 'Root',
  fs: 'File system',
  label: 'Label',
  health: 'Health',
  space: 'Free',
  spaceValue: '{{free}} of {{total}}',
  floor: 'Floor',
  floorHint: 'Less free space — copies and temporary files go back to their old places.',
  trust: 'Dev Drive trust',
  trustUnknown: 'not checked without administrator rights',
  copies: 'Task and branch copies',
  temp: 'Temporary folders',
  on: 'on the volume',
  offPart: 'in the old place',
  gib: '{{value}} GB',

  fallbackTitle: 'The volume is not used — everything goes to the old places',
  fallbackReason: 'Reason: {{reason}}',
  issueTitle: 'The setting section failed the core check and is not in effect',
  coreDownTitle: 'The task core is not answering',
  coreDownText:
    'Nothing goes to the volume until the core answers. The volume can be switched on and off once the core runs again.',

  enable: 'Turn on…',
  disable: 'Turn off',
  disabledToast: 'Work volume is off — new files go to the old places',
  enabledToast: 'Work volume is on',
  saveFailed: 'Could not save: {{reason}}',

  consentTitle: 'Turn on the work volume?',
  consentDescription: 'New files start going to the volume; what is already there stays put.',
  consentRoot: 'Root on the volume',
  consentRootHint:
    'A folder on the fast volume. The core checks that the volume exists, is healthy and has at least the floor free; otherwise it quietly works the old way.',
  consentMoves: 'Moves to the volume',
  consentMovesList:
    'temporary folders of every CLI session, checks and installs; task and branch copies; mutation-check copies',
  consentStays: 'Stays in place',
  consentStaysList: 'main project folders, CLI and panel settings, the core task journal',
  consentRootError: 'A full path is needed: {{example}}',
  confirm: 'Turn on',
  cancel: 'Cancel',

  setupTitle: 'How to set up the volume',
  setupHint: 'No volume yet — PowerShell commands. Run them, then turn the volume on above.',
  copy: 'Copy',
  copied: 'Command copied',
  step_win32_create:
    'PowerShell as administrator: a disk file up to 85 GB (takes only what is written), a ReFS Dev Drive volume, trust and the root.',
  step_win32_attach:
    'Windows does not reattach the disk file after a reboot by itself — a task attaches it at startup.',
  step_win32_gui:
    'Without a command line: Settings → System → Storage → Disks & volumes → Create Dev Drive.',
};
