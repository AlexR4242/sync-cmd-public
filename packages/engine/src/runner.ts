/**
 * SyncRunner — цикл PULL → SCAN → DECIDE → APPLY → PUSH → ADVANCE (спека 6.2).
 * Один цикл в один момент времени; события во время цикла ставят флаг dirty.
 */
import {
  BATCH_MAX_ITEM_BYTES,
  BATCH_TARGET_BYTES,
  conflictName,
  isJsonPath,
  isTextPath,
  normalizePath,
  pathKey,
  splitExt,
  type ChangesRes,
  type CommitOp,
  type CommitRes,
  type CommitResultErr,
  type EntryState,
  type OplogEntry,
  type SnapshotRes,
} from '@sync-cmd/protocol';
import { VaultCipher } from './crypto/index.js';
import { NetworkError, TransferError } from './errors.js';
import { Journal } from './journal.js';
import { isAtomicObsidianFile, isObsidianConfigJson, mergeJsonConfig } from './jsonConfig.js';
import { decodeUtf8Strict, merge3 } from './merger.js';
import type { ClockPort, CryptoPort, FileSystemPort, FsEvent, LoggerPort, StatePort, TransferPolicyPort, TransportPort } from './ports.js';
import { ownEchoBases, reconcile } from './reconciler.js';
import type { StateExport } from './stateBackup.js';
import type { Rules } from './rules.js';
import { Backoff, Debouncer } from './scheduler.js';
import { SuppressRegistry } from './suppress.js';
import { downloadBlob, downloadSmallBlobsBatch, isSmallBatchSize, pool, uploadBytes, uploadSmallBlobsBatch, type TransferDeps } from './transfer.js';
import type { Action, LiveRole, EngineConfig, LocalStat, PathEntry, SyncActivityAction, SyncActivityEvent, SyncProgress, SyncStatus } from './types.js';

export interface RunnerPorts {
  fs: FileSystemPort;
  state: StatePort;
  transport: TransportPort;
  crypto: CryptoPort;
  clock: ClockPort;
  log: LoggerPort;
}

export interface RunnerHooks {
  onStatus(s: SyncStatus): void;
  onConflict(info: { path: string; copyPath: string }): void;
  onActivity?(ev: SyncActivityEvent): void;
  /**
   * Пути, которые цикл изменил на диске из-за других устройств (записал, удалил, переименовал).
   * Приложению это нужно, чтобы перечитать собственные настройки: Obsidian не замечает правки
   * своих файлов в .obsidian, а на телефоне не замечает никаких внешних правок вообще.
   */
  onRemoteApplied?(paths: string[]): void;
}

/** Что делать при первом подключении, когда данные есть и на сервере, и на устройстве, и они различаются. */
export type InitialLinkPolicy = 'both' | 'server' | 'local';

export interface RunnerOptions {
  /** true — trigger() только помечает работу, цикл запускается вручную через runOnce() (тесты) */
  manual?: boolean;
  /** шифрование кусков и путей (E2EE); по умолчанию — plain с нулевым HMAC-ключом */
  cipher?: VaultCipher;
  /** переносы вложений разрешены? (по умолчанию всегда) */
  policy?: TransferPolicyPort;
  /** политика расхождений при первом подключении (по умолчанию both — обе версии) */
  initialLink?: InitialLinkPolicy;
}

type TriggerReason = 'fs' | 'event' | 'timer' | 'resume' | 'manual' | 'backoff';

/** Разрешение mtime на некоторых ФС (FAT, часть Android) — 2 с. */
const RACY_WINDOW_MS = 3000;
const PUSH_CHECKPOINT_OPS = 250;
const DOWNLOAD_BATCH_MAX_ITEMS = 128;
const PROGRESS_THROTTLE_MS = 50;

/** Что уедет на сервер в этом цикле. */
interface PendingUpload {
  op: CommitOp;
  /** байты для заливки (файл или уже готовое содержимое: слияние, conflict-копия) */
  bytes?: Uint8Array;
  /** локальный stat для snapshot после коммита */
  stat?: { size: number; mtime: number };
}

export class SyncRunner {
  private snapshot = new Map<string, PathEntry>();
  private lastSeq = 0;
  private dirtyPaths = new Set<string>();
  /** пути, которые движок сам записал в этом цикле (копии, слитые файлы): уезжают в этом же коммите, иначе — в следующий скан */
  private selfDirty = new Set<string>();
  private needFullScan = true;
  private forceResync = false;
  /** отпечаток правил, при которых прошёл последний успешный цикл (Rules.key) */
  private rulesKey: string | undefined;
  private readonly unsyncable = new Set<string>();
  /** явные переименования только регистра от пользователя: key → новое написание */
  private readonly caseRenames = new Map<string, string>();
  private readonly suppress: SuppressRegistry;
  private readonly debouncer: Debouncer;
  private readonly backoff = new Backoff({ minMs: 2000, maxMs: 60000 });
  private readonly journal: Journal;
  private readonly transfer: TransferDeps;
  private readonly cipher: VaultCipher;
  private chain: Promise<void> = Promise.resolve();
  private dirty = false;
  private running = false;
  private stopped = true;
  private conflictRuns = 0;
  /** первый цикл на пустом состоянии: действует политика initialLink */
  private firstLink = false;
  /** отложенные переносы вложений (политика запретила) — не даём lastSeq уйти вперёд */
  private deferredPaths = new Set<string>();
  /** пути, где мы ведомый живого редактирования: не выгружаем, серверную версию откладываем */
  private readonly liveFollow = new Set<string>();
  /** серверные версии путей-ведомых, ещё не принятые (диск сойдётся через CRDT или сольётся после выхода) */
  private readonly pendingRemote = new Map<string, EntryState>();
  /** отложенные версии путей, только что вышедших из роли ведомого: подставить в remote один раз */
  private readonly leftover = new Map<string, EntryState>();
  /** пути, изменённые на диске чужими правками в текущем цикле — для onRemoteApplied */
  private readonly remoteApplied = new Set<string>();
  private unsubscribeWatch: (() => void) | null = null;
  private rescanTimer: ReturnType<typeof setInterval> | null = null;
  private backoffTimer: ReturnType<typeof setTimeout> | null = null;
  private lastProgressAt = 0;
  private dirChain: Promise<void> = Promise.resolve();
  private readonly st: SyncStatus = { state: 'idle', lastSyncAt: null, pending: 0, waitingWifi: 0, lastError: null, conflicts: 0, progress: null };

  constructor(
    private readonly ports: RunnerPorts,
    private readonly cfg: EngineConfig,
    private readonly rules: Rules,
    private readonly hooks: RunnerHooks,
    private readonly opts: RunnerOptions = {},
  ) {
    this.suppress = new SuppressRegistry(ports.clock);
    this.debouncer = new Debouncer(ports.clock, { debounceMs: cfg.debounceMs, maxBatchDelayMs: cfg.maxBatchDelayMs }, (paths) => {
      for (const p of paths) this.dirtyPaths.add(p);
      this.trigger('fs');
    });
    this.journal = new Journal(ports.state.journal);
    this.cipher = opts.cipher ?? VaultCipher.plain(ports.crypto);
    this.transfer = {
      fs: ports.fs, rest: ports.transport.rest, crypto: ports.crypto, key: this.cipher.hmacKey,
      vaultId: cfg.vaultId, chunkSize: cfg.chunkSize, parallelism: cfg.parallelism, log: ports.log, cipher: this.cipher,
    };
  }

  // --- жизненный цикл ---------------------------------------------------------------

  async start(): Promise<void> {
    this.stopped = false;
    for await (const [path, entry] of this.ports.state.snapshot.entries()) this.snapshot.set(path, entry);
    this.lastSeq = ((await this.ports.state.settings.get('lastSeq')) as number | undefined) ?? 0;
    this.rulesKey = (await this.ports.state.settings.get('rulesKey')) as string | undefined;
    // Нет отпечатка (обновились со старой версии, состояние восстановлено из копии) — правила считаем прежними:
    // полная сверка без своих недавних версий как базы (ownEchoBases) наплодила бы conflict-копий.
    if (this.lastSeq > 0 && this.rulesKey !== undefined && this.rulesKey !== this.rules.key) this.forceResync = true;
    if ((await this.journal.pending()).length > 0) this.needFullScan = true; // после сбоя — перепроверить всё
    this.unsubscribeWatch = this.ports.fs.watch((ev) => this.onFsEvent(ev));
    this.ports.transport.events.connect(
      (e) => { if (e.type === 'changed' && e.headSeq > this.lastSeq) this.trigger('event'); },
      (s) => { if (s === 'open') this.trigger('event'); },
    );
    if (this.cfg.rescanIntervalMs && !this.opts.manual) {
      this.rescanTimer = setInterval(() => { this.needFullScan = true; this.trigger('timer'); }, this.cfg.rescanIntervalMs);
    }
    this.needFullScan = true;
    if (!this.opts.manual) this.trigger('manual');
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.unsubscribeWatch?.();
    this.unsubscribeWatch = null;
    this.ports.transport.events.disconnect();
    this.debouncer.dispose();
    if (this.rescanTimer) clearInterval(this.rescanTimer);
    if (this.backoffTimer) clearTimeout(this.backoffTimer);
    await this.chain.catch(() => undefined);
  }

  /** Снимок и номер для резервной копии — согласованная пара, если вызывать между циклами (см. stateBackup.ts). */
  exportState(): StateExport {
    return { lastSeq: this.lastSeq, entries: [...this.snapshot].map(([path, e]) => [path, { ...e }]) };
  }

  status(): SyncStatus {
    const waiting = new Set([...this.dirtyPaths, ...this.selfDirty, ...this.deferredPaths]);
    return { ...this.st, pending: waiting.size + (this.dirty ? 1 : 0), waitingWifi: this.deferredPaths.size };
  }

  private binaryAllowed(path: string): boolean {
    return isTextPath(path) || (this.opts.policy?.allowBinaryTransfer() ?? true);
  }

  trigger(reason: TriggerReason): void {
    if (this.stopped) return;
    if (reason === 'resume') this.needFullScan = true;
    this.dirty = true;
    if (this.opts.manual) return;
    if (!this.running) void this.runOnce();
  }

  async fullRescan(): Promise<void> {
    this.needFullScan = true;
    await this.runOnce();
  }

  /** Явно пометить путь изменённым (минуя дебаунс) — «синхронизировать этот файл сейчас». */
  markDirty(path: string): void {
    this.dirtyPaths.add(normalizePath(path));
    this.dirty = true;
  }

  /** Один цикл; параллельные вызовы выстраиваются в очередь. */
  runOnce(): Promise<void> {
    const run = this.chain.then(() => this.cycle());
    this.chain = run.catch(() => undefined);
    return run;
  }

  // --- цикл -----------------------------------------------------------------------

  private async cycle(): Promise<void> {
    if (this.stopped && !this.opts.manual) return;
    this.running = true;
    this.dirty = false;
    const cycleStartedAt = this.ports.clock.now();
    this.setStatus({
      state: 'syncing',
      lastError: null,
      progress: { phase: 'pull', done: 0, total: 0, bytesDone: 0, bytesTotal: 0, startedAt: cycleStartedAt },
    });
    const consumedDirty = new Set(this.dirtyPaths);
    const consumedFull = this.needFullScan;
    const resync = this.forceResync;
    this.firstLink = this.snapshot.size === 0 && this.lastSeq === 0;
    this.deferredPaths.clear();
    this.remoteApplied.clear();
    try {
      const { remote, headSeq, ownEchoes } = await this.pull();
      // Исключение — в обе стороны: чужие правки исключённого пути не скачиваются и не удаляют его здесь.
      for (const [p, e] of [...remote.entries()]) if (this.rules.isExcluded(p, e.kind)) { remote.delete(p); ownEchoes.delete(p); }
      // Свои выгруженные версии — законная база (ownEchoBases): продвигаем снимок до сканирования, чтобы и
      // сравнение, и проверка «хеш перед перезаписью» при скачивании видели одну и ту же базу.
      for (const e of ownEchoBases(this.snapshot, remote, ownEchoes, this.cfg.deviceId)) {
        if (e.deleted) await this.forgetPath(e.path);
        else { await this.remember(e, null); await this.ports.state.baseCache.delete(e.path); }
      }
      this.setProgress({ phase: 'scan', done: 0, total: 0, bytesDone: 0, bytesTotal: 0, startedAt: cycleStartedAt });
      const local = await this.scan(remote, cycleStartedAt);
      for (const [p, e] of this.pendingRemote) if (!remote.has(p)) remote.set(p, e);
      for (const [p, e] of this.leftover) if (!remote.has(p)) remote.set(p, e);
      this.leftover.clear();
      const actions = reconcile({ base: this.snapshot, local, remote, deviceId: this.cfg.deviceId, liveFollow: this.liveFollow });
      this.trackPendingRemote(remote, actions);
      const uploads = await this.apply(actions, cycleStartedAt);
      const committedAll = await this.push(uploads, cycleStartedAt);
      // Отложенные вложения: не двигаем lastSeq, чтобы их операции пришли снова, когда политика разрешит.
      if (this.deferredPaths.size === 0) this.lastSeq = Math.max(this.lastSeq, headSeq);
      await this.ports.state.settings.set('lastSeq', this.lastSeq);
      if (this.rulesKey !== this.rules.key) {
        await this.ports.state.settings.set('rulesKey', this.rules.key);
        this.rulesKey = this.rules.key;
      }
      this.backoff.reset();
      this.setStatus({ state: 'idle', lastSyncAt: this.ports.clock.now(), progress: null });
      if (this.remoteApplied.size > 0) {
        const paths = [...this.remoteApplied];
        this.remoteApplied.clear();
        try { this.hooks.onRemoteApplied?.(paths); } catch (e) { this.ports.log.warn('onRemoteApplied failed', { error: String(e) }); }
      }
      if (!committedAll) {
        // Конфликт по prevSeq: сервер ушёл вперёд — сразу повторяем, но не бесконечно.
        if (++this.conflictRuns <= 5) this.dirty = true;
      } else {
        this.conflictRuns = 0;
      }
    } catch (e) {
      // Цикл не дошёл до конца: всё, что было взято в работу, должно быть взято снова.
      for (const p of consumedDirty) this.dirtyPaths.add(p);
      for (const p of this.selfDirty) this.dirtyPaths.add(p);
      this.selfDirty.clear();
      if (consumedFull) this.needFullScan = true;
      if (resync) this.forceResync = true;
      this.handleError(e);
    } finally {
      this.running = false;
    }
    if (this.dirty && !this.opts.manual && !this.stopped) void this.runOnce();
  }

  private handleError(e: unknown): void {
    const message = (e as Error).message;
    if (e instanceof NetworkError) {
      this.setStatus({ state: 'offline', lastError: message, progress: null });
      const delay = this.backoff.next();
      this.ports.log.info('offline, retry scheduled', { delay });
      if (!this.opts.manual) this.backoffTimer = setTimeout(() => this.trigger('backoff'), delay);
      this.dirty = true;
      return;
    }
    if (e instanceof TransferError && e.code === 'unauthorized') {
      this.setStatus({ state: 'unpaired', lastError: message, progress: null });
      this.emitActivity('error', '', { detail: message });
      return;
    }
    if (e instanceof TransferError && e.code === 'quota') {
      this.setStatus({ state: 'error', lastError: message, progress: null });
      this.emitActivity('error', '', { detail: message });
      this.dirty = true;
      if (!this.opts.manual) this.backoffTimer = setTimeout(() => this.trigger('backoff'), this.backoff.next());
      return;
    }
    this.ports.log.error('sync cycle failed', { error: message, stack: (e as Error).stack });
    this.setStatus({ state: 'error', lastError: message, progress: null });
    this.emitActivity('error', '', { detail: message });
    this.dirty = true;
  }

  private setStatus(patch: Partial<SyncStatus>): void {
    Object.assign(this.st, patch);
    this.hooks.onStatus(this.status());
  }

  private setProgress(progress: SyncProgress): void {
    this.emitProgress(progress, true);
  }

  private emitProgress(progress: SyncProgress, force = false): void {
    this.st.progress = progress;
    const now = this.ports.clock.now();
    if (force || progress.done === 0 || (progress.total > 0 && progress.done >= progress.total) || now - this.lastProgressAt >= PROGRESS_THROTTLE_MS) {
      this.lastProgressAt = now;
      this.hooks.onStatus(this.status());
    }
  }

  private emitActivity(action: SyncActivityAction, path: string, extra?: { size?: number; detail?: string }): void {
    try {
      this.hooks.onActivity?.({ ts: this.ports.clock.now(), action, path, ...extra });
    } catch (e) {
      this.ports.log.warn('onActivity failed', { error: String(e) });
    }
  }

  // --- PULL -------------------------------------------------------------------------

  /** ownEchoes — последние версии каждого пути, выгруженные этим устройством (см. ownEchoBases в reconciler.ts). */
  private async pull(): Promise<{ remote: Map<string, EntryState>; headSeq: number; ownEchoes: Map<string, EntryState> }> {
    const ownEchoes = new Map<string, EntryState>();
    if (this.forceResync) return { ...(await this.fullResync()), ownEchoes };
    const remote = new Map<string, EntryState>();
    let since = this.lastSeq;
    let headSeq = this.lastSeq;
    for (;;) {
      const res = await this.transfer.rest.request({ method: 'GET', path: `/vaults/${this.cfg.vaultId}/changes`, query: { since: String(since), limit: '1000' } });
      if (res.status === 410) return { ...(await this.fullResync()), ownEchoes: new Map() };
      this.expectOk(res.status, 'changes');
      const body = res.json() as ChangesRes;
      for (const raw of body.ops) {
        const op = await this.decodeOp(raw);
        applyOpToRemote(remote, op);
        if (op.deviceId === this.cfg.deviceId) applyOpToRemote(ownEchoes, op);
      }
      headSeq = body.headSeq;
      if (!body.more) break;
      since = body.ops[body.ops.length - 1]!.seq;
    }
    return { remote, headSeq, ownEchoes };
  }

  /** Полный ресинк: состояние сервера целиком + tombstone на всё, чего у него нет, но есть в снимке. */
  private async fullResync(): Promise<{ remote: Map<string, EntryState>; headSeq: number }> {
    this.ports.log.info('full resync');
    const remote = new Map<string, EntryState>();
    let cursor: string | undefined;
    let headSeq: number | undefined;
    for (;;) {
      const query: Record<string, string> = { limit: '1000' };
      if (headSeq !== undefined) query.headSeq = String(headSeq);
      if (cursor !== undefined) query.cursor = cursor;
      const res = await this.transfer.rest.request({ method: 'GET', path: `/vaults/${this.cfg.vaultId}/snapshot`, query });
      this.expectOk(res.status, 'snapshot');
      const body = res.json() as SnapshotRes;
      headSeq = body.headSeq;
      for (const e of body.entries) {
        const path = await this.cipher.fromWire(e.path);
        remote.set(path, { ...e, path });
      }
      if (!body.cursor) break;
      cursor = body.cursor;
    }
    for (const [path, base] of this.snapshot) {
      if (!remote.has(path)) remote.set(path, { path, kind: base.kind, hash: null, size: 0, mtime: 0, deleted: true, seq: headSeq!, deviceId: '', ts: 0 });
    }
    this.needFullScan = true;
    this.forceResync = false;
    return { remote, headSeq: headSeq! };
  }

  /** Пути в oplog приходят «с провода»: при E2EE их надо расшифровать. */
  private async decodeOp(op: OplogEntry): Promise<OplogEntry> {
    if (!this.cipher.e2ee) return op;
    try {
      return { ...op, path: await this.cipher.fromWire(op.path), fromPath: op.fromPath ? await this.cipher.fromWire(op.fromPath) : null };
    } catch {
      throw new TransferError('server', `cannot decrypt path at seq ${op.seq}: wrong passphrase?`);
    }
  }

  // --- SCAN -------------------------------------------------------------------------

  private async scan(remote: Map<string, EntryState>, cycleStartedAt: number): Promise<Map<string, LocalStat | undefined>> {
    if (!this.ports.fs.capabilities.caseSensitive) await this.foldRemoteCase(remote);
    const local = new Map<string, LocalStat | undefined>();
    const full = this.needFullScan;
    const dirty = new Set([...this.dirtyPaths, ...this.selfDirty]);
    this.dirtyPaths.clear();
    this.selfDirty.clear();
    this.needFullScan = false;
    const ioParallelism = Math.max(4, this.cfg.parallelism * 2);

    if (full) {
      const seen = new Set<string>();
      const toHash: string[] = [];
      for await (const e of this.ports.fs.list()) {
        const path = normalizePath(e.path);
        if (this.rules.isExcluded(path, e.kind)) continue;
        seen.add(path);
        const base = this.snapshot.get(path);
        if (e.kind === 'dir') {
          if (!base || base.kind !== 'dir') local.set(path, { path, kind: 'dir', size: 0, mtime: e.mtime });
          continue;
        }
        if (this.rules.exceedsSize(e.size)) { this.unsyncable.add(path); continue; }
        if (base && base.materialized && base.kind === 'file' && base.localMtime === e.mtime && base.localSize === e.size && !dirty.has(path) && !this.isRacy(base)) continue;
        toHash.push(path);
      }
      if (toHash.length > 0) {
        let scanDone = 0;
        const scanTotal = toHash.length;
        this.emitProgress({ phase: 'scan', done: 0, total: scanTotal, bytesDone: 0, bytesTotal: 0, startedAt: cycleStartedAt }, true);
        await pool(toHash, ioParallelism, async (path) => {
          local.set(path, await this.statAndHash(path));
          scanDone++;
          this.emitProgress({ phase: 'scan', done: scanDone, total: scanTotal, bytesDone: 0, bytesTotal: 0, startedAt: cycleStartedAt });
        });
      }
      // Исключённое после синхронизации лежит на месте, просто больше не видно движку: это не удаление.
      for (const [path, base] of this.snapshot) if (base.materialized && !seen.has(path) && !this.rules.isExcluded(path, base.kind)) local.set(path, undefined);
    } else {
      for (const path of dirty) {
        if (this.rules.isExcluded(path)) continue;
        const st = await this.statAndHash(path);
        local.set(path, st);
        // Папка появилась/переехала — её дети тоже новые; папка исчезла — дети из снимка пропали.
        if (st?.kind === 'dir') {
          const seen = new Set<string>();
          const childToHash: string[] = [];
          for await (const e of this.ports.fs.list()) {
            const child = normalizePath(e.path);
            if (!child.startsWith(`${path}/`) || this.rules.isExcluded(child, e.kind)) continue;
            seen.add(child);
            if (!local.has(child)) childToHash.push(child);
          }
          await pool(childToHash, ioParallelism, async (child) => {
            if (!local.has(child)) local.set(child, await this.statAndHash(child));
          });
          // Папка могла быть переименована и тут же создана заново (в неё приехал файл): дети из снимка, которых больше нет, — пропали.
          for (const [p, base] of this.snapshot) if (p.startsWith(`${path}/`) && base.materialized && !seen.has(p) && !local.has(p) && !this.rules.isExcluded(p, base.kind)) local.set(p, undefined);
        } else if (!st) {
          for (const [p, base] of this.snapshot) if (p.startsWith(`${path}/`) && base.materialized && !local.has(p) && !this.rules.isExcluded(p, base.kind)) local.set(p, undefined);
        }
      }
    }
    // Пути, изменённые на сервере, проверяем на диске всегда — «хеш перед перезаписью».
    const remoteToHash: string[] = [];
    for (const [path, e] of remote) {
      if (this.rules.isExcluded(path, e.kind)) continue;
      if (!local.has(path)) remoteToHash.push(path);
    }
    await pool(remoteToHash, ioParallelism, async (path) => {
      local.set(path, await this.statAndHash(path));
    });
    if (!this.ports.fs.capabilities.caseSensitive) await this.canonicalizeCase(local, remote);
    return local;
  }

  /**
   * Case-insensitive ФС: сервер (после Android) может прислать tombstone на «Заметка.md» и живую запись
   * на «заметка.md» — здесь это один файл. Оставляем на ключ одно написание с наибольшим seq и
   * переводим на него запись снимка, чтобы base и remote говорили об одном и том же файле.
   */
  private async foldRemoteCase(remote: Map<string, EntryState>): Promise<void> {
    const byKey = new Map<string, EntryState[]>();
    for (const e of remote.values()) {
      const list = byKey.get(pathKey(e.path)) ?? [];
      list.push(e);
      byKey.set(pathKey(e.path), list);
    }
    for (const [key, list] of byKey) {
      const kept = list.reduce((a, b) => (b.seq > a.seq ? b : a));
      for (const e of list) if (e !== kept) remote.delete(e.path);
      const other = [...this.snapshot.keys()].find((p) => p !== kept.path && pathKey(p) === key);
      if (other && !this.snapshot.has(kept.path)) {
        const entry = this.snapshot.get(other)!;
        await this.forgetPath(other);
        const moved: PathEntry = { ...entry, path: kept.path };
        this.snapshot.set(kept.path, moved);
        await this.ports.state.snapshot.set(kept.path, moved);
      }
    }
  }

  /**
   * Case-insensitive ФС: «Заметка.md» и «заметка.md» — один физический файл. Если сервер или снимок
   * знают путь в другом регистре, локальное написание приводится к нему (с физическим переименованием),
   * кроме случая, когда пользователь сам явно переименовал регистр — тогда это uploadRename.
   */
  private async canonicalizeCase(local: Map<string, LocalStat | undefined>, remote: Map<string, EntryState>): Promise<void> {
    const known = new Map<string, string>();
    for (const p of this.snapshot.keys()) known.set(pathKey(p), p);
    for (const p of remote.keys()) known.set(pathKey(p), p);
    // Один физический файл под двумя написаниями внутри самого скана (пользователь писал в «Заметка.md»
    // и «заметка.md»): оставляем одно написание — известное серверу, иначе первое по алфавиту.
    const seenKeys = new Map<string, string>();
    for (const path of [...local.keys()].sort()) {
      const key = pathKey(path);
      const first = seenKeys.get(key);
      if (first === undefined) { seenKeys.set(key, path); continue; }
      const keep = known.get(key) === path ? path : first;
      const drop = keep === path ? first : path;
      const dropStat = local.get(drop);
      if (dropStat && local.get(keep) === undefined) local.set(keep, { ...dropStat, path: keep });
      local.delete(drop);
      seenKeys.set(key, keep);
      // Физическое написание приводим к оставленному: на case-insensitive ФС это переименование того же файла.
      if (dropStat && !this.caseRenames.has(key)) {
        this.suppress.expect(keep, dropStat.hash ?? null);
        this.suppress.expect(drop, null);
        try { await this.ports.fs.rename(drop, keep); } catch { /* уже в нужном регистре */ }
      }
    }
    for (const [path, stat] of [...local]) {
      const key = pathKey(path);
      const canonical = known.get(key);
      if (!canonical || canonical === path) continue;
      const wanted = this.caseRenames.get(key);
      if (wanted === path && stat) {
        // Пользователь переименовал регистр: canonical считаем пропавшим, путь — новым с тем же хешем.
        if (!local.has(canonical)) local.set(canonical, undefined);
        continue;
      }
      local.delete(path);
      if (!stat) { if (!local.has(canonical)) local.set(canonical, undefined); continue; }
      const s = await this.ports.fs.stat(canonical);
      if (s) {
        this.suppress.expect(canonical, stat.hash ?? null);
        this.suppress.expect(path, null);
        await this.ports.fs.rename(path, canonical);
      }
      local.set(canonical, { ...stat, path: canonical });
    }
    this.caseRenames.clear();
  }

  /** Файл менялся в ту же секунду, что и запись в снимок: mtime/size могли не измениться при правке. */
  private isRacy(base: PathEntry): boolean {
    return base.checkedAt === undefined || base.localMtime >= base.checkedAt - RACY_WINDOW_MS;
  }

  private async statAndHash(path: string): Promise<LocalStat | undefined> {
    const s = await this.ports.fs.stat(path);
    if (!s) return undefined;
    if (s.kind === 'dir') return { path, kind: 'dir', size: 0, mtime: s.mtime };
    if (this.rules.exceedsSize(s.size)) { this.unsyncable.add(path); return undefined; }
    const data = await this.ports.fs.read(path);
    return { path, kind: 'file', size: data.length, mtime: s.mtime, hash: await this.cipher.hash(data) };
  }

  // --- APPLY ------------------------------------------------------------------------

  private async apply(actions: Action[], cycleStartedAt: number): Promise<PendingUpload[]> {
    const uploads: PendingUpload[] = [];
    const downloads: Extract<Action, { type: 'download' }>[] = [];
    const deletions: Extract<Action, { type: 'deleteLocal' }>[] = [];

    for (const a of actions) {
      switch (a.type) {
        case 'noop': break;
        case 'adopt': await this.adopt(a.path, a.entry); break;
        case 'renameLocal': await this.renameLocal(a.fromPath, a.path, a.entry); break;
        case 'download': downloads.push(a); break;
        case 'deleteLocal': deletions.push(a); break;
        case 'conflict': await this.resolveConflict(a, uploads); break;
        case 'upload':
        case 'resurrect':
          uploads.push({ op: { op: 'put', path: a.path, kind: a.kind, hash: a.hash, size: a.size, mtime: a.mtime, prevSeq: a.prevSeq }, stat: { size: a.size, mtime: a.mtime } });
          break;
        case 'uploadDelete': uploads.push({ op: { op: 'delete', path: a.path, prevSeq: a.prevSeq } }); break;
        case 'uploadRename':
          uploads.push({ op: { op: 'rename', fromPath: a.fromPath, path: a.path, kind: a.kind, hash: a.hash, size: a.size, mtime: a.mtime, prevSeq: a.prevSeq }, stat: { size: a.size, mtime: a.mtime } });
          break;
      }
    }

    // Удаления — после переездов и сначала вложенное: папка, обработанная раньше своих файлов, ещё не пуста
    // и осталась бы на диске — пустой и неизвестной движку, а следующий полный проход вернул бы её на сервер.
    deletions.sort((x, y) => y.path.split('/').length - x.path.split('/').length);
    for (const d of deletions) await this.deleteLocal(d.path, d.seq, uploads);

    // Сначала заметки, потом вложения по возрастанию размера (спека 7): vault читаем через секунды.
    downloads.sort((x, y) => Number(isTextPath(y.path)) - Number(isTextPath(x.path)) || x.entry.size - y.entry.size);
    if (downloads.length === 1) {
      const d = downloads[0]!;
      const bytesTotal = d.entry.kind === 'file' ? d.entry.size : 0;
      this.setProgress({ phase: 'download', done: 0, total: 1, bytesDone: 0, bytesTotal, startedAt: cycleStartedAt, currentPath: d.path });
      await this.download(d.entry, uploads);
      this.setProgress({ phase: 'download', done: 1, total: 1, bytesDone: bytesTotal, bytesTotal, startedAt: cycleStartedAt });
    } else if (downloads.length > 1) {
      await this.applyDownloadsBatch(downloads, uploads, cycleStartedAt);
    }
    return uploads;
  }

  private async applyDownloadsBatch(
    downloads: Extract<Action, { type: 'download' }>[],
    uploads: PendingUpload[],
    cycleStartedAt: number,
  ): Promise<void> {
    const bytesTotal = downloads.reduce((sum, d) => sum + (d.entry.kind === 'file' ? d.entry.size : 0), 0);
    let done = 0;
    let bytesDone = 0;
    this.setProgress({ phase: 'download', done: 0, total: downloads.length, bytesDone: 0, bytesTotal, startedAt: cycleStartedAt });

    const dirDownloads: EntryState[] = [];
    const fileDownloads: EntryState[] = [];
    for (const d of downloads) {
      if (d.entry.kind === 'dir') dirDownloads.push(d.entry);
      else fileDownloads.push(d.entry);
    }

    dirDownloads.sort((a, b) => a.path.split('/').length - b.path.split('/').length);
    for (const dir of dirDownloads) {
      await this.download(dir, uploads);
      done++;
      this.emitProgress({ phase: 'download', done, total: downloads.length, bytesDone, bytesTotal, startedAt: cycleStartedAt, currentPath: dir.path });
    }

    const unmaterialized: { entry: EntryState; stat: { size: number; mtime: number } | null; materialized: boolean }[] = [];
    const candidates: EntryState[] = [];
    for (const entry of fileDownloads) {
      if (!this.ports.fs.isValidPath(entry.path)) {
        this.unsyncable.add(entry.path);
        this.ports.log.warn('path not valid on this platform, skipped', { path: entry.path });
        done++;
        bytesDone += entry.size;
        continue;
      }
      if (!this.binaryAllowed(entry.path)) {
        this.deferredPaths.add(entry.path);
        done++;
        bytesDone += entry.size;
        continue;
      }
      if (this.rules.exceedsSize(entry.size)) {
        unmaterialized.push({ entry, stat: null, materialized: false });
        done++;
        bytesDone += entry.size;
        continue;
      }
      candidates.push(entry);
    }
    if (unmaterialized.length > 0) await this.rememberMany(unmaterialized);

    const currentStats = new Map<string, LocalStat | undefined>();
    await pool(candidates, Math.max(4, this.cfg.parallelism * 2), async (entry) => {
      currentStats.set(entry.path, await this.statAndHash(entry.path));
    });

    const adopts: EntryState[] = [];
    const conflicts: Extract<Action, { type: 'conflict' }>[] = [];
    const readyFiles: EntryState[] = [];
    for (const entry of candidates) {
      const current = currentStats.get(entry.path);
      const base = this.snapshot.get(entry.path);
      if (current && current.kind === 'file') {
        if (current.hash === entry.hash) {
          adopts.push(entry);
          continue;
        }
        if (current.hash !== base?.hash) {
          conflicts.push({ type: 'conflict', path: entry.path, local: current, remote: entry, base: base ?? null });
          continue;
        }
      }
      readyFiles.push(entry);
    }

    if (adopts.length > 0) {
      const adoptSnap: { entry: EntryState; stat: { size: number; mtime: number } | null }[] = [];
      const adoptCache: [string, Uint8Array][] = [];
      await pool(adopts, Math.max(4, this.cfg.parallelism * 2), async (entry) => {
        const s = await this.ports.fs.stat(entry.path);
        adoptSnap.push({ entry, stat: s ? { size: s.size, mtime: s.mtime } : null });
        if (s && isTextPath(entry.path) && s.size <= this.cfg.baseCacheMaxBytes) {
          adoptCache.push([entry.path, await this.ports.fs.read(entry.path)]);
        }
        done++;
        bytesDone += entry.size;
      });
      await this.rememberMany(adoptSnap);
      await this.setBaseCacheMany(adoptCache);
      this.emitProgress({ phase: 'download', done, total: downloads.length, bytesDone, bytesTotal, startedAt: cycleStartedAt });
    }

    for (const c of conflicts) {
      await this.resolveConflict(c, uploads);
      done++;
      bytesDone += c.remote.size;
      this.emitProgress({ phase: 'download', done, total: downloads.length, bytesDone, bytesTotal, startedAt: cycleStartedAt, currentPath: c.path });
    }

    const smallFiles: EntryState[] = [];
    const largeFiles: EntryState[] = [];
    for (const entry of readyFiles) {
      if (entry.hash && isSmallBatchSize(entry.size, this.cfg.chunkSize)) smallFiles.push(entry);
      else largeFiles.push(entry);
    }

    const targetBytes = this.cfg.parallelism <= 2 ? 2 * 1024 * 1024 : BATCH_TARGET_BYTES;
    const smallBundles: EntryState[][] = [];
    let curBundle: EntryState[] = [];
    let curBytes = 8;
    for (const entry of smallFiles) {
      const wireEst = 36 + entry.size + 28;
      if (curBundle.length > 0 && (curBundle.length >= DOWNLOAD_BATCH_MAX_ITEMS || curBytes + wireEst > targetBytes)) {
        smallBundles.push(curBundle);
        curBundle = [];
        curBytes = 8;
      }
      curBundle.push(entry);
      curBytes += wireEst;
    }
    if (curBundle.length > 0) smallBundles.push(curBundle);

    const lateChanged: EntryState[] = [];
    await pool(smallBundles, this.cfg.parallelism, async (bundle) => {
      const blobs = await downloadSmallBlobsBatch(this.transfer, bundle.map((e) => e.hash!));
      const jid = await this.journal.begin({ kind: 'batch-write', count: bundle.length });
      await this.ensureParentsBatch(bundle.map((e) => e.path));
      const snapBatch: { entry: EntryState; stat: { size: number; mtime: number } | null }[] = [];
      const cacheBatch: [string, Uint8Array][] = [];
      const bundleLate = new Set<string>();
      try {
        await pool(bundle, Math.max(2, this.cfg.parallelism), async (entry) => {
          // Файл мог измениться локально, пока шло скачивание батчей — не затираем молча.
          const prev = currentStats.get(entry.path);
          const live = await this.ports.fs.stat(entry.path);
          const modifiedDuringDownload = prev === undefined
            ? live !== null
            : live !== null && (live.kind !== prev.kind || live.size !== prev.size || live.mtime !== prev.mtime);
          if (modifiedDuringDownload) {
            bundleLate.add(entry.path);
            lateChanged.push(entry);
            return;
          }
          const data = blobs.get(entry.hash!)!;
          this.suppress.expect(entry.path, entry.hash);
          await this.ports.fs.writeAtomic(entry.path, data, this.writeOpts(entry.path, entry.mtime));
          const s = await this.ports.fs.stat(entry.path);
          snapBatch.push({ entry, stat: s ? { size: s.size, mtime: s.mtime } : null });
          if (isTextPath(entry.path) && data.length <= this.cfg.baseCacheMaxBytes) {
            cacheBatch.push([entry.path, data]);
          }
        });
      } finally {
        if (snapBatch.length > 0) await this.rememberMany(snapBatch);
        if (cacheBatch.length > 0) await this.setBaseCacheMany(cacheBatch);
      }
      await this.journal.complete(jid);
      for (const entry of bundle) {
        if (bundleLate.has(entry.path)) continue;
        this.remoteApplied.add(entry.path);
        this.emitActivity('download', entry.path, { size: entry.size });
        done++;
        bytesDone += entry.size;
      }
      this.emitProgress({
        phase: 'download', done, total: downloads.length, bytesDone, bytesTotal,
        startedAt: cycleStartedAt, currentPath: bundle[bundle.length - 1]!.path,
      });
    });

    for (const entry of lateChanged) {
      await this.download(entry, uploads);
      done++;
      bytesDone += entry.size;
      this.emitProgress({ phase: 'download', done, total: downloads.length, bytesDone, bytesTotal, startedAt: cycleStartedAt, currentPath: entry.path });
    }

    await pool(largeFiles, this.cfg.parallelism, async (entry) => {
      await this.download(entry, uploads);
      done++;
      bytesDone += entry.size;
      this.emitProgress({ phase: 'download', done, total: downloads.length, bytesDone, bytesTotal, startedAt: cycleStartedAt, currentPath: entry.path });
    });

    this.setProgress({ phase: 'download', done, total: downloads.length, bytesDone, bytesTotal, startedAt: cycleStartedAt });
  }

  /**
   * Ведомый живого редактирования: серверная версия, которую reconcile не принял (содержимое ещё
   * не сошлось), остаётся отложенной и подставляется в remote в следующих циклах; принятая — забывается.
   */
  private trackPendingRemote(remote: Map<string, EntryState>, actions: Action[]): void {
    const acted = new Set(actions.map((a) => a.path));
    for (const path of this.liveFollow) {
      const r = remote.get(path);
      if (r && !r.deleted && r.kind === 'file' && !acted.has(path)) this.pendingRemote.set(path, r);
      else this.pendingRemote.delete(path);
    }
    for (const path of [...this.pendingRemote.keys()]) if (!this.liveFollow.has(path)) this.pendingRemote.delete(path);
  }

  /** Роль пути в комнате живого редактирования. Снятие роли — путь перепроверить и синхронизировать. */
  setLiveRole(path: string, role: LiveRole): void {
    const p = normalizePath(path);
    const was = this.liveFollow.has(p);
    if (role === 'follower') this.liveFollow.add(p);
    else this.liveFollow.delete(p);
    if (was && role !== 'follower') {
      const pending = this.pendingRemote.get(p);
      if (pending) { this.pendingRemote.delete(p); this.leftover.set(p, pending); }
      this.markDirty(p);
      if (!this.opts.manual && !this.running) void this.runOnce();
    }
  }

  private async adopt(path: string, entry: EntryState): Promise<void> {
    if (entry.deleted) { await this.forgetPath(path); return; }
    const s = await this.ports.fs.stat(path);
    await this.remember(entry, s ? { size: s.size, mtime: s.mtime } : null);
    if (s && entry.kind === 'file' && isTextPath(path) && s.size <= this.cfg.baseCacheMaxBytes) {
      await this.ports.state.baseCache.set(path, await this.ports.fs.read(path));
    }
  }

  private async renameLocal(fromPath: string, path: string, entry: EntryState): Promise<void> {
    if (!this.ports.fs.isValidPath(path)) { this.unsyncable.add(path); return; }
    const id = await this.journal.begin({ kind: 'rename', fromPath, path, seq: entry.seq });
    this.suppress.expect(fromPath, null);
    this.suppress.expect(path, entry.hash);
    await this.ensureParent(path);
    await this.ports.fs.rename(fromPath, path);
    const cached = await this.ports.state.baseCache.get(fromPath);
    await this.forgetPath(fromPath);
    const s = await this.ports.fs.stat(path);
    await this.remember(entry, s ? { size: s.size, mtime: s.mtime } : null);
    if (cached) await this.ports.state.baseCache.set(path, cached);
    await this.journal.complete(id);
    this.remoteApplied.add(fromPath);
    this.remoteApplied.add(path);
    this.emitActivity('rename-local', path, { detail: fromPath });
  }

  /** @param overwrite — писать поверх локальной версии, не считая её правкой (настройки при первом подключении) */
  private async download(entry: EntryState, uploads: PendingUpload[], overwrite = false): Promise<void> {
    const path = entry.path;
    if (!this.ports.fs.isValidPath(path)) { this.unsyncable.add(path); this.ports.log.warn('path not valid on this platform, skipped', { path }); return; }
    if (entry.kind === 'file' && !this.binaryAllowed(path)) { this.deferredPaths.add(path); return; }
    if (entry.kind === 'file' && this.rules.exceedsSize(entry.size)) {
      await this.remember(entry, null, false);
      return;
    }
    // Хеш перед перезаписью: файл мог измениться после сканирования.
    const current = await this.statAndHash(path);
    const base = this.snapshot.get(path);
    if (current && current.kind === 'file' && entry.kind === 'file') {
      if (current.hash === entry.hash) { await this.adopt(path, entry); return; }
      if (current.hash !== base?.hash && !overwrite) {
        await this.resolveConflict({ type: 'conflict', path, local: current, remote: entry, base: base ?? null }, uploads);
        return;
      }
    }
    const id = await this.journal.begin({ kind: 'write', path, hash: entry.hash, seq: entry.seq });
    if (entry.kind === 'dir') {
      this.suppress.expect(path, null);
      await this.ports.fs.mkdir(path);
    } else {
      const data = await downloadBlob(this.transfer, entry.hash!);
      await this.ensureParent(path);
      this.suppress.expect(path, entry.hash);
      await this.ports.fs.writeAtomic(path, data, this.writeOpts(path, entry.mtime));
      if (isTextPath(path) && data.length <= this.cfg.baseCacheMaxBytes) await this.ports.state.baseCache.set(path, data);
    }
    const s = await this.ports.fs.stat(path);
    await this.remember(entry, s ? { size: s.size, mtime: s.mtime } : null);
    await this.journal.complete(id);
    this.remoteApplied.add(path);
    if (entry.kind === 'file') this.emitActivity('download', path, { size: entry.size });
  }

  /** Время изменения для записи чужой версии: исходного устройства или текущее (см. keepSourceMtime). */
  private writeOpts(path: string, sourceMtime: number): { mtime?: number } | undefined {
    const keep = this.cfg.keepSourceMtime?.(path) ?? true;
    return keep ? { mtime: sourceMtime } : undefined;
  }

  private async deleteLocal(path: string, seq: number, uploads: PendingUpload[]): Promise<void> {
    const base = this.snapshot.get(path);
    const current = await this.statAndHash(path);
    if (current && current.kind === 'file' && current.hash !== base?.hash) {
      // Правка сильнее удаления: локальная версия воскрешается поверх tombstone.
      uploads.push({ op: { op: 'put', path, kind: 'file', hash: current.hash!, size: current.size, mtime: current.mtime, prevSeq: seq }, stat: { size: current.size, mtime: current.mtime } });
      return;
    }
    const id = await this.journal.begin({ kind: 'delete', path, seq });
    if (current) {
      if (current.kind === 'dir' && (await this.hasChildren(path))) { await this.forgetPath(path); await this.journal.complete(id); return; }
      this.suppress.expect(path, null);
      await this.ports.fs.remove(path);
      this.remoteApplied.add(path);
      this.emitActivity('delete-local', path);
    }
    await this.forgetPath(path);
    await this.journal.complete(id);
  }

  private async hasChildren(dir: string): Promise<boolean> {
    for await (const e of this.ports.fs.list()) if (normalizePath(e.path).startsWith(`${dir}/`)) return true;
    return false;
  }

  // --- конфликты (спека 6.4) ---------------------------------------------------------

  private async resolveConflict(a: Extract<Action, { type: 'conflict' }>, uploads: PendingUpload[]): Promise<void> {
    const { path, local, remote, base } = a;
    const policy = this.opts.initialLink ?? 'both';
    // Настройки Obsidian на новом устройстве — свежие умолчания, а не работа пользователя:
    // при «обе версии» серверные перезаписывают локальные без conflict-копий и без корзины
    // (явный выбор «устройство» уважаем). JSON-настройки сначала сливаются по ключам — так не теряются
    // ключи, которых на сервере нет (например, чисто мобильные), а при споре всё равно побеждает сервер.
    const firstLinkSettings = this.firstLink && base === null && policy === 'both' && path.startsWith('.obsidian/') && local.kind === 'file' && remote.kind === 'file' && !!remote.hash;
    if (firstLinkSettings && !isObsidianConfigJson(path)) {
      await this.download(remote, uploads, true);
      return;
    }
    if (this.firstLink && base === null && policy !== 'both' && local.kind === 'file' && remote.kind === 'file' && remote.hash) {
      if (policy === 'local') {
        // Устройство побеждает: своя версия поверх серверной; серверная остаётся в истории.
        uploads.push({ op: { op: 'put', path, kind: 'file', hash: local.hash!, size: local.size, mtime: local.mtime, prevSeq: remote.seq }, stat: { size: local.size, mtime: local.mtime } });
        return;
      }
      // Сервер побеждает: локальная версия — в корзину (fs.remove не удаляет безвозвратно), затем скачиваем.
      this.suppress.expect(path, null);
      await this.ports.fs.remove(path);
      await this.download(remote, uploads);
      return;
    }
    if (local.kind === 'file' && remote.kind === 'file' && remote.hash) {
      const merged = await this.tryMerge(path, local, remote, base);
      // Итог совпал с серверной версией — это просто её принятие, новая версия на сервере не нужна.
      if (merged && (await this.cipher.hash(merged)) === remote.hash) { await this.download(remote, uploads, true); return; }
      if (merged) {
        const id = await this.journal.begin({ kind: 'write', path, hash: null, seq: remote.seq });
        this.suppress.expect(path, await this.cipher.hash(merged));
        await this.ports.fs.writeAtomic(path, merged, { mtime: this.ports.clock.now() });
        const s = await this.ports.fs.stat(path);
        uploads.push({ op: { op: 'put', path, kind: 'file', hash: '', size: merged.length, mtime: s?.mtime ?? this.ports.clock.now(), prevSeq: remote.seq }, bytes: merged, stat: { size: merged.length, mtime: s?.mtime ?? 0 } });
        this.selfDirty.add(path); // пока коммит не прошёл, слитый файл — незалитая правка
        await this.journal.complete(id);
        this.remoteApplied.add(path);
        this.ports.log.info('auto-merged', { path });
        this.emitActivity('merge', path, { size: merged.length });
        return;
      }
    }
    if (firstLinkSettings) {
      await this.download(remote, uploads, true);
      return;
    }
    // Conflict-копия: remote занимает путь, локальная версия — рядом и на сервер.
    const localBytes = local.kind === 'file' ? await this.ports.fs.read(path) : null;
    const copyPath = await this.uniqueConflictPath(path);
    const id = await this.journal.begin({ kind: 'write', path, hash: remote.hash, seq: remote.seq });
    if (localBytes) {
      this.suppress.expect(copyPath, local.hash ?? null);
      await this.ports.fs.writeAtomic(copyPath, localBytes, { mtime: local.mtime });
      uploads.push({ op: { op: 'put', path: copyPath, kind: 'file', hash: local.hash!, size: localBytes.length, mtime: local.mtime, prevSeq: null }, bytes: localBytes, stat: { size: localBytes.length, mtime: local.mtime } });
      this.selfDirty.add(copyPath); // если коммит сорвётся, копия должна уехать в следующем цикле
    }
    if (remote.deleted) {
      await this.forgetPath(path);
    } else if (remote.kind === 'dir') {
      if (local.kind === 'file') { this.suppress.expect(path, null); await this.ports.fs.remove(path); }
      this.suppress.expect(path, null);
      await this.ports.fs.mkdir(path);
      await this.remember(remote, null);
    } else {
      const data = await downloadBlob(this.transfer, remote.hash!);
      if (local.kind === 'dir') { this.suppress.expect(path, null); await this.ports.fs.remove(path); }
      this.suppress.expect(path, remote.hash);
      await this.ports.fs.writeAtomic(path, data, this.writeOpts(path, remote.mtime));
      if (isTextPath(path) && data.length <= this.cfg.baseCacheMaxBytes) await this.ports.state.baseCache.set(path, data);
      const s = await this.ports.fs.stat(path);
      await this.remember(remote, s ? { size: s.size, mtime: s.mtime } : null);
    }
    await this.journal.complete(id);
    this.remoteApplied.add(path);
    this.st.conflicts++;
    this.hooks.onConflict({ path, copyPath });
    this.emitActivity('conflict', path, { detail: copyPath });
    this.ports.log.warn('conflict: both versions kept', { path, copyPath });
  }

  private async tryMerge(path: string, local: LocalStat, remote: EntryState, base: PathEntry | null): Promise<Uint8Array | null> {
    if (!isTextPath(path) || isAtomicObsidianFile(path)) return null;
    if (local.size > this.cfg.textMergeMaxBytes || remote.size > this.cfg.textMergeMaxBytes) return null;
    // Настройки Obsidian сливаются по ключам и без общей базы (оба устройства создали файл) — см. jsonConfig.ts.
    const configJson = isObsidianConfigJson(path);
    let baseBytes: Uint8Array | null = null;
    if (base?.hash && base.kind === 'file') {
      baseBytes = (await this.ports.state.baseCache.get(path)) ?? null;
      if (!baseBytes) {
        try { baseBytes = await downloadBlob(this.transfer, base.hash); } catch (e) {
          if (!(e instanceof TransferError && e.code === 'missing')) throw e;
        }
      }
      if (baseBytes && (await this.cipher.hash(baseBytes)) !== base.hash) baseBytes = null;
    }
    if (!baseBytes && !configJson) return null;
    const localBytes = await this.ports.fs.read(path);
    const remoteBytes = await downloadBlob(this.transfer, remote.hash!);
    const [l, r] = [decodeUtf8Strict(localBytes), decodeUtf8Strict(remoteBytes)];
    const b = baseBytes ? decodeUtf8Strict(baseBytes) : null;
    if (l === null || r === null) return null;
    // Настройки — сначала по ключам: посимвольное слияние соседних правок «удаётся» и склеивает значение
    // одного ключа с другим. Текстом — только если это не объекты или JSON битый.
    if (configJson) {
      const text = mergeJsonConfig(b, l, r);
      if (text !== null) return new TextEncoder().encode(text);
    }
    if (b !== null) {
      const m = merge3(b, l, r, { json: isJsonPath(path) });
      if (m.ok) return new TextEncoder().encode(m.text);
    }
    return null;
  }

  private async uniqueConflictPath(path: string): Promise<string> {
    return this.uniquePath(conflictName(path, this.cfg.deviceName, new Date(this.ports.clock.now())));
  }

  /** Свободный путь: сам кандидат либо «имя 2», «имя 3»… */
  private async uniquePath(candidate: string): Promise<string> {
    if (!(await this.ports.fs.stat(candidate))) return candidate;
    const { stem, ext } = splitExt(candidate);
    for (let i = 2; ; i++) {
      const next = `${stem} ${i}${ext}`;
      if (!(await this.ports.fs.stat(next))) return next;
    }
  }

  // --- PUSH -------------------------------------------------------------------------

  /** @returns false, если хотя бы одна операция отвергнута по prevSeq (нужен повторный цикл) */
  private async push(uploads: PendingUpload[], cycleStartedAt: number): Promise<boolean> {
    if (uploads.length === 0) return true;
    const total = uploads.length;
    const bytesTotal = uploads.reduce((sum, u) => sum + (u.op.op !== 'delete' && u.op.kind === 'file' ? (u.stat?.size ?? 0) : 0), 0);
    let done = 0;
    let bytesDone = 0;

    const allowed: PendingUpload[] = [];
    for (const u of uploads) {
      if (u.op.op !== 'delete' && u.op.kind === 'file' && !this.binaryAllowed(u.op.path)) {
        this.dirtyPaths.add(u.op.path);
        this.deferredPaths.add(u.op.path);
        done++;
        continue;
      }
      allowed.push(u);
    }
    if (allowed.length === 0) {
      this.setProgress({ phase: 'upload', done, total, bytesDone, bytesTotal, startedAt: cycleStartedAt });
      return true;
    }

    let allOk = true;
    const smallLimit = Math.min(this.cfg.chunkSize, BATCH_MAX_ITEM_BYTES);
    const pushMaxBytes = this.cfg.parallelism <= 2 ? 8 * 1024 * 1024 : 24 * 1024 * 1024;
    const ioParallelism = Math.max(4, this.cfg.parallelism * 2);

    for (let start = 0; start < allowed.length; ) {
      let end = start;
      let estBytes = 0;
      while (end < allowed.length && end - start < PUSH_CHECKPOINT_OPS) {
        const u = allowed[end]!;
        const sz = u.op.op !== 'delete' && u.op.kind === 'file' ? (u.bytes?.length ?? u.stat?.size ?? 0) : 0;
        const smallEst = sz <= smallLimit ? sz : 0;
        if (end > start && estBytes + smallEst > pushMaxBytes) break;
        estBytes += smallEst;
        end++;
      }
      const chunk = allowed.slice(start, end);
      start = end;
      const ready = new Array<PendingUpload | null>(chunk.length).fill(null);
      const smallCandidates: { idx: number; u: PendingUpload }[] = [];
      const largeCandidates: { idx: number; u: PendingUpload; bytes?: Uint8Array }[] = [];

      for (let idx = 0; idx < chunk.length; idx++) {
        const u = chunk[idx]!;
        if (u.op.op === 'delete' || u.op.kind !== 'file') {
          ready[idx] = u;
          done++;
          continue;
        }
        const estSize = u.bytes?.length ?? u.stat?.size ?? 0;
        if (estSize <= smallLimit) smallCandidates.push({ idx, u });
        else largeCandidates.push({ idx, u });
      }

      const smallItems: { id: string; idx: number; u: PendingUpload; data: Uint8Array | null }[] = [];
      await pool(smallCandidates, ioParallelism, async ({ idx, u }) => {
        const bytes = u.bytes ?? (await this.readOrNull(u.op.path));
        if (!bytes) {
          done++;
          return;
        }
        if (!isSmallBatchSize(bytes.length, this.cfg.chunkSize)) {
          largeCandidates.push({ idx, u, bytes });
        } else {
          smallItems.push({ id: String(idx), idx, u, data: bytes });
        }
      });

      if (smallItems.length > 0) {
        this.emitProgress({ phase: 'upload', done, total, bytesDone, bytesTotal, startedAt: cycleStartedAt, currentPath: smallItems[0]!.u.op.path }, done === 0);
        const byIdx = new Map(smallItems.map((x) => [x.idx, x]));
        await uploadSmallBlobsBatch(
          this.transfer,
          smallItems.map((x) => ({ id: x.id, data: x.data! })),
          (id, ref) => {
            const idx = Number(id);
            const item = byIdx.get(idx)!;
            const u = item.u;
            if (u.op.op !== 'delete') {
              u.op = { ...u.op, hash: ref.hash, size: ref.size };
              u.stat = { size: ref.size, mtime: u.op.mtime };
              if (item.data && isTextPath(u.op.path) && item.data.length <= this.cfg.baseCacheMaxBytes) {
                u.bytes = item.data;
              }
            }
            item.data = null;
            ready[idx] = u;
            done++;
            bytesDone += ref.size;
            this.emitProgress({ phase: 'upload', done, total, bytesDone, bytesTotal, startedAt: cycleStartedAt, currentPath: u.op.path });
          },
        );
      }

      await pool(largeCandidates, this.cfg.parallelism, async (entry) => {
        const bytes = entry.bytes ?? entry.u.bytes ?? (await this.readOrNull(entry.u.op.path));
        if (!bytes) {
          done++;
          return;
        }
        this.emitProgress({ phase: 'upload', done, total, bytesDone, bytesTotal, startedAt: cycleStartedAt, currentPath: entry.u.op.path });
        const ref = await uploadBytes(this.transfer, bytes);
        if (entry.u.op.op !== 'delete') {
          entry.u.op = { ...entry.u.op, hash: ref.hash, size: ref.size };
          entry.u.stat = { size: ref.size, mtime: entry.u.op.mtime };
          if (isTextPath(entry.u.op.path) && bytes.length <= this.cfg.baseCacheMaxBytes) entry.u.bytes = bytes;
        }
        ready[entry.idx] = entry.u;
        done++;
        bytesDone += ref.size;
        this.emitProgress({ phase: 'upload', done, total, bytesDone, bytesTotal, startedAt: cycleStartedAt, currentPath: entry.u.op.path });
      });

      const ops: CommitOp[] = [];
      const byPath = new Map<string, PendingUpload>();
      for (const u of ready) {
        if (!u) continue;
        const encoded = await this.encodeOp(u.op);
        ops.push(encoded);
        byPath.set(encoded.path, u);
      }
      if (ops.length === 0) continue;

      const jid = await this.journal.begin({ kind: 'commit', ops });
      const res = await this.transfer.rest.request({ method: 'POST', path: `/vaults/${this.cfg.vaultId}/commit`, json: { baseSeq: this.lastSeq, ops } });
      if (res.status !== 200 && res.status !== 409) this.expectOk(res.status, 'commit');
      const body = res.json() as CommitRes;
      for (const r of body.results) if ('server' in r && r.server) r.server = { ...r.server, path: await this.cipher.fromWire(r.server.path) };

      let batchOk = true;
      const seqs: number[] = [];
      // Коллизии — родители раньше детей: переименование папки уносит с собой файлы, и их
      // собственные коллизии становятся неактуальными (afterRejected это проверяет по stat).
      const plainPath = (r: { path: string }): string => byPath.get(r.path)?.op.path ?? r.path; // при E2EE r.path — шифротекст
      const ordered = [...body.results].sort((a, b) => {
        const ca = 'status' in a && a.status === 'collision' ? 0 : 1;
        const cb = 'status' in b && b.status === 'collision' ? 0 : 1;
        return ca - cb || plainPath(a).localeCompare(plainPath(b));
      });
      const committedNonDelete: { u: PendingUpload; seq: number }[] = [];
      for (const r of ordered) {
        const u = byPath.get(r.path)!;
        if ('seq' in r) {
          seqs.push(r.seq);
          if (u.op.op === 'delete') await this.afterCommitted(u, r.seq);
          else committedNonDelete.push({ u, seq: r.seq });
        } else {
          batchOk = (await this.afterRejected(u, r)) && batchOk;
        }
      }

      if (committedNonDelete.length > 0) {
        const stats = new Map<PendingUpload, { size: number; mtime: number } | null>();
        await pool(committedNonDelete, ioParallelism, async ({ u }) => {
          const s = await this.ports.fs.stat(u.op.path);
          stats.set(u, s ? { size: s.size, mtime: s.mtime } : (u.stat ?? null));
        });
        const snapBatch: { entry: EntryState; stat: { size: number; mtime: number } | null }[] = [];
        const cacheBatch: [string, Uint8Array][] = [];
        for (const { u, seq } of committedNonDelete) {
          const op = u.op;
          if (op.op === 'delete') continue;
          this.selfDirty.delete(op.path);
          if (op.op === 'rename') {
            const cached = !u.bytes && op.kind === 'file' ? await this.ports.state.baseCache.get(op.fromPath) : undefined;
            await this.forgetPath(op.fromPath);
            if (cached) cacheBatch.push([op.path, cached]);
          }
          const entry: EntryState = {
            path: op.path, kind: op.kind, hash: op.hash, size: op.size, mtime: op.mtime,
            deleted: false, seq, deviceId: this.cfg.deviceId, ts: this.ports.clock.now(),
          };
          snapBatch.push({ entry, stat: stats.get(u) ?? null });
          if (u.bytes && op.kind === 'file') cacheBatch.push([op.path, u.bytes]);
        }
        await this.rememberMany(snapBatch);
        await this.setBaseCacheMany(cacheBatch);
        for (const { u } of committedNonDelete) {
          const op = u.op;
          if (op.op === 'rename') this.emitActivity('rename-remote', op.path, { detail: op.fromPath });
          else if (op.op === 'put' && op.kind === 'file') this.emitActivity('upload', op.path, { size: op.size });
        }
      }

      await this.journal.complete(jid);
      // Чекпоинт прогресса: ordered отсортирован по имени пути, поэтому сравниваем min..max seq (не первый/последний элемент).
      let minSeq = Infinity;
      let maxSeq = -1;
      for (const s of seqs) {
        if (s < minSeq) minSeq = s;
        if (s > maxSeq) maxSeq = s;
      }
      const contiguous = seqs.length > 0 && minSeq === this.lastSeq + 1 && maxSeq === body.headSeq && seqs.length === body.headSeq - this.lastSeq;
      if (contiguous && batchOk && this.deferredPaths.size === 0) {
        this.lastSeq = body.headSeq;
        await this.ports.state.settings.set('lastSeq', this.lastSeq);
      }
      allOk = allOk && batchOk;
    }

    this.setProgress({ phase: 'upload', done, total, bytesDone, bytesTotal, startedAt: cycleStartedAt });
    return allOk;
  }

  /** Путь на провод + pathKey и подсказка «текст» для E2EE-vault (сервер не видит имён). */
  private async encodeOp(op: CommitOp): Promise<CommitOp> {
    if (!this.cipher.e2ee) return op;
    if (op.op === 'delete') return { ...op, path: await this.cipher.toWire(op.path) };
    const wire = { ...op, path: await this.cipher.toWire(op.path), pathKey: (await this.cipher.serverPathKey(op.path))!, text: op.kind === 'file' && isTextPath(op.path) };
    if (wire.op === 'rename') wire.fromPath = await this.cipher.toWire(wire.fromPath);
    return wire;
  }

  private async afterCommitted(u: PendingUpload, seq: number): Promise<void> {
    const op = u.op;
    this.selfDirty.delete(op.path);
    if (op.op === 'delete') {
      await this.forgetPath(op.path);
      this.emitActivity('delete-remote', op.path);
      return;
    }
    if (op.op === 'rename') {
      const cached = !u.bytes ? await this.ports.state.baseCache.get(op.fromPath) : undefined;
      await this.forgetPath(op.fromPath);
      if (cached) await this.ports.state.baseCache.set(op.path, cached);
    }
    const entry: EntryState = { path: op.path, kind: op.kind, hash: op.hash, size: op.size, mtime: op.mtime, deleted: false, seq, deviceId: this.cfg.deviceId, ts: this.ports.clock.now() };
    const s = await this.ports.fs.stat(op.path);
    await this.remember(entry, s ? { size: s.size, mtime: s.mtime } : (u.stat ?? null));
    if (u.bytes && op.kind === 'file') await this.ports.state.baseCache.set(op.path, u.bytes);
    if (op.op === 'rename') this.emitActivity('rename-remote', op.path, { detail: op.fromPath });
    else if (op.kind === 'file') this.emitActivity('upload', op.path, { size: op.size });
  }

  /** @returns true, если ошибка не требует повторного цикла */
  private async afterRejected(u: PendingUpload, r: CommitResultErr): Promise<boolean> {
    const path = u.op.path;
    // Отвергнутое переименование: исходный путь тоже пересканировать, иначе его tombstone никогда не уедет.
    if (u.op.op === 'rename') this.dirtyPaths.add(u.op.fromPath);
    switch (r.status) {
      case 'conflict':
        this.dirtyPaths.add(path);
        return false;
      case 'collision': {
        // Другой регистр уже занят на сервере: переименовываем локально, чтобы vault остался представим на Windows/macOS.
        if (!(await this.ports.fs.stat(path))) { this.dirtyPaths.add(path); return false; } // уже уехал вместе с папкой
        const { stem, ext } = splitExt(path);
        const fixed = await this.uniquePath(`${stem} (коллизия регистра)${ext}`);
        this.ports.log.warn('case collision, renamed locally', { path, fixed });
        this.suppress.expect(fixed, u.op.op === 'delete' ? null : u.op.hash);
        this.suppress.expect(path, null);
        await this.ports.fs.rename(path, fixed);
        this.dirtyPaths.add(fixed);
        this.dirtyPaths.add(path);
        this.hooks.onConflict({ path, copyPath: fixed });
        return false;
      }
      case 'missing-blob':
        this.dirtyPaths.add(path);
        return false;
      case 'bad-path':
        this.unsyncable.add(path);
        this.ports.log.error('server rejected path', { path });
        return true;
      case 'quota':
        this.setStatus({ lastError: 'сервер почти полон: вложения не загружаются' });
        this.dirtyPaths.add(path);
        return true;
    }
  }

  // --- snapshot ---------------------------------------------------------------------

  private async remember(entry: EntryState, stat: { size: number; mtime: number } | null, materialized = true): Promise<void> {
    const pe: PathEntry = {
      path: entry.path, kind: entry.kind, hash: entry.hash, size: entry.size, seq: entry.seq,
      localMtime: stat?.mtime ?? 0, localSize: stat?.size ?? 0, checkedAt: this.ports.clock.now(), materialized,
    };
    this.snapshot.set(entry.path, pe);
    await this.ports.state.snapshot.set(entry.path, pe);
  }

  private async rememberMany(items: { entry: EntryState; stat: { size: number; mtime: number } | null; materialized?: boolean }[]): Promise<void> {
    if (items.length === 0) return;
    const now = this.ports.clock.now();
    const pairs: [string, PathEntry][] = items.map(({ entry, stat, materialized }) => {
      const pe: PathEntry = {
        path: entry.path, kind: entry.kind, hash: entry.hash, size: entry.size, seq: entry.seq,
        localMtime: stat?.mtime ?? 0, localSize: stat?.size ?? 0, checkedAt: now, materialized: materialized ?? true,
      };
      this.snapshot.set(entry.path, pe);
      return [entry.path, pe];
    });
    if (this.ports.state.snapshot.setMany) {
      await this.ports.state.snapshot.setMany(pairs);
    } else {
      for (const [k, v] of pairs) await this.ports.state.snapshot.set(k, v);
    }
  }

  private async setBaseCacheMany(items: [string, Uint8Array][]): Promise<void> {
    if (items.length === 0) return;
    if (this.ports.state.baseCache.setMany) {
      await this.ports.state.baseCache.setMany(items);
    } else {
      for (const [k, v] of items) await this.ports.state.baseCache.set(k, v);
    }
  }

  private async forgetPath(path: string): Promise<void> {
    this.snapshot.delete(path);
    await this.ports.state.snapshot.delete(path);
    await this.ports.state.baseCache.delete(path);
  }

  // --- вспомогательное --------------------------------------------------------------

  private onFsEvent(ev: FsEvent): void {
    if (ev.type === 'rename' && !this.ports.fs.capabilities.caseSensitive) {
      const [from, to] = [normalizePath(ev.oldPath), normalizePath(ev.path)];
      if (from !== to && pathKey(from) === pathKey(to)) this.caseRenames.set(pathKey(to), to);
    }
    const paths = ev.type === 'rename' ? [ev.oldPath, ev.path] : [ev.path];
    for (const raw of paths) {
      const path = normalizePath(raw);
      if (this.rules.isExcluded(path)) continue;
      void this.considerEvent(path);
    }
  }

  private async considerEvent(path: string): Promise<void> {
    // Наша же запись: сверяем хеш только если путь ждёт события (иначе — обычная правка пользователя).
    const s = await this.ports.fs.stat(path);
    const hash = s?.kind === 'file' ? await this.cipher.hash(await this.ports.fs.read(path)) : null;
    if (this.suppress.shouldSuppress(path, hash)) return;
    this.debouncer.touch(path);
  }

  private async ensureParent(path: string): Promise<void> {
    await this.ensureParentsBatch([path]);
  }

  private async ensureParentsBatch(paths: readonly string[]): Promise<void> {
    const dirs = new Set<string>();
    for (const path of paths) {
      const slash = path.lastIndexOf('/');
      if (slash > 0) dirs.add(path.slice(0, slash));
    }
    if (dirs.size === 0) return;
    const sorted = [...dirs].sort((a, b) => a.split('/').length - b.split('/').length);
    const run = this.dirChain.then(async () => {
      for (const dir of sorted) {
        if (!(await this.ports.fs.stat(dir))) {
          this.suppress.expect(dir, null);
          await this.ports.fs.mkdir(dir);
        }
      }
    });
    this.dirChain = run.catch(() => undefined);
    return run;
  }

  private async readOrNull(path: string): Promise<Uint8Array | null> {
    try { return await this.ports.fs.read(path); } catch { return null; }
  }

  private expectOk(status: number, what: string): void {
    if (status === 200) return;
    if (status === 401) throw new TransferError('unauthorized', `${what}: 401`);
    if (status >= 500) throw new NetworkError(`${what}: ${status}`);
    throw new TransferError('server', `${what}: ${status}`);
  }
}

/** Свёртка операций в состояние путей: поздние побеждают, rename = tombstone + новая запись. */
export function applyOpToRemote(remote: Map<string, EntryState>, op: OplogEntry): void {
  if (op.op === 'rename' && op.fromPath) {
    remote.set(op.fromPath, { path: op.fromPath, kind: op.kind, hash: null, size: 0, mtime: 0, deleted: true, seq: op.seq, deviceId: op.deviceId, ts: op.ts });
  }
  remote.set(op.path, {
    path: op.path, kind: op.kind, hash: op.op === 'delete' ? null : op.hash, size: op.op === 'delete' ? 0 : op.size, mtime: op.mtime,
    deleted: op.op === 'delete', seq: op.seq, deviceId: op.deviceId, ts: op.ts,
  });
}
