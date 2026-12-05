import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pathKey } from '@sync-cmd/protocol';
import { loadConfig } from '../config.js';
import { testWorld, type TestWorld } from '../testing/helpers.js';
import { handleTelegramUpdate } from './telegramBot.js';

describe('Telegram capture bot', () => {
  let w: TestWorld;

  beforeAll(async () => {
    w = await testWorld();
  });

  afterAll(() => w.close());

  it('отклоняет неразрешённый chat_id и сохраняет текст + вложения из разрешённого чата в Inbox', async () => {
    const replies: string[] = [];
    const fakeFetch: typeof fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('/sendMessage')) {
        const body = JSON.parse(String(init?.body)) as { text: string };
        replies.push(body.text);
        return new Response('{"ok":true}', { status: 200 });
      }
      if (u.includes('/getFile')) {
        return new Response(JSON.stringify({ ok: true, result: { file_path: 'photos/file_1.jpg' } }), { status: 200 });
      }
      if (u.includes('/file/bot')) {
        return new Response(Buffer.from('FAKE-JPEG-BYTES'), { status: 200 });
      }
      throw new Error(`unexpected URL: ${u}`);
    };

    const deps = {
      db: w.db,
      store: w.store,
      hub: w.hub,
      config: loadConfig({ LOG_LEVEL: 'silent' }),
      now: () => 1_700_000_000_000,
      fetchFn: fakeFetch,
    };

    // Неизвестный chat_id с /id получает свой chat_id, ничего не сохраняется в vault
    const denied = await handleTelegramUpdate(
      deps,
      { update_id: 1, message: { message_id: 10, chat: { id: 999 }, text: '/id' } },
      { botToken: 'tok', vaultId: w.vaultId, inboxDir: 'Inbox', allowedChatIds: ['12345'] },
    );
    expect(denied.ignoredReason).toBe('unauthorized-chat');
    expect(replies[0]).toContain('999');

    // Разрешённый chat_id с текстом и фото
    const saved = await handleTelegramUpdate(
      deps,
      {
        update_id: 2,
        message: {
          message_id: 77,
          date: 1700000000,
          chat: { id: 12345 },
          from: { id: 12345, username: 'alex' },
          caption: 'Идея по заметкам',
          photo: [{ file_id: 'photo-1', file_size: 15 }],
        },
      },
      { botToken: 'tok', vaultId: w.vaultId, inboxDir: 'Inbox', allowedChatIds: ['12345'] },
    );
    expect(saved.savedPath).toMatch(/^Inbox\/\d{4}-\d{2}-\d{2}-\d{6}-77\.md$/);

    const noteEntry = await w.db
      .selectFrom('entries')
      .select(['hash', 'deleted'])
      .where('vault_id', '=', w.vaultId)
      .where('path_key', '=', pathKey(saved.savedPath!))
      .executeTakeFirst();
    expect(noteEntry?.deleted).toBe(0);

    const blobChunk = await w.db
      .selectFrom('blob_chunks')
      .select('chunk_hash')
      .where('vault_id', '=', w.vaultId)
      .where('blob_hash', '=', noteEntry!.hash!)
      .executeTakeFirstOrThrow();
    const noteText = Buffer.from((await w.store.get(w.vaultId, blobChunk.chunk_hash))!).toString('utf8');
    expect(noteText).toContain('Идея по заметкам');
    expect(noteText).toContain('![[Inbox/assets/');
  });
});
