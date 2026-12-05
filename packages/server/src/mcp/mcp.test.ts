import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { putFiles, testWorld, type TestWorld } from '../testing/helpers.js';

describe('MCP сервер (/mcp и управление токенами)', () => {
  let w: TestWorld;
  let dev: Record<string, string>;
  let base: string;
  let readToken: string;
  let writeToken: string;
  let scopedToken: string;

  const rpc = (token: string, body: unknown) =>
    w.app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      payload: body,
    });

  beforeAll(async () => {
    w = await testWorld();
    dev = (await w.pairDevice('pc')).headers;
    base = `/v1/vaults/${w.vaultId}`;
    await putFiles(w, dev, {
      'Inbox/Idea.md': '---\ntags: [ai, project/alpha]\n---\nМысль про #obsidian и #sync.',
      'Notes/SecretPlan.md': '# Секретный план\nТекст о разработке.',
      '.obsidian/app.json': '{"theme":"moonstone"}',
      '.obsidian/plugins/sync-cmd/data.json': '{"deviceToken":"super-secret"}',
      '.trash/deleted.md': 'удалено',
    });

    const r1 = await w.app.inject({
      method: 'POST',
      url: `${base}/mcp-tokens`,
      headers: w.session,
      payload: { name: 'Claude Read', scope: 'read' },
    });
    expect(r1.statusCode).toBe(201);
    readToken = r1.json().token as string;
    expect(readToken.startsWith('smcp_')).toBe(true);

    const r2 = await w.app.inject({
      method: 'POST',
      url: `${base}/mcp-tokens`,
      headers: w.session,
      payload: { name: 'Claude Write', scope: 'write' },
    });
    writeToken = r2.json().token as string;

    const r3 = await w.app.inject({
      method: 'POST',
      url: `${base}/mcp-tokens`,
      headers: w.session,
      payload: { name: 'Inbox Only', scope: 'write', pathPrefix: 'Inbox' },
    });
    scopedToken = r3.json().token as string;
  });
  afterAll(() => w.close());

  it('без токена -> 401; для E2EE vault выпуск токена запрещён -> 409', async () => {
    const noAuth = await w.app.inject({ method: 'POST', url: '/mcp', payload: { jsonrpc: '2.0', id: 1, method: 'ping' } });
    expect(noAuth.statusCode).toBe(401);
    expect(noAuth.headers['www-authenticate']).toBe('Bearer');

    const ew = await testWorld({}, { e2ee: true });
    const res = await ew.app.inject({
      method: 'POST',
      url: `/v1/vaults/${ew.vaultId}/mcp-tokens`,
      headers: ew.session,
      payload: { name: 'Claude', scope: 'read' },
    });
    expect(res.statusCode).toBe(409);
    await ew.close();
  });

  it('JSON-RPC lifecycle: initialize, notifications/initialized, tools/list по scope', async () => {
    const init = await rpc(readToken, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    expect(init.statusCode).toBe(200);
    expect(init.json().result.serverInfo.name).toBe('sync-cmd-mcp');

    const notif = await rpc(readToken, { jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(notif.statusCode).toBe(202);

    const readTools = (await rpc(readToken, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).json().result.tools as { name: string }[];
    expect(readTools.map((t) => t.name)).toEqual([
      'list_notes',
      'list_folders',
      'search_notes',
      'read_note',
      'list_tags',
      'note_history',
      'list_trash',
    ]);

    const writeTools = (await rpc(writeToken, { jsonrpc: '2.0', id: 3, method: 'tools/list' })).json().result.tools as { name: string }[];
    expect(writeTools.map((t) => t.name)).toContain('create_note');
    expect(writeTools.map((t) => t.name)).toContain('patch_note');
    expect(writeTools.map((t) => t.name)).toContain('move_note');
    expect(writeTools.map((t) => t.name)).toContain('append_to_note');
    expect(writeTools.map((t) => t.name)).not.toContain('delete_note');
  });

  it('чтение, поиск и теги работают и никогда не видят .obsidian / .trash', async () => {
    const listed = JSON.parse((await rpc(readToken, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_notes' } })).json().result.content[0].text);
    const paths = (listed.notes as { path: string }[]).map((n) => n.path);
    expect(paths).toContain('Inbox/Idea.md');
    expect(paths).toContain('Notes/SecretPlan.md');
    expect(paths.some((p) => p.startsWith('.obsidian') || p.startsWith('.trash'))).toBe(false);

    const searched = JSON.parse(
      (await rpc(readToken, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_notes', params: {} } })).statusCode === 200
        ? (await rpc(readToken, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_notes', arguments: { query: 'Секретный' } } })).json().result.content[0].text
        : '{}',
    );
    expect(searched.hits[0].path).toBe('Notes/SecretPlan.md');

    const tags = JSON.parse((await rpc(readToken, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_tags' } })).json().result.content[0].text);
    expect((tags.tags as { tag: string }[]).map((t) => t.tag)).toEqual(expect.arrayContaining(['ai', 'project/alpha', 'obsidian', 'sync']));

    for (const forbidden of ['.obsidian/app.json', '.obsidian/plugins/sync-cmd/data.json', '.trash/deleted.md', '../etc/passwd.md']) {
      const r = await rpc(readToken, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'read_note', arguments: { path: forbidden } } });
      expect(r.json().result.isError).toBe(true);
    }
  });

  it('read-only токен не может писать; scoped token ограничен своей папкой', async () => {
    const r1 = await rpc(readToken, {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'create_note', arguments: { path: 'Inbox/hack.md', content: 'x' } },
    });
    expect(r1.json().result.isError).toBe(true);

    const outsideRead = await rpc(scopedToken, {
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'read_note', arguments: { path: 'Notes/SecretPlan.md' } },
    });
    expect(outsideRead.json().result.isError).toBe(true);

    const outsideWrite = await rpc(scopedToken, {
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'create_note', arguments: { path: 'Notes/Hacked.md', content: 'x' } },
    });
    expect(outsideWrite.json().result.isError).toBe(true);
  });

  it('create_note, update_note и append_to_note сохраняют заметки в vault и будят SyncRunner', async () => {
    let notifiedSeq = 0;
    const unsub = w.hub.subscribe(w.vaultId, (seq) => { notifiedSeq = seq; });
    try {
      const created = await rpc(writeToken, {
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'create_note', arguments: { path: 'Chats/AI Summary.md', content: '# Итоги\n\n## Пункты\n- Первый' } },
      });
      const cRes = JSON.parse(created.json().result.content[0].text);
      expect(cRes.ok).toBe(true);
      expect(notifiedSeq).toBe(cRes.seq);

      const appended = await rpc(writeToken, {
        jsonrpc: '2.0', id: 2, method: 'tools/call',
        params: { name: 'append_to_note', arguments: { path: 'Chats/AI Summary.md', heading: 'Пункты', text: '- Второй' } },
      });
      expect(appended.json().result.isError).toBeUndefined();

      const updated = await rpc(writeToken, {
        jsonrpc: '2.0', id: 3, method: 'tools/call',
        params: { name: 'update_note', arguments: { path: 'Chats/AI Summary.md', content: 'Финал', expectedSeq: 999 } },
      });
      expect(updated.json().result.isError).toBe(true);

      const readBack = JSON.parse((await rpc(readToken, {
        jsonrpc: '2.0', id: 4, method: 'tools/call',
        params: { name: 'read_note', arguments: { path: 'Chats/AI Summary.md' } },
      })).json().result.content[0].text);
      expect(readBack.content).toContain('- Первый\n- Второй');

      // Пересоздание удалённой заметки с другим регистром + регистронезависимый pathPrefix
      const s = await putFiles(w, dev, { 'inbox/CaseNote.md': 'v1' });
      await w.app.inject({
        method: 'POST', url: `${base}/commit`, headers: dev,
        payload: { baseSeq: 0, ops: [{ op: 'delete', path: 'inbox/CaseNote.md', prevSeq: s['inbox/CaseNote.md'] }] },
      });
      const recreated = await rpc(scopedToken, {
        jsonrpc: '2.0', id: 5, method: 'tools/call',
        params: { name: 'create_note', arguments: { path: 'Inbox/casenote.md', content: 'recreated' } },
      });
      expect(recreated.json().result.isError).toBeUndefined();
      const listedScoped = JSON.parse((await rpc(scopedToken, { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'list_notes' } })).json().result.content[0].text);
      expect((listedScoped.notes as { path: string }[]).map((n) => n.path)).toContain('Inbox/casenote.md');
    } finally {
      unsub();
    }
  });

  it('срок действия, отзыв токена и аудит-лог', async () => {
    const temp = (await w.app.inject({
      method: 'POST', url: `${base}/mcp-tokens`, headers: w.session,
      payload: { name: 'Temp', scope: 'read', expiresAt: w.now() + 5000 },
    })).json() as { id: string; token: string };
    expect((await rpc(temp.token, { jsonrpc: '2.0', id: 1, method: 'ping' })).statusCode).toBe(200);

    w.tick(6000);
    expect((await rpc(temp.token, { jsonrpc: '2.0', id: 2, method: 'ping' })).statusCode).toBe(401);

    const revTarget = (await w.app.inject({
      method: 'POST', url: `${base}/mcp-tokens`, headers: w.session,
      payload: { name: 'RevokeMe', scope: 'read' },
    })).json() as { id: string; token: string };
    expect((await rpc(revTarget.token, { jsonrpc: '2.0', id: 1, method: 'ping' })).statusCode).toBe(200);
    expect((await w.app.inject({ method: 'DELETE', url: `${base}/mcp-tokens/${revTarget.id}`, headers: w.session })).statusCode).toBe(204);
    expect((await rpc(revTarget.token, { jsonrpc: '2.0', id: 2, method: 'ping' })).statusCode).toBe(401);

    const auditRes = (await w.app.inject({ method: 'GET', url: '/v1/audit?limit=50', headers: w.session })).json() as { entries: { event: string }[] };
    expect(auditRes.entries.some((e) => e.event === 'mcp_token_created')).toBe(true);
    expect(auditRes.entries.some((e) => e.event === 'mcp_token_revoked')).toBe(true);
  });

  it('гранулярные права: full, custom (create-only), live PATCH и запреты', async () => {
    const createOnlyRes = await w.app.inject({
      method: 'POST',
      url: `${base}/mcp-tokens`,
      headers: w.session,
      payload: {
        name: 'Inbox Dropbox',
        scope: 'custom',
        permissions: { read: false, create: true, edit: false, move: false, delete: false },
        pathPrefix: 'Drop',
      },
    });
    expect(createOnlyRes.statusCode).toBe(201);
    const dropbox = createOnlyRes.json() as { id: string; token: string; scope: string; permissions: Record<string, boolean> };
    expect(dropbox.scope).toBe('custom');
    expect(dropbox.permissions).toEqual({ read: false, create: true, edit: false, move: false, delete: false });

    const dropTools = (await rpc(dropbox.token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).json().result.tools as { name: string }[];
    expect(dropTools.map((t) => t.name)).toEqual(['create_note', 'create_folder', 'append_to_note']);

    // Create-only не может читать, удалять, переносить или перезаписывать существующую заметку
    expect((await rpc(dropbox.token, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_notes' } })).json().result.isError).toBe(true);
    expect((await rpc(dropbox.token, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'create_note', arguments: { path: 'Drop/Note1.md', content: 'first' } } })).json().result.isError).toBeUndefined();
    expect((await rpc(dropbox.token, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'create_note', arguments: { path: 'Drop/Note1.md', content: 'overwrite', overwrite: true } } })).json().result.isError).toBe(true);
    expect((await rpc(dropbox.token, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'append_to_note', arguments: { path: 'Drop/Note1.md', text: 'more' } } })).json().result.isError).toBe(true);
    expect((await rpc(dropbox.token, { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'delete_note', arguments: { path: 'Drop/Note1.md' } } })).json().result.isError).toBe(true);

    // Live PATCH: расширяем права и убираем ограничение папки
    const patched = await w.app.inject({
      method: 'PATCH',
      url: `${base}/mcp-tokens/${dropbox.id}`,
      headers: w.session,
      payload: {
        name: 'Inbox Agent',
        scope: 'full',
        pathPrefix: null,
      },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().scope).toBe('full');
    expect(patched.json().pathPrefix).toBeNull();
    expect(patched.json().permissions).toEqual({ read: true, create: true, edit: true, move: true, delete: true });

    const patchedTools = (await rpc(dropbox.token, { jsonrpc: '2.0', id: 7, method: 'tools/list' })).json().result.tools as { name: string }[];
    expect(patchedTools.map((t) => t.name)).toContain('delete_note');
    expect(patchedTools.map((t) => t.name)).toContain('move_note');

    // Нельзя редактировать отозванный токен
    await w.app.inject({ method: 'DELETE', url: `${base}/mcp-tokens/${dropbox.id}`, headers: w.session });
    const patchRevoked = await w.app.inject({
      method: 'PATCH',
      url: `${base}/mcp-tokens/${dropbox.id}`,
      headers: w.session,
      payload: { name: 'Nope' },
    });
    expect(patchRevoked.statusCode).toBe(409);

    const auditRes = (await w.app.inject({ method: 'GET', url: '/v1/audit?limit=20', headers: w.session })).json() as { entries: { event: string }[] };
    expect(auditRes.entries.some((e) => e.event === 'mcp_token_updated')).toBe(true);
  });

  it('новые инструменты: list_folders, search tag, patch_note, move_note, delete_note, list_trash, note_history, restore_note', async () => {
    const fullRes = await w.app.inject({
      method: 'POST',
      url: `${base}/mcp-tokens`,
      headers: w.session,
      payload: { name: 'Full Agent', scope: 'full' },
    });
    expect(fullRes.statusCode).toBe(201);
    const fullToken = fullRes.json().token as string;

    // 1. create_folder & list_folders
    const cf = await rpc(fullToken, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_folder', arguments: { path: 'Projects/Alpha' } } });
    expect(cf.json().result.isError).toBeUndefined();
    const lf = JSON.parse((await rpc(fullToken, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_folders' } })).json().result.content[0].text);
    expect((lf.folders as { path: string }[]).some((f) => f.path === 'Projects/Alpha')).toBe(true);

    // 2. search_notes по тегу без query
    const tagSearch = JSON.parse((await rpc(fullToken, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search_notes', arguments: { tag: 'ai' } } })).json().result.content[0].text);
    expect(tagSearch.hits.some((h: { path: string }) => h.path === 'Inbox/Idea.md')).toBe(true);

    // 3. create_note + patch_note
    await rpc(fullToken, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'create_note', arguments: { path: 'Projects/Alpha/Spec.md', content: '# Spec\nStatus: draft\nItem: A\nItem: A' } } });
    const ambigPatch = await rpc(fullToken, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'patch_note', arguments: { path: 'Projects/Alpha/Spec.md', oldText: 'Item: A', newText: 'Item: B' } } });
    expect(ambigPatch.json().result.isError).toBe(true);
    const okPatch = await rpc(fullToken, { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'patch_note', arguments: { path: 'Projects/Alpha/Spec.md', oldText: 'Status: draft', newText: 'Status: ready' } } });
    const patchData = JSON.parse(okPatch.json().result.content[0].text);
    expect(patchData.ok).toBe(true);
    const v1Seq = patchData.seq - 1;

    // 4. note_history
    const hist = JSON.parse((await rpc(fullToken, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'note_history', arguments: { path: 'Projects/Alpha/Spec.md' } } })).json().result.content[0].text);
    expect(hist.versions).toHaveLength(2);

    // 5. move_note (и запрет побега за pathPrefix / в .obsidian)
    const badMoveObsidian = await rpc(fullToken, { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'move_note', arguments: { fromPath: 'Projects/Alpha/Spec.md', toPath: '.obsidian/Spec.md' } } });
    expect(badMoveObsidian.json().result.isError).toBe(true);
    const scopedEscape = await rpc(scopedToken, { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'move_note', arguments: { fromPath: 'Inbox/casenote.md', toPath: 'Notes/Escaped.md' } } });
    expect(scopedEscape.json().result.isError).toBe(true);

    const moved = await rpc(fullToken, { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'move_note', arguments: { fromPath: 'Projects/Alpha/Spec.md', toPath: 'Projects/Alpha/Design.md' } } });
    const moveRes = JSON.parse(moved.json().result.content[0].text);
    expect(moveRes.ok).toBe(true);
    expect(moveRes.toPath).toBe('Projects/Alpha/Design.md');

    // 6. delete_note -> expectedSeq конфликт + мягкое удаление в корзину + уведомление hub
    const wrongSeqDel = await rpc(fullToken, { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'delete_note', arguments: { path: 'Projects/Alpha/Design.md', expectedSeq: 999999 } } });
    expect(wrongSeqDel.json().result.isError).toBe(true);

    let hubSeq = 0;
    const unsub = w.hub.subscribe(w.vaultId, (s) => { hubSeq = s; });
    try {
      const del = await rpc(fullToken, { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'delete_note', arguments: { path: 'Projects/Alpha/Design.md', expectedSeq: moveRes.seq } } });
      const delRes = JSON.parse(del.json().result.content[0].text);
      expect(delRes.ok).toBe(true);
      expect(delRes.recoverableInTrash).toBe(true);
      expect(hubSeq).toBe(delRes.seq);
    } finally {
      unsub();
    }

    // Системные файлы удалять нельзя
    const delObsidian = await rpc(fullToken, { jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'delete_note', arguments: { path: '.obsidian/app.json' } } });
    expect(delObsidian.json().result.isError).toBe(true);

    // 7. list_trash + restore_note (из корзины и откат по targetSeq)
    const trash = JSON.parse((await rpc(fullToken, { jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'list_trash' } })).json().result.content[0].text);
    expect((trash.notes as { path: string }[]).some((n) => n.path === 'Projects/Alpha/Design.md')).toBe(true);

    const restored = await rpc(fullToken, { jsonrpc: '2.0', id: 15, method: 'tools/call', params: { name: 'restore_note', arguments: { path: 'Projects/Alpha/Design.md' } } });
    expect(JSON.parse(restored.json().result.content[0].text).ok).toBe(true);

    const rolledBack = await rpc(fullToken, { jsonrpc: '2.0', id: 16, method: 'tools/call', params: { name: 'restore_note', arguments: { path: 'Projects/Alpha/Spec.md', targetSeq: v1Seq } } });
    expect(JSON.parse(rolledBack.json().result.content[0].text).ok).toBe(true);
    const specRead = JSON.parse((await rpc(fullToken, { jsonrpc: '2.0', id: 17, method: 'tools/call', params: { name: 'read_note', arguments: { path: 'Projects/Alpha/Spec.md' } } })).json().result.content[0].text);
    expect(specRead.content).toContain('Status: draft');
  });
});
