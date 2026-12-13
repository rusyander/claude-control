import type { SystemMessageCode } from '@agentdeck/contracts/server-messages';

export const systemEn: Record<SystemMessageCode, string> = {
  'analytics-pricing-refresh-failed': 'Could not refresh the price list: {{failure}}',
  'analytics-scan-worker-exit': 'The analytics scan thread exited with code {{code}}',
  'session-processes-unavailable':
    'Could not read the process list, so where the session runs cannot be checked right now. Try again.',
  'endpoint-profile-not-found': 'Custom endpoint profile not found.',
  'value-too-long': 'The value exceeds the allowed length.',
  'remote-settings-invalid': 'The settings are invalid',
  'remote-device-invalid': 'The device is described incorrectly',
  'power-request-invalid': 'The sleep or hibernation request is malformed',
  'power-unavailable':
    'This mode is not available on the computer — check that it is enabled in the system',
  'remote-device-token-unspecified': 'No device token specified',
  'location-not-found':
    'The .claude folder was not found automatically. Specify its path manually in the app settings.',
  'location-dir-missing': 'The folder does not exist: {{dir}}',
  'location-is-file': 'This is a file, not a folder: {{dir}}',
  'location-dir-unavailable': 'The folder is unavailable: {{dir}}',
  'location-dir-unreadable': 'No permission to read the folder: {{dir}}',
  'location-app-data-failed': 'The panel data folder in {{root}} cannot be created: {{detail}}',
  'core-absent': 'The task core is not running',
  'core-unverified': 'The task core did not prove its identity: the request was not sent',
  'core-unreachable': 'The task core does not answer',
  'core-starting': 'The task core is starting',
  'core-fault': 'The task core keeps failing to start: restart needed',
  'core-link-missing': 'The core was not found: {{reason}}',
  'core-link-unreachable': 'The core did not answer: {{reason}}',
};
