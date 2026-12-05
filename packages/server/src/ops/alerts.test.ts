import { describe, expect, it } from 'vitest';
import { sendOpsAlert } from './alerts.js';
import { defaultOpsConfig, mergeOpsConfig } from './config.js';

describe('ops alerts and config SSRF protection', () => {
  it('отправляет уведомления в Telegram и Webhook и не падает при сбое сети', async () => {
    const calls: string[] = [];
    const fakeFetch: typeof fetch = async (url) => {
      const s = String(url);
      calls.push(s);
      if (s.includes('api.telegram.org')) return new Response('{"ok":true}', { status: 200 });
      throw new Error('network timeout');
    };

    const deliveries = await sendOpsAlert(
      {
        enabled: true,
        telegramBotToken: '123:abc',
        telegramChatId: '42',
        webhookUrl: 'https://hooks.example.com/alert',
      },
      { title: 'Alert', body: 'Disk low', level: 'warn', ts: 1000 },
      fakeFetch,
    );

    expect(calls).toHaveLength(2);
    expect(deliveries).toEqual([
      { channel: 'telegram', ok: true },
      { channel: 'webhook', ok: false, error: 'network timeout' },
    ]);
  });

  it('блокирует SSRF URL (localhost, metadata, IPv6-mapped IPv4, CGNAT, file://), невалидный inboxDir и маскирует bot token в ошибках', async () => {
    const base = defaultOpsConfig();
    expect(() => mergeOpsConfig(base, { alerts: { webhookUrl: 'http://127.0.0.1:8080/hook' } })).toThrow(/blocked/i);
    expect(() => mergeOpsConfig(base, { alerts: { webhookUrl: 'http://[::ffff:127.0.0.1]/hook' } })).toThrow(/blocked/i);
    expect(() => mergeOpsConfig(base, { alerts: { webhookUrl: 'http://[0:0:0:0:0:ffff:127.0.0.1]/hook' } })).toThrow(/blocked/i);
    expect(() => mergeOpsConfig(base, { alerts: { webhookUrl: 'http://100.64.0.1/hook' } })).toThrow(/blocked/i);
    expect(() => mergeOpsConfig(base, { alerts: { webhookUrl: 'http://169.254.169.254/latest' } })).toThrow(/blocked/i);
    expect(() => mergeOpsConfig(base, { alerts: { webhookUrl: 'file:///etc/passwd' } })).toThrow(/http/i);
    expect(() => mergeOpsConfig(base, { s3: { endpoint: 'http://[::ffff:169.254.169.254]' } })).toThrow(/blocked/i);
    expect(() => mergeOpsConfig(base, { telegramBot: { inboxDir: '.obsidian/plugins' } })).toThrow(/inboxDir/i);

    const errDeliveries = await sendOpsAlert(
      { enabled: true, telegramBotToken: '999:SECRET', telegramChatId: '42', webhookUrl: '' },
      { title: 'T', body: 'B', level: 'error' },
      async () => {
        throw new Error('fetch failed: https://api.telegram.org/bot999:SECRET/sendMessage');
      },
    );
    expect(errDeliveries[0]?.error).not.toContain('999:SECRET');
    expect(errDeliveries[0]?.error).toContain('/bot<redacted>/sendMessage');
  });
});
