import type { SystemMessageCode } from '@agentdeck/contracts/server-messages';

export const systemRu: Record<SystemMessageCode, string> = {
  'analytics-pricing-refresh-failed': 'Не удалось обновить прайс: {{failure}}',
  'analytics-scan-worker-exit': 'Поток обхода аналитики завершился с кодом {{code}}',
  'session-processes-unavailable':
    'Не удалось получить список процессов — где идёт сессия, сейчас не проверить. Попробуйте ещё раз.',
  'endpoint-profile-not-found': 'Профиль своего эндпоинта не найден.',
  'value-too-long': 'Значение превышает допустимую длину.',
  'remote-settings-invalid': 'Настройки заданы неверно',
  'remote-device-invalid': 'Устройство описано неверно',
  'power-request-invalid': 'Запрос на сон или гибернацию составлен неверно',
  'power-unavailable': 'Этого режима на компьютере нет — проверьте, что он включён в системе',
  'remote-device-token-unspecified': 'Не указан токен устройства',
  'location-not-found':
    'Каталог .claude не найден автоматически. Укажите путь к нему вручную в настройках приложения.',
  'location-dir-missing': 'Каталог не существует: {{dir}}',
  'location-is-file': 'Это файл, а не каталог: {{dir}}',
  'location-dir-unavailable': 'Каталог недоступен: {{dir}}',
  'location-dir-unreadable': 'Нет прав на чтение каталога: {{dir}}',
  'location-app-data-failed': 'Каталог данных панели в {{root}} не создаётся: {{detail}}',
  'core-absent': 'Ядро задач не запущено',
  'core-unverified': 'Ядро задач не подтвердило себя: запрос не отправлен',
  'core-unreachable': 'Ядро задач не отвечает',
  'core-starting': 'Ядро задач поднимается',
  'core-fault': 'Ядро задач не запускается: нужен перезапуск',
  'core-link-missing': 'Ядро не найдено: {{reason}}',
  'core-link-unreachable': 'Ядро не ответило: {{reason}}',
};
