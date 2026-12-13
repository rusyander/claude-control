/**
 * Корень temp учётной записи ОС — тот, по которому ворота «решает только человек» узнают
 * одноразовый стенд (`osTempRoots` в apps/server/src/routes/chat/human-only/throwaway-stand.ts):
 * Windows — `<профиль>\AppData\Local\Temp` (профиль по токену процесса, `os.userInfo()`), macOS —
 * `/private/tmp` и `/private/var/folders`, прочие — `/tmp` и `/var/tmp`. Шов намеренно не верит
 * TEMP/TMP/TMPDIR (их задаёт окружение), а человек держит TEMP где хочет — слой Dev Drive ставит
 * его на рабочий том (`V:\tmp\cc\…`). Стенд, заведённый от `os.tmpdir()`, лёг бы туда, шов его не
 * узнал бы, и решения браузера проверки получали бы 403 `decision_device_unverified`.
 *
 * `os.tmpdir()` берётся, только если он сам внутри такого корня (свой каталог macOS в
 * `/var/folders`, TEMP по умолчанию в Windows); иначе — первый существующий корень. Близнец списка —
 * серверный `osTempRoots`; расхождение краснит `apps/server/src/lib/throwaway-stand-os-temp.test.ts`.
 */
import { realpathSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { posix, win32 } from 'node:path';

function real(path) {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
}

/** Корни temp ОС без окружения процесса (разрешённые пути существующих). */
export function osTempRootsOf(platform = process.platform) {
  let raw;
  if (platform === 'win32') {
    let home;
    try {
      home = userInfo().homedir;
    } catch {
      home = undefined;
    }
    raw = home ? [win32.join(home, 'AppData', 'Local', 'Temp')] : [];
  } else if (platform === 'darwin') {
    raw = ['/private/tmp', '/private/var/folders'];
  } else {
    raw = ['/tmp', '/var/tmp'];
  }
  return raw.map(real).filter(Boolean);
}

function within(path, root, platform) {
  const paths = platform === 'win32' ? win32 : posix;
  const norm = (value) => {
    const plain = paths.normalize(value).replace(/[\\/]+$/, '');
    return platform === 'win32' ? plain.toLowerCase() : plain;
  };
  const file = norm(path);
  const dir = norm(root);
  return file === dir || file.startsWith(`${dir}${paths.sep}`);
}

/** База каталогов одноразового стенда: `os.tmpdir()` внутри корня temp ОС, иначе сам корень. */
export function osTempBase({ platform = process.platform, temp = tmpdir() } = {}) {
  const roots = osTempRootsOf(platform);
  const own = real(temp);
  if (own && roots.some((root) => within(own, root, platform))) return own;
  if (roots[0]) return roots[0];
  throw new Error(
    `нет корня temp учётной записи ОС (${platform}): одноразовый стенд негде завести так, чтобы панель его узнала`,
  );
}
