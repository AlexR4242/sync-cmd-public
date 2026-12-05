import type { CommitOp } from '@sync-cmd/protocol';
import type { AppendLog } from './ports.js';

/**
 * Журнал незавершённых операций: если процесс упал посреди записи файла или
 * между коммитом и обновлением снимка, при старте операция доигрывается.
 */
export type PendingOp =
  | { kind: 'write'; path: string; hash: string | null; seq: number }
  | { kind: 'batch-write'; count: number }
  | { kind: 'delete'; path: string; seq: number }
  | { kind: 'rename'; fromPath: string; path: string; seq: number }
  | { kind: 'commit'; ops: CommitOp[] };

export class Journal {
  constructor(private readonly log: AppendLog<PendingOp>) {}

  begin(op: PendingOp): Promise<number> {
    return this.log.append(op);
  }

  complete(id: number): Promise<void> {
    return this.log.remove(id);
  }

  pending(): Promise<[number, PendingOp][]> {
    return this.log.all();
  }
}
