/**
 * Раздача уведомлений «есть новое, headSeq=N»: WS-подписчики и long-poll ожидающие.
 * Сервер один процесс — hub живёт в памяти.
 */
export class EventHub {
  private readonly subs = new Map<string, Set<(headSeq: number) => void>>();
  private readonly heads = new Map<string, number>();

  subscribe(vaultId: string, fn: (headSeq: number) => void): () => void {
    let set = this.subs.get(vaultId);
    if (!set) this.subs.set(vaultId, (set = new Set()));
    set.add(fn);
    return () => { set!.delete(fn); };
  }

  headSeq(vaultId: string): number {
    return this.heads.get(vaultId) ?? 0;
  }

  setHead(vaultId: string, headSeq: number): void {
    this.heads.set(vaultId, headSeq);
  }

  notify(vaultId: string, headSeq: number): void {
    this.heads.set(vaultId, headSeq);
    for (const fn of this.subs.get(vaultId) ?? []) fn(headSeq);
  }

  /** Ждёт headSeq > since не дольше timeoutMs; возвращает текущий headSeq. */
  waitFor(vaultId: string, since: number, timeoutMs: number): Promise<number> {
    const current = this.headSeq(vaultId);
    if (current > since) return Promise.resolve(current);
    return new Promise((resolve) => {
      const unsub = this.subscribe(vaultId, (h) => { clearTimeout(timer); unsub(); resolve(h); });
      const timer = setTimeout(() => { unsub(); resolve(this.headSeq(vaultId)); }, timeoutMs);
    });
  }
}
