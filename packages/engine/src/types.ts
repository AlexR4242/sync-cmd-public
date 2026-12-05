import type { EntryState, Kind } from '@sync-cmd/protocol';

/** Снимок: что сервер знал о пути на момент последней успешной синхронизации + локальные stat для быстрой проверки. */
export interface PathEntry {
  path: string;
  kind: Kind;
  hash: string | null;
  size: number;
  seq: number;
  localMtime: number;
  localSize: number;
  /** когда localMtime/localSize были зафиксированы: правка в ту же секунду («racy») требует пересчёта хеша */
  checkedAt?: number;
  /** false — путь исключён правилами на этом устройстве и на диске не лежит */
  materialized: boolean;
}

/** Результат сканирования локального пути; hash заполняется только для изменённых. */
export interface LocalStat {
  path: string;
  kind: Kind;
  size: number;
  mtime: number;
  hash?: string | null;
}

export type LocalStatus = 'same' | 'modified' | 'missing' | 'new';
export type RemoteStatus = 'same' | 'modified' | 'deleted' | 'new';

/** Роль устройства для пути в комнате живого редактирования (спека 15.2); null — комнаты нет или в ней одно устройство */
export type LiveRole = 'leader' | 'follower' | null;

export type Action =
  | { type: 'noop'; path: string }
  | { type: 'adopt'; path: string; entry: EntryState }
  | { type: 'download'; path: string; entry: EntryState }
  | { type: 'deleteLocal'; path: string; seq: number }
  | { type: 'renameLocal'; fromPath: string; path: string; entry: EntryState }
  | { type: 'upload'; path: string; kind: Kind; hash: string | null; size: number; mtime: number; prevSeq: number | null }
  | { type: 'uploadDelete'; path: string; prevSeq: number }
  | { type: 'uploadRename'; fromPath: string; path: string; kind: Kind; hash: string | null; size: number; mtime: number; prevSeq: number }
  | { type: 'resurrect'; path: string; kind: Kind; hash: string | null; size: number; mtime: number; prevSeq: number }
  | { type: 'conflict'; path: string; local: LocalStat; remote: EntryState; base: PathEntry | null };

export interface EngineConfig {
  deviceId: string;
  deviceName: string;
  vaultId: string;
  chunkSize: number;
  parallelism: number;
  maxFileBytes: number | null;
  debounceMs: number;
  maxBatchDelayMs: number;
  rescanIntervalMs: number | null;
  textMergeMaxBytes: number;
  baseCacheMaxBytes: number;
  /**
   * Сохранять ли у скачанного файла время изменения исходного устройства (по умолчанию — да, для всех).
   * Obsidian перечитывает свои настройки, только если файл новее его последнего сохранения, поэтому
   * настройки плагин просит записывать с текущим временем: иначе они оказываются «старее» и игнорируются.
   */
  keepSourceMtime?: (path: string) => boolean;
}

export type SyncState = 'idle' | 'syncing' | 'offline' | 'error' | 'paused' | 'unpaired';

export interface SyncProgress {
  phase: 'pull' | 'scan' | 'download' | 'upload';
  done: number;
  total: number;
  bytesDone: number;
  bytesTotal: number;
  startedAt: number;
  currentPath?: string;
}

export type SyncActivityAction =
  | 'download'
  | 'upload'
  | 'delete-local'
  | 'delete-remote'
  | 'rename-local'
  | 'rename-remote'
  | 'merge'
  | 'conflict'
  | 'error';

export interface SyncActivityEvent {
  ts: number;
  action: SyncActivityAction;
  path: string;
  size?: number;
  detail?: string;
}

export interface SyncStatus {
  state: SyncState;
  lastSyncAt: number | null;
  pending: number;
  /** из них — вложения, отложенные политикой «только по Wi-Fi» */
  waitingWifi: number;
  lastError: string | null;
  conflicts: number;
  progress?: SyncProgress | null;
}
