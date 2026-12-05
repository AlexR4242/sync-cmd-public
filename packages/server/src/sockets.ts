interface SocketEntry {
  vaultId: string;
  deviceId: string;
  close: () => void;
}

/** Реестр активных WebSocket-подключений устройств для мгновенного разрыва при отзыве или удалении хранилища. */
export class SocketRegistry {
  private readonly entries = new Set<SocketEntry>();

  register(vaultId: string, deviceId: string, close: () => void): () => void {
    const entry: SocketEntry = { vaultId, deviceId, close };
    this.entries.add(entry);
    return () => {
      this.entries.delete(entry);
    };
  }

  kickDevice(deviceId: string): void {
    for (const e of [...this.entries]) {
      if (e.deviceId !== deviceId) continue;
      this.entries.delete(e);
      try {
        e.close();
      } catch {
        // сокет уже закрывается
      }
    }
  }

  kickVault(vaultId: string): void {
    for (const e of [...this.entries]) {
      if (e.vaultId !== vaultId) continue;
      this.entries.delete(e);
      try {
        e.close();
      } catch {
        // сокет уже закрывается
      }
    }
  }
}
