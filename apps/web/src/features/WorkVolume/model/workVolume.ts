import type { ConfigView, CoreConfig } from '@agentdeck/contracts/core/config';
import type { WorkVolumeStatus } from '@agentdeck/contracts/work-volume';

/**
 * Модель карточки «Рабочий том»: новый документ настройки ядра, проверка корня из окна включения,
 * команды заведения Dev Drive. Нужна ли настройка на этой ОС, решает сервер (состояние
 * `not-needed`). Чистые функции — карточка и тесты зовут их напрямую.
 */

/** Полный путь Windows: буква диска и разделитель, не длиннее 260 — как в схеме раздела ядра. */
export function isVolumeRoot(root: string): boolean {
  const value = root.trim();
  return value.length > 0 && value.length <= 260 && /^[A-Za-z]:[\\/]/.test(value);
}

/** Корень, который окно включения предлагает: прежний корень раздела, иначе умолчание ОС. */
export function proposedRoot(status: WorkVolumeStatus, view: ConfigView | undefined): string {
  return view?.doc.workVolume?.root ?? status.root ?? status.defaultRoot;
}

/**
 * Документ настройки с включённым или выключенным томом. Остальные поля раздела (`copies`, `temp`,
 * `minFreeBytes`) сохраняются; выключение оставляет корень — по нему панель и ядро узнают копии,
 * положенные до выключения. Документ — весь действующий, с отпечатком: чужая запись между чтением и
 * сохранением — 409, а не затирание.
 */
export function withWorkVolume(
  view: ConfigView,
  change: { enabled: boolean; root: string },
): { doc: CoreConfig; baseDigest: string } {
  const doc: CoreConfig = {
    ...view.doc,
    workVolume: { ...view.doc.workVolume, enabled: change.enabled, root: change.root.trim() },
  };
  return { doc, baseDigest: view.digest };
}

/** Гигабайты с одним знаком: `91.5`; запятая или точка — дело языка карточки. */
export function gib(bytes: number, language: string): string {
  const value = bytes / 2 ** 30;
  return value.toLocaleString(language === 'ru' ? 'ru-RU' : 'en-US', {
    maximumFractionDigits: 1,
    minimumFractionDigits: value < 10 ? 1 : 0,
  });
}

export interface SetupStep {
  /** Ключ пояснения шага в `workVolume.*`. */
  hint: string;
  /** Команда; нет — шаг без команды (путь в настройках Windows). */
  command?: string;
}

/** Буква тома из корня (`V:\wt` → `V`); иначе `V`, как у подсказки создания. */
function letterOf(root: string): string {
  return /^([A-Za-z]):/.exec(root.trim())?.[1]?.toUpperCase() ?? 'V';
}

/**
 * Команды заведения Dev Drive — те же шаги, что у проверенного скрипта создания тома: diskpart
 * создаёт динамический файл диска, `Format-Volume -DevDrive` форматирует ReFS, `fsutil devdrv trust`
 * выставляет доверие, задача подключает файл после перезагрузки.
 */
export function setupSteps(root: string): SetupStep[] {
  const letter = letterOf(root);
  const winRoot = root.trim() || `${letter}:\\wt`;
  return [
    {
      hint: 'step_win32_create',
      command: [
        `$Vhd = 'C:\\DevDrives\\agentdeck.vhdx'; $Letter = '${letter}'`,
        'New-Item -ItemType Directory -Force -Path (Split-Path $Vhd) | Out-Null',
        '$s = Join-Path $env:TEMP agentdeck-vd.txt',
        '"create vdisk file=`"$Vhd`" maximum=87040 type=expandable`r`nselect vdisk file=`"$Vhd`"`r`nattach vdisk`r`ncreate partition primary`r`nassign letter=$Letter" | Set-Content -Encoding ascii $s',
        'diskpart /s $s',
        'Format-Volume -DriveLetter $Letter -DevDrive -FileSystem ReFS -NewFileSystemLabel agentdeck-dev -Confirm:$false',
        'fsutil devdrv trust "${Letter}:"',
        `New-Item -ItemType Directory -Force -Path '${winRoot}' | Out-Null`,
      ].join('\n'),
    },
    {
      hint: 'step_win32_attach',
      command: [
        "$Vhd = 'C:\\DevDrives\\agentdeck.vhdx'; $Attach = 'C:\\DevDrives\\attach-agentdeck.txt'",
        '"select vdisk file=`"$Vhd`"`r`nattach vdisk" | Set-Content -Encoding ascii $Attach',
        'Register-ScheduledTask -TaskName agentdeck-devdrive-attach -Action (New-ScheduledTaskAction -Execute diskpart.exe -Argument "/s `"$Attach`"") -Trigger (New-ScheduledTaskTrigger -AtStartup) -User SYSTEM -RunLevel Highest -Force',
      ].join('\n'),
    },
    { hint: 'step_win32_gui' },
  ];
}
