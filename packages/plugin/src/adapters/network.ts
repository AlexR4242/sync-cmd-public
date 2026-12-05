import type { TransferPolicyPort } from '@sync-cmd/engine';

interface NetworkInformation { type?: string; effectiveType?: string }

/**
 * «Вложения только по Wi-Fi». На Android WebView даёт navigator.connection.type;
 * там, где тип сети неизвестен (десктоп, iOS), считаем, что переносить можно.
 */
export class NetworkPolicy implements TransferPolicyPort {
  constructor(private readonly wifiOnly: () => boolean) {}

  allowBinaryTransfer(): boolean {
    if (!this.wifiOnly()) return true;
    const conn = (navigator as Navigator & { connection?: NetworkInformation }).connection;
    const type = conn?.type;
    if (!type || type === 'unknown') return true;
    return type === 'wifi' || type === 'ethernet';
  }
}
