import type { StatePort } from './ports.js';
import type { PathEntry } from './types.js';

/**
 * Резервная копия состояния движка: снимок и номер последней синхронизации.
 *
 * На Android WebView может найти IndexedDB повреждённой (приложение убили посреди записи) и удалить её
 * целиком — тогда устройство забывает, какие версии файлов видело, и следующая синхронизация идёт как
 * первое подключение: мастер объединения, сравнение без базы, conflict-копии. Копия, снятая после
 * успешного цикла, — согласованная пара «снимок + номер»; восстановленная, она для движка выглядит как
 * устройство, пропустившее один цикл, а свои выгруженные за это время версии он признаёт базой сам
 * (см. ownEchoes в reconciler.ts).
 */
export interface StateExport {
  lastSeq: number;
  entries: [string, PathEntry][];
}

/** Записать копию в пустое состояние. Кеш баз и журнал не восстанавливаются: без них движок обходится. */
export async function importState(state: StatePort, data: StateExport): Promise<void> {
  for (const [path, entry] of data.entries) await state.snapshot.set(path, entry);
  await state.settings.set('lastSeq', data.lastSeq);
}
