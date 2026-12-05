/**
 * Операции над vault и состояние путей. Единственный источник порядка — серверный seq;
 * prevSeq — оптимистичная блокировка по конкретному пути.
 */

export type Kind = 'file' | 'dir';

export interface PutOp {
  op: 'put';
  path: string;
  kind: Kind;
  /** hex64; для kind='dir' — null */
  hash: string | null;
  size: number;
  mtime: number;
  /** seq пути в snapshot клиента; null — путь для клиента новый */
  prevSeq: number | null;
  /** E2EE: HMAC от casefold-пути — сервер не может посчитать его сам */
  pathKey?: string;
  /** E2EE: подсказка «текст/бинарь» для retention — по зашифрованному пути не определить */
  text?: boolean;
}

export interface DeleteOp {
  op: 'delete';
  path: string;
  prevSeq: number;
}

export interface RenameOp {
  op: 'rename';
  fromPath: string;
  path: string;
  kind: Kind;
  hash: string | null;
  size: number;
  mtime: number;
  /** seq пути fromPath */
  prevSeq: number;
  pathKey?: string;
  text?: boolean;
}

export type CommitOp = PutOp | DeleteOp | RenameOp;

/** Текущее состояние пути на сервере (строка entries). */
export interface EntryState {
  path: string;
  kind: Kind;
  hash: string | null;
  size: number;
  mtime: number;
  deleted: boolean;
  seq: number;
  deviceId: string;
  ts: number;
}

/** Строка oplog — история версий. */
export interface OplogEntry {
  seq: number;
  op: CommitOp['op'];
  path: string;
  fromPath: string | null;
  kind: Kind;
  hash: string | null;
  size: number;
  mtime: number;
  prevSeq: number | null;
  deviceId: string;
  ts: number;
}
