import type { workVolumeRu } from '../../ru/topics/workVolume';

/** Typed against the Russian topic: a key cannot be forgotten in translation. */
export const workVolumeEn: typeof workVolumeRu = {
  topic: {
    title: 'Work volume',
    summary:
      'Dev Drive on Windows for temporary files and copies: Defender does not hold file opens, ReFS copies by blocks',
    lead:
      'Agents, tests and dependency installs write thousands of small files. The work volume is a ' +
      'separate fast Windows volume (Dev Drive) where the panel and the core put temporary folders ' +
      'and task and branch copies. Main project folders and settings stay where they are. Turned on ' +
      'with the «Work volume» card in Settings → General; off by default.',

    guideTitle: 'What this document covers',
    guideText:
      'First — why it is faster. Then the card frame by frame: off, the turn-on dialog, in use and ' +
      'fallback. Then what goes to the volume, how to set it up and why only on Windows, ' +
      'measurements and fine points.',

    whyTitle: 'Why it is faster',
    whyScan: 'Defender does not hold the file open',
    whyScanText:
      'On the system drive Microsoft Defender scans every file on open. A test that creates and ' +
      'deletes thousands of temporary files waits for the scanner on each. Defender scans Dev Drive ' +
      'in performance mode: the file opens at once and the scan follows.',
    whyClone: 'Copies by blocks, without rewriting',
    whyCloneText:
      'The ReFS file system copies a file by blocks without rewriting the data. A branch copy and a ' +
      'dependency install from the shared store get noticeably shorter.',
    whyNothingElse: 'Nothing else changes',
    whyNothingElseText:
      'The main project folder, CLI and panel settings and the core task journal stay where they ' +
      'were. Only what is temporary anyway or gets recreated goes to the volume.',

    stepsTitle: 'The card step by step',
    stepsCaption: 'Four states of the card — from off to fallback.',
    stepOff: 'Off',
    stepOffText:
      'The volume is off by default. The card explains why it is faster, and «How to set up the ' +
      'volume» holds the PowerShell commands that set Dev Drive up, with a «Copy» button.',
    stepConsent: 'Turn-on dialog',
    stepConsentText:
      'The switch does not turn the volume on at once: a dialog opens with the root (the previous ' +
      'root or the proposed V:\\wt) and the list of what moves to the volume and what stays. ' +
      'The «Turn on» button turns it on. An incomplete path keeps the button disabled.',
    stepReady: 'In use',
    stepReadyText:
      'The core checked the volume: it exists, is healthy and has at least the floor free. The card ' +
      'shows the file system, label, free space and floor. Dev Drive trust cannot be checked ' +
      'without administrator rights — the card says so. Turning the volume on, or moving its ' +
      'root, widens the core settings: the card names it by a line “Запись расширила настройку ' +
      '(рабочий том): …” under the switch.',
    stepFallback: 'Fallback',
    stepFallbackText:
      'The volume is gone, unhealthy or below the floor — everything quietly goes to the old places, ' +
      'the card names the reason in the core’s words and opens the setup hint. Work does not stop.',

    movesTitle: 'What goes to the volume and what stays',
    movesTemp: 'Temporary folders',
    movesTempText:
      'The session folder of every CLI (the core sets TEMP, TMP and TMPDIR before launch), checks, ' +
      'dependency installs, panel autotests and mutation checks.',
    movesCopies: 'Copies',
    movesCopiesText:
      'Core task copies and panel branch copies — under the volume root, in a folder that mirrors ' +
      'the main folder path. The panel recognises them as copies of their project.',
    movesStays: 'Stays in place',
    movesStaysText:
      'Main project folders, CLI and panel settings, the core task journal. Copies made before are ' +
      'not moved: new ones go to the volume, old ones live until they end.',

    allClisTitle: 'All ten CLIs',
    allClisText:
      'The core sets the session temporary folder before launching any CLI, so the setting applies ' +
      'equally to Claude Code, Codex, Gemini, Qwen, Continue, Goose, Kimi, Cursor, OpenCode and Aider.',

    setupTitle: 'How to set up Dev Drive',
    setupText:
      'A ReFS volume in a disk file (takes only what is written). Created in PowerShell as ' +
      'administrator — the card has the commands — or in Settings → System → Storage → Disks & ' +
      'volumes. A scheduled task attaches the file after a reboot. Default root — V:\\wt.',
    onlyWindowsTitle: 'Windows only',
    onlyWindowsText:
      'Linux and macOS have no such setting: the card says it is not needed. The Dev Drive gain ' +
      'comes from Defender, which scans every opened file on the system drive, and from ReFS. There ' +
      'the antivirus does not scan every file and the native file system already handles small ' +
      'files fast.',

    numbersTitle: 'Measurements',
    numbersCaption:
      'One Windows 11 machine, one pair of runs — the system drive against Dev Drive. Another ' +
      'machine gives other numbers; the order of the gain stays.',
    numbersName: 'What',
    numbersValue: 'System drive → work volume',
    numberWorktree: '19.1 → 10.8 s',
    numberWorktreeName: 'Branch copy (git worktree add)',
    numberInstall: '30 → 10.5 s',
    numberInstallName: 'Dependency install (pnpm install)',
    numberCore: '360 → 308 s',
    numberCoreName: 'A core test subset, temporary files on the volume',
    numberWeb: '34.2 → 28.2 s',
    numberWebName: 'Interface tests, files on the volume',

    notesTitle: 'Fine points',
    noteCoreDownTitle: 'Core not answering — the volume is not used',
    noteCoreDownText:
      'The core decides whether the volume is fit. Until it answers nothing goes to the volume, and ' +
      'the switch is disabled: there is nowhere to write the setting.',
    noteOffTitle: 'Turning off keeps the root',
    noteOffText:
      'A turned-off volume gets nothing new, but the root stays in the setting: by it the panel and ' +
      'the core recognise copies made before and finish them.',
    noteSweepTitle: 'Leftovers clean themselves up',
    noteSweepText:
      'A run folder is removed when the run ends. If the panel crashed mid-run, on the next start ' +
      'it removes its own run folders older than a day; folders of other stands on the same volume ' +
      'are left alone.',
    noteStrictTitle: 'Only a human turns it on',
    noteStrictText:
      'The setting is machine-wide, wider than any task: it is written to the core setting with a ' +
      'strict permission check. The panel agent and the server do not write it.',
  },

  shots: {
    card: {
      '01-off':
        'The «Work volume» card is off: why it is faster, measurements and the folded Dev Drive setup hint',
      '02-consent': 'Turn-on dialog: the root on the volume, what moves there and what stays',
      '03-ready': 'The volume is in use: file system, label, free space, floor and unchecked trust',
      '04-fallback':
        'The volume is on but not used: the reason in the core’s words and the setup hint opened',
    },
  },
};
