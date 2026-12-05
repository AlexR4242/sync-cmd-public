import { assertPublicUrlDns, type OpsConfig } from './config.js';

export interface OpsAlertPayload {
  title: string;
  body: string;
  level: 'info' | 'warn' | 'error';
  ts?: number;
}

export interface OpsAlertDelivery {
  channel: 'telegram' | 'webhook';
  ok: boolean;
  error?: string;
}

export function redactBotToken(msg: string): string {
  return msg.replace(/\/bot[^/\s]+/g, '/bot<redacted>');
}

/**
 * Отправка системных уведомлений администратору (Telegram и/или Webhook).
 * Никогда не бросает исключений наружу, чтобы сбой уведомления не ронял основной цикл сервера.
 */
export async function sendOpsAlert(
  cfg: OpsConfig['alerts'],
  alert: OpsAlertPayload,
  fetchFn: typeof fetch = fetch,
): Promise<OpsAlertDelivery[]> {
  const deliveries: OpsAlertDelivery[] = [];
  if (!cfg.enabled) return deliveries;

  const ts = alert.ts ?? Date.now();
  const icon = alert.level === 'error' ? '🔴' : alert.level === 'warn' ? '🟠' : '🟢';

  if (cfg.telegramBotToken && cfg.telegramChatId) {
    try {
      const res = await fetchFn(`https://api.telegram.org/bot${cfg.telegramBotToken}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chat_id: cfg.telegramChatId,
          text: `${icon} ${alert.title}\n\n${alert.body}`,
          disable_web_page_preview: true,
        }),
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        deliveries.push({ channel: 'telegram', ok: false, error: redactBotToken(`HTTP ${res.status}: ${text.slice(0, 120)}`) });
      } else {
        deliveries.push({ channel: 'telegram', ok: true });
      }
    } catch (e) {
      deliveries.push({ channel: 'telegram', ok: false, error: redactBotToken(e instanceof Error ? e.message : String(e)) });
    }
  }

  if (cfg.webhookUrl) {
    try {
      if (fetchFn === fetch) await assertPublicUrlDns(cfg.webhookUrl);
      const res = await fetchFn(cfg.webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: alert.title, body: alert.body, level: alert.level, ts }),
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        deliveries.push({ channel: 'webhook', ok: false, error: `HTTP ${res.status}: ${text.slice(0, 120)}` });
      } else {
        deliveries.push({ channel: 'webhook', ok: true });
      }
    } catch (e) {
      deliveries.push({ channel: 'webhook', ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }

  return deliveries;
}
