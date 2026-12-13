import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { writeJsonFile } from '../../lib/safe-io/write.ts';

/** Сколько последних меток помнить: сообщений человека за часы работы — сотни, не тысячи. */
const SENT_ONCE_CAP = 2000;

/**
 * Метки сообщений, уже отданных агенту (`clientId` тела отправки).
 *
 * Слово на ходу доходит до агента, а ответ на запрос клиент может потерять:
 * обрыв связи, телефон ушёл в фон, запрос дольше срока ожидания. Клиент тогда
 * ставит слово в свою очередь и досылает его по концу хода новым запуском —
 * агент получал ответ человека дважды, а группа на паузе просыпалась от
 * второго (карточка 33 прогона 20.10). Повтор метки сервер узнаёт здесь.
 *
 * Метки хранятся только последние `SENT_ONCE_CAP`. С путём к файлу они переживают
 * перезапуск панели (dev-watch, обновление, сбой): телефон дошлёт слово новой панели,
 * у которой прогона уже нет, — без файла она завела бы по нему второй ход. Файл —
 * страховка, а не журнал: не читается или не пишется — метки живут в памяти, отправка
 * от этого не падает.
 */
export class SentOnce {
  private readonly ids = new Set<string>();

  private readonly file: string | undefined;
  private readonly cap: number;

  constructor(file?: string, cap: number = SENT_ONCE_CAP) {
    this.file = file;
    this.cap = cap;
    if (file) this.load(file);
  }

  has(id: string): boolean {
    return this.ids.has(id);
  }

  remember(id: string): void {
    this.ids.delete(id);
    this.ids.add(id);
    // Set держит порядок вставки — первая метка и есть самая старая.
    while (this.ids.size > this.cap) {
      const oldest = this.ids.values().next().value;
      if (oldest === undefined) break;
      this.ids.delete(oldest);
    }
    this.save();
  }

  private load(file: string): void {
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
      if (!Array.isArray(parsed)) return;
      for (const id of parsed) if (typeof id === 'string' && id) this.ids.add(id);
      while (this.ids.size > this.cap) {
        const oldest = this.ids.values().next().value;
        if (oldest === undefined) break;
        this.ids.delete(oldest);
      }
    } catch {
      // Нет файла или он повреждён — начинаем с пустой памяти.
    }
  }

  private save(): void {
    if (!this.file) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeJsonFile(this.file, [...this.ids], { preserveForm: false });
    } catch {
      // Диск недоступен — метки остаются в памяти процесса.
    }
  }
}
