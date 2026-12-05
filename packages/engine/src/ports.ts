/**
 * Порты — единственная граница между движком и платформой.
 * Плагин Obsidian, CLI и тесты реализуют их по-своему; движок одинаков.
 */
import type { Kind, ServerEvent } from '@sync-cmd/protocol';
import type { PendingOp } from './journal.js';
import type { PathEntry } from './types.js';

export interface Stat { kind: Kind; size: number; mtime: number }
export interface ListEntry { path: string; kind: Kind; size: number; mtime: number }

export type FsEvent =
  | { type: 'create' | 'modify' | 'delete'; path: string }
  | { type: 'rename'; path: string; oldPath: string };

export interface FsCapabilities {
  caseSensitive: boolean;
  /** readStream доступен (десктоп, CLI) */
  streaming: boolean;
  /** жёсткий предел размера файла, который платформа может прочитать в память */
  maxFileBytes?: number;
}

export interface FileSystemPort {
  capabilities: FsCapabilities;
  list(): AsyncIterable<ListEntry>;
  stat(path: string): Promise<Stat | null>;
  read(path: string): Promise<Uint8Array>;
  readStream?(path: string): AsyncIterable<Uint8Array>;
  writeAtomic(path: string, data: Uint8Array, opts?: { mtime?: number }): Promise<void>;
  mkdir(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  /** в корзину платформы, не безвозвратно */
  remove(path: string): Promise<void>;
  watch(cb: (ev: FsEvent) => void): () => void;
  /** допустим ли путь на этой ОС (Windows: без <>:"|?* и зарезервированных имён) */
  isValidPath(path: string): boolean;
}

export interface KV<V> {
  get(k: string): Promise<V | undefined>;
  set(k: string, v: V): Promise<void>;
  setMany?(entries: [string, V][]): Promise<void>;
  delete(k: string): Promise<void>;
  entries(): AsyncIterable<[string, V]>;
  clear(): Promise<void>;
}

export interface AppendLog<T> {
  append(item: T): Promise<number>;
  all(): Promise<[number, T][]>;
  remove(id: number): Promise<void>;
}

/** Локальное состояние движка: снимок, кеш base-контента для слияния, журнал, настройки. */
export interface StatePort {
  snapshot: KV<PathEntry>;
  baseCache: KV<Uint8Array>;
  journal: AppendLog<PendingOp>;
  settings: KV<unknown>;
}

export interface RestResponse {
  status: number;
  json(): unknown;
  bytes(): Uint8Array;
}

export interface RestRequest {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  query?: Record<string, string>;
  json?: unknown;
  body?: Uint8Array;
  headers?: Record<string, string>;
}

export interface RestClient {
  request(opts: RestRequest): Promise<RestResponse>;
}

export interface EventStream {
  connect(onEvent: (e: ServerEvent) => void, onState: (s: 'open' | 'closed') => void): void;
  disconnect(): void;
}

export interface TransportPort {
  rest: RestClient;
  events: EventStream;
}

export interface CryptoPort {
  hmacSha256(key: Uint8Array, data: Uint8Array): Promise<Uint8Array>;
  /** AES-256-GCM: возвращает ciphertext‖tag(16) */
  aesGcmEncrypt(key: Uint8Array, nonce: Uint8Array, data: Uint8Array, aad?: Uint8Array): Promise<Uint8Array>;
  /** бросает при неверном теге / AAD */
  aesGcmDecrypt(key: Uint8Array, nonce: Uint8Array, data: Uint8Array, aad?: Uint8Array): Promise<Uint8Array>;
  pbkdf2Sha256(passphrase: Uint8Array, salt: Uint8Array, iterations: number, length: number): Promise<Uint8Array>;
  hkdfSha256(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array>;
  randomBytes(n: number): Uint8Array;
}

/** Разрешены ли сейчас переносы вложений (не-текста): «только по Wi-Fi» на мобильных. */
export interface TransferPolicyPort {
  allowBinaryTransfer(): boolean;
}

export interface ClockPort {
  now(): number;
}

export interface LoggerPort {
  debug(msg: string, data?: object): void;
  info(msg: string, data?: object): void;
  warn(msg: string, data?: object): void;
  error(msg: string, data?: object): void;
}
