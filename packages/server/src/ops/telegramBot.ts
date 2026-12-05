import { extname } from 'node:path';
import type { ServerConfig } from '../config.js';
import type { EventHub } from '../hub.js';
import type { Schema } from '../db/schema.js';
import { commitPlainFile } from '../plainWrite.js';
import type { ChunkStore } from '../storage/chunkStore.js';
import { redactBotToken } from './alerts.js';
import { readOpsConfig, updateOpsConfig } from './config.js';
import type { Kysely } from 'kysely';

const MAX_TELEGRAM_FILE_BYTES = 20 * 1024 * 1024;

export interface TelegramMessage {
  message_id: number;
  date?: number;
  chat: { id: number | string; type?: string };
  from?: { id: number; username?: string; first_name?: string };
  text?: string;
  caption?: string;
  photo?: { file_id: string; file_size?: number; width?: number; height?: number }[];
  document?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number };
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
}

export interface TelegramBotDeps {
  db: Kysely<Schema>;
  store: ChunkStore;
  hub: EventHub;
  config: ServerConfig;
  now: () => number;
  diskProbe?: () => Promise<{ free: number; total: number } | null>;
  fetchFn?: typeof fetch;
  onLog?: (level: 'info' | 'warn' | 'error', msg: string) => void;
}

function sanitizeFileSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64) || 'file';
}

function formatIsoDateParts(tsMs: number): { date: string; time: string } {
  const iso = new Date(tsMs).toISOString();
  return {
    date: iso.slice(0, 10),
    time: iso.slice(11, 19).replace(/:/g, ''),
  };
}

/**
 * Обработка одного Telegram-сообщения и сохранение в Inbox выбранного не-E2EE хранилища.
 */
export async function handleTelegramUpdate(
  deps: TelegramBotDeps,
  update: TelegramUpdate,
  cfg: {
    botToken: string;
    vaultId: string | null;
    inboxDir: string;
    allowedChatIds: string[];
  },
): Promise<{ savedPath: string | null; ignoredReason?: string }> {
  const msg = update.message;
  if (!msg) return { savedPath: null, ignoredReason: 'no-message' };

  const chatId = String(msg.chat.id);
  const fetchFn = deps.fetchFn ?? fetch;
  const reply = async (text: string) => {
    try {
      await fetchFn(`https://api.telegram.org/bot${cfg.botToken}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text, reply_to_message_id: msg.message_id }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      // не прерываем работу при сетевой ошибке ответа
    }
  };

  if (cfg.allowedChatIds.length === 0 || !cfg.allowedChatIds.includes(chatId)) {
    if (msg.text?.trim().startsWith('/start') || msg.text?.trim().startsWith('/id')) {
      await reply(`Access denied. Your Telegram chat_id: ${chatId}`);
    }
    return { savedPath: null, ignoredReason: 'unauthorized-chat' };
  }

  if (msg.text?.trim() === '/start' || msg.text?.trim() === '/id') {
    await reply(`Connected to Sync.CMD Inbox (${cfg.inboxDir}/). chat_id: ${chatId}`);
    return { savedPath: null, ignoredReason: 'command' };
  }

  if (!cfg.vaultId) {
    await reply('Vault is not configured in Sync.CMD Ops settings.');
    return { savedPath: null, ignoredReason: 'no-vault' };
  }

  const tsMs = msg.date ? msg.date * 1000 : deps.now();
  const { date, time } = formatIsoDateParts(tsMs);
  const inbox = cfg.inboxDir.replace(/^\/+|\/+$/g, '');
  const plainDeps = {
    db: deps.db,
    store: deps.store,
    hub: deps.hub,
    config: deps.config,
    now: deps.now,
    diskProbe: deps.diskProbe,
  };

  const embeds: string[] = [];
  const fileSpec = msg.document
    ? { fileId: msg.document.file_id, rawName: msg.document.file_name || 'attachment.bin', isImage: Boolean(msg.document.mime_type?.startsWith('image/')), size: msg.document.file_size }
    : msg.photo && msg.photo.length > 0
      ? { fileId: msg.photo[msg.photo.length - 1]!.file_id, rawName: 'photo.jpg', isImage: true, size: msg.photo[msg.photo.length - 1]!.file_size }
      : null;

  if (fileSpec) {
    if (fileSpec.size && fileSpec.size > MAX_TELEGRAM_FILE_BYTES) {
      await reply('Attachment exceeds 20 MB limit.');
      return { savedPath: null, ignoredReason: 'too-large' };
    }
    const infoRes = await fetchFn(
      `https://api.telegram.org/bot${cfg.botToken}/getFile?file_id=${encodeURIComponent(fileSpec.fileId)}`,
      { signal: AbortSignal.timeout(15_000) },
    );
    if (!infoRes.ok) throw new Error(`Telegram getFile failed: ${infoRes.status}`);
    const infoJson = (await infoRes.json()) as { ok: boolean; result?: { file_path?: string } };
    const remotePath = infoJson.result?.file_path;
    if (!infoJson.ok || !remotePath) throw new Error('Telegram getFile returned no file_path');

    const dlRes = await fetchFn(
      `https://api.telegram.org/file/bot${cfg.botToken}/${remotePath}`,
      { signal: AbortSignal.timeout(30_000) },
    );
    if (!dlRes.ok) throw new Error(`Telegram file download failed: ${dlRes.status}`);
    const buf = Buffer.from(await dlRes.arrayBuffer());
    if (buf.length > MAX_TELEGRAM_FILE_BYTES) {
      await reply('Downloaded attachment exceeds 20 MB limit.');
      return { savedPath: null, ignoredReason: 'too-large' };
    }

    const remoteExt = extname(remotePath);
    const baseSafe = sanitizeFileSegment(fileSpec.rawName);
    const assetName = extname(baseSafe) ? baseSafe : `${baseSafe}${remoteExt || ''}`;
    const assetRel = `${date}-${time}-${msg.message_id}-${assetName}`;
    const assetPath = `${inbox}/assets/${assetRel}`;
    await commitPlainFile(plainDeps, {
      vaultId: cfg.vaultId,
      path: assetPath,
      data: buf,
      actorId: 'telegram-bot',
      overwrite: true,
      text: false,
    });
    embeds.push(fileSpec.isImage ? `![[${assetPath}]]` : `[[${assetPath}]]`);
  }

  const bodyText = (msg.text ?? msg.caption ?? '').trim();
  if (!bodyText && embeds.length === 0) {
    return { savedPath: null, ignoredReason: 'empty' };
  }

  const author = (msg.from?.username ? `@${msg.from.username}` : msg.from?.first_name ?? chatId).replace(/[\r\n]+/g, ' ');
  const notePath = `${inbox}/${date}-${time}-${msg.message_id}.md`;
  const lines = [
    '---',
    'source: telegram',
    `date: ${new Date(tsMs).toISOString()}`,
    `chat_id: ${JSON.stringify(chatId)}`,
    `from: ${JSON.stringify(author)}`,
    '---',
    '',
  ];
  if (bodyText) lines.push(bodyText);
  if (embeds.length > 0) {
    if (bodyText) lines.push('');
    lines.push(...embeds);
  }
  lines.push('');

  const saved = await commitPlainFile(plainDeps, {
    vaultId: cfg.vaultId,
    path: notePath,
    data: lines.join('\n'),
    actorId: 'telegram-bot',
    overwrite: true,
    text: true,
  });
  await reply(`Saved: ${saved.path}`);
  return { savedPath: saved.path };
}

/**
 * Фоновый long-polling цикл Telegram Capture Bot.
 */
export class TelegramCaptureBot {
  private running = false;
  private loopPromise: Promise<void> | null = null;
  private ac: AbortController | null = null;
  private offset = 0;
  private lastErr: string | null = null;

  constructor(private readonly deps: TelegramBotDeps) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loopPromise = this.loop();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.ac?.abort();
    await this.loopPromise?.catch(() => {});
    this.loopPromise = null;
  }

  reload(): void {
    this.ac?.abort();
  }

  private async setLastError(msg: string | null): Promise<void> {
    const clean = msg === null ? null : redactBotToken(msg).slice(0, 200);
    if (this.lastErr === clean) return;
    this.lastErr = clean;
    await updateOpsConfig(this.deps.db, (fresh) => ({
      ...fresh,
      telegramBot: { ...fresh.telegramBot, lastError: clean },
    })).catch(() => {});
  }

  private async loop(): Promise<void> {
    const fetchFn = this.deps.fetchFn ?? fetch;
    while (this.running) {
      let delayMs = 2_000;
      try {
        const cfg = await readOpsConfig(this.deps.db);
        const tb = cfg.telegramBot;
        if (!tb.enabled || !tb.botToken || !tb.vaultId) {
          await this.sleep(5_000);
          continue;
        }
        this.ac = new AbortController();
        const url = `https://api.telegram.org/bot${tb.botToken}/getUpdates?timeout=25&offset=${this.offset}&allowed_updates=${encodeURIComponent('["message"]')}`;
        const signal = AbortSignal.any([this.ac.signal, AbortSignal.timeout(40_000)]);
        const res = await fetchFn(url, { signal });
        if (!res.ok) throw new Error(`Telegram getUpdates HTTP ${res.status}`);
        const data = (await res.json()) as { ok: boolean; result?: TelegramUpdate[]; description?: string };
        if (!data.ok) throw new Error(data.description || 'Telegram API error');
        await this.setLastError(null);
        for (const u of data.result ?? []) {
          this.offset = Math.max(this.offset, u.update_id + 1);
          await handleTelegramUpdate(this.deps, u, {
            botToken: tb.botToken,
            vaultId: tb.vaultId,
            inboxDir: tb.inboxDir,
            allowedChatIds: tb.allowedChatIds,
          });
        }
        delayMs = 200;
      } catch (e) {
        if (!this.running) break;
        const rawMsg = e instanceof Error ? e.message : String(e);
        if (e instanceof Error && e.name === 'AbortError' && this.ac?.signal.aborted) {
          delayMs = 200;
        } else {
          const safeMsg = redactBotToken(rawMsg);
          await this.setLastError(safeMsg);
          this.deps.onLog?.('warn', `telegram bot poll error: ${safeMsg}`);
          delayMs = 5_000;
        }
      }
      if (this.running) await this.sleep(delayMs);
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      t.unref?.();
    });
  }
}
