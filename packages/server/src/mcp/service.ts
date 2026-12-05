import { randomBytes, randomUUID } from 'node:crypto';
import {
  mcpPermissionsForScope,
  McpPermissionsSchema,
  mcpScopeFromPermissions,
  pathKey,
  type CreateMcpTokenReq,
  type CreateMcpTokenRes,
  type McpPermissions,
  type McpScope,
  type McpTokenInfo,
  type PatchMcpTokenReq,
} from '@sync-cmd/protocol';
import { isNotePath, noteTitle } from '@sync-cmd/publish';
import type { Kysely } from 'kysely';
import { AppError, tokenHash } from '../auth.js';
import type { ServerConfig } from '../config.js';
import type { McpTokensTable, Schema } from '../db/schema.js';
import type { EventHub } from '../hub.js';
import { commitPlainOps, writePlainFile } from '../plainWrite.js';
import type { ChunkStore } from '../storage/chunkStore.js';
import { extractTags, isMcpForbiddenPath, isWithinPrefix, normalizeMcpPath, normalizeMcpPrefix } from './guard.js';

const MAX_READ_BYTES = 10 * 1024 * 1024;

export interface McpAuthContext {
  tokenId: string;
  vaultId: string;
  name: string;
  scope: McpScope;
  permissions: McpPermissions;
  pathPrefix: string | null;
}

export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpCallResult {
  content: { type: 'text'; text: string }[];
  isError?: boolean;
}

const okText = (data: unknown): McpCallResult => ({
  content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }],
});

const errText = (message: string): McpCallResult => ({
  content: [{ type: 'text', text: message }],
  isError: true,
});

function parseRowPermissions(row: Pick<McpTokensTable, 'scope' | 'permissions'>): McpPermissions {
  if (row.permissions) {
    try {
      const parsed = McpPermissionsSchema.safeParse(JSON.parse(row.permissions));
      if (parsed.success) return parsed.data;
    } catch {
      // fallback to scope mapping
    }
  }
  if (row.scope === 'full') return mcpPermissionsForScope('full', true);
  if (row.scope === 'write') return mcpPermissionsForScope('write', true);
  return mcpPermissionsForScope('read', true);
}

function resolveRequestedPermissions(
  req: { scope?: McpScope; permissions?: McpPermissions },
  fallback?: McpPermissions,
): McpPermissions {
  if (req.permissions) return { ...req.permissions };
  if (req.scope === 'read' || req.scope === 'write' || req.scope === 'full') {
    return mcpPermissionsForScope(req.scope, false);
  }
  if (fallback) return fallback;
  return mcpPermissionsForScope('read', false);
}

function toTokenInfo(r: McpTokensTable): McpTokenInfo {
  const permissions = parseRowPermissions(r);
  return {
    id: r.id,
    name: r.name,
    scope: mcpScopeFromPermissions(permissions),
    permissions,
    pathPrefix: r.path_prefix,
    expiresAt: r.expires_at,
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
    revoked: r.revoked_at !== null,
  };
}

export class McpService {
  constructor(
    private readonly db: Kysely<Schema>,
    private readonly store: ChunkStore,
    private readonly hub: EventHub,
    private readonly config: ServerConfig,
    private readonly now: () => number,
    private readonly diskProbe?: () => Promise<{ free: number; total: number } | null>,
  ) {}

  // --- управление токенами (веб-панель) -------------------------------------------------

  async listTokens(vaultId: string): Promise<McpTokenInfo[]> {
    const rows = await this.db
      .selectFrom('mcp_tokens')
      .selectAll()
      .where('vault_id', '=', vaultId)
      .orderBy('created_at', 'desc')
      .execute();
    return rows.map(toTokenInfo);
  }

  async createToken(vaultId: string, req: CreateMcpTokenReq): Promise<CreateMcpTokenRes> {
    const vault = await this.db.selectFrom('vaults').select('e2ee').where('id', '=', vaultId).executeTakeFirst();
    if (!vault) throw new AppError(404, 'not-found', 'vault not found');
    if (vault.e2ee === 1) throw new AppError(409, 'e2ee', 'MCP is not available for encrypted vaults');

    let prefix: string | null = null;
    try {
      prefix = normalizeMcpPrefix(req.pathPrefix);
    } catch {
      throw new AppError(400, 'bad-request', 'invalid or hidden pathPrefix');
    }

    const permissions = resolveRequestedPermissions(req);
    const scope = mcpScopeFromPermissions(permissions);
    const rawToken = `smcp_${randomBytes(32).toString('base64url')}`;
    const row: McpTokensTable = {
      id: randomUUID(),
      vault_id: vaultId,
      name: req.name.trim(),
      token_hash: tokenHash(rawToken),
      scope,
      permissions: JSON.stringify(permissions),
      path_prefix: prefix,
      expires_at: req.expiresAt ?? null,
      created_at: this.now(),
      last_used_at: null,
      revoked_at: null,
    };
    await this.db.insertInto('mcp_tokens').values(row).execute();
    return { ...toTokenInfo(row), token: rawToken };
  }

  async updateToken(vaultId: string, id: string, req: PatchMcpTokenReq): Promise<McpTokenInfo> {
    const existing = await this.db
      .selectFrom('mcp_tokens')
      .selectAll()
      .where('vault_id', '=', vaultId)
      .where('id', '=', id)
      .executeTakeFirst();
    if (!existing) throw new AppError(404, 'not-found', 'mcp token not found');
    if (existing.revoked_at !== null) throw new AppError(409, 'revoked', 'cannot edit a revoked MCP token');

    const patch: Partial<McpTokensTable> = {};
    if (req.name !== undefined) patch.name = req.name.trim();
    if (req.pathPrefix !== undefined) {
      try {
        patch.path_prefix = normalizeMcpPrefix(req.pathPrefix);
      } catch {
        throw new AppError(400, 'bad-request', 'invalid or hidden pathPrefix');
      }
    }
    if (req.expiresAt !== undefined) patch.expires_at = req.expiresAt;
    if (req.permissions !== undefined || req.scope !== undefined) {
      const nextPerms = resolveRequestedPermissions(req, parseRowPermissions(existing));
      patch.permissions = JSON.stringify(nextPerms);
      patch.scope = mcpScopeFromPermissions(nextPerms);
    }

    await this.db.updateTable('mcp_tokens').set(patch).where('id', '=', id).where('vault_id', '=', vaultId).execute();
    const updated = await this.db
      .selectFrom('mcp_tokens')
      .selectAll()
      .where('vault_id', '=', vaultId)
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    return toTokenInfo(updated);
  }

  async revokeToken(vaultId: string, id: string): Promise<boolean> {
    const existing = await this.db
      .selectFrom('mcp_tokens')
      .select(['id', 'revoked_at'])
      .where('vault_id', '=', vaultId)
      .where('id', '=', id)
      .executeTakeFirst();
    if (!existing) throw new AppError(404, 'not-found', 'mcp token not found');
    if (existing.revoked_at !== null) return false;
    await this.db
      .updateTable('mcp_tokens')
      .set({ revoked_at: this.now() })
      .where('id', '=', id)
      .execute();
    return true;
  }

  async authenticate(rawToken: string): Promise<McpAuthContext> {
    const row = await this.db
      .selectFrom('mcp_tokens')
      .selectAll()
      .where('token_hash', '=', tokenHash(rawToken))
      .executeTakeFirst();
    if (!row || row.revoked_at !== null) throw new AppError(401, 'unauthorized', 'invalid or revoked token');
    if (row.expires_at !== null && this.now() >= row.expires_at) {
      throw new AppError(401, 'unauthorized', 'token expired');
    }
    const vault = await this.db.selectFrom('vaults').select('e2ee').where('id', '=', row.vault_id).executeTakeFirst();
    if (!vault) throw new AppError(401, 'unauthorized', 'vault not found');
    if (vault.e2ee === 1) throw new AppError(403, 'e2ee', 'MCP is disabled for E2EE vaults');

    await this.db.updateTable('mcp_tokens').set({ last_used_at: this.now() }).where('id', '=', row.id).execute();
    const permissions = parseRowPermissions(row);
    return {
      tokenId: row.id,
      vaultId: row.vault_id,
      name: row.name,
      scope: mcpScopeFromPermissions(permissions),
      permissions,
      pathPrefix: row.path_prefix,
    };
  }

  // --- инструменты MCP -------------------------------------------------------------------

  listTools(permissions: McpPermissions): McpToolDef[] {
    const tools: McpToolDef[] = [];

    if (permissions.read) {
      tools.push(
        {
          name: 'list_notes',
          description: 'Список Markdown-заметок в хранилище (скрытые системные папки всегда заблокированы).',
          inputSchema: {
            type: 'object',
            properties: {
              prefix: { type: 'string', description: 'Необязательный фильтр папки' },
              limit: { type: 'number', description: 'Максимум заметок (до 500)' },
            },
          },
        },
        {
          name: 'list_folders',
          description: 'Список папок с заметками в хранилище.',
          inputSchema: {
            type: 'object',
            properties: {
              prefix: { type: 'string', description: 'Необязательный фильтр папки' },
            },
          },
        },
        {
          name: 'search_notes',
          description: 'Полнотекстовый поиск по именам, содержимому и тегам заметок.',
          inputSchema: {
            type: 'object',
            properties: {
              query: { type: 'string', description: 'Поисковый запрос (опционально, если задан tag)' },
              tag: { type: 'string', description: 'Необязательный фильтр по тегу (без #)' },
              prefix: { type: 'string', description: 'Необязательный фильтр папки' },
              limit: { type: 'number', description: 'Максимум результатов (до 50)' },
            },
          },
        },
        {
          name: 'read_note',
          description: 'Прочитать содержимое Markdown-заметки, её теги и seq.',
          inputSchema: {
            type: 'object',
            properties: { path: { type: 'string', description: 'Путь к заметке, например Notes/Plan.md' } },
            required: ['path'],
          },
        },
        {
          name: 'list_tags',
          description: 'Собрать все теги (#tag и YAML tags) с количеством заметок.',
          inputSchema: {
            type: 'object',
            properties: { prefix: { type: 'string', description: 'Необязательный фильтр папки' } },
          },
        },
        {
          name: 'note_history',
          description: 'Показать историю версий заметки (seq, операция, время, размер).',
          inputSchema: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Путь к заметке с .md' },
              limit: { type: 'number', description: 'Максимум записей (по умолчанию 20, до 100)' },
            },
            required: ['path'],
          },
        },
        {
          name: 'list_trash',
          description: 'Список удалённых Markdown-заметок, доступных в корзине.',
          inputSchema: {
            type: 'object',
            properties: {
              prefix: { type: 'string', description: 'Необязательный фильтр папки' },
              limit: { type: 'number', description: 'Максимум результатов (до 200)' },
            },
          },
        },
      );
    }

    if (permissions.create) {
      tools.push(
        {
          name: 'create_note',
          description: 'Создать новую Markdown-заметку (перезапись существующей требует также права edit).',
          inputSchema: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Путь к заметке с .md' },
              content: { type: 'string', description: 'Текст заметки в Markdown' },
              overwrite: { type: 'boolean', description: 'Перезаписать, если уже существует' },
            },
            required: ['path', 'content'],
          },
        },
        {
          name: 'create_folder',
          description: 'Создать папку в хранилище.',
          inputSchema: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Путь к папке, например Projects/Alpha' },
            },
            required: ['path'],
          },
        },
      );
    }

    if (permissions.edit) {
      tools.push(
        {
          name: 'update_note',
          description: 'Перезаписать существующую Markdown-заметку целиком.',
          inputSchema: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Путь к заметке с .md' },
              content: { type: 'string', description: 'Новое содержимое' },
              expectedSeq: { type: 'number', description: 'Ожидаемый seq для защиты от перезаписи' },
            },
            required: ['path', 'content'],
          },
        },
        {
          name: 'patch_note',
          description: 'Точечно заменить фрагмент текста в существующей заметке.',
          inputSchema: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Путь к заметке с .md' },
              oldText: { type: 'string', description: 'Точный фрагмент для замены' },
              newText: { type: 'string', description: 'Новый текст' },
              replaceAll: { type: 'boolean', description: 'Заменить все вхождения вместо проверки на единственность' },
              expectedSeq: { type: 'number', description: 'Ожидаемый seq для защиты от конфликта' },
            },
            required: ['path', 'oldText', 'newText'],
          },
        },
        {
          name: 'restore_note',
          description: 'Восстановить заметку из корзины или откатить к указанному seq из истории.',
          inputSchema: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Путь к заметке с .md' },
              targetSeq: { type: 'number', description: 'Необязательный seq версии для отката' },
            },
            required: ['path'],
          },
        },
      );
    }

    if (permissions.create || permissions.edit) {
      tools.push({
        name: 'append_to_note',
        description: 'Добавить текст в конец заметки или под указанный заголовок (# Heading).',
        inputSchema: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Путь к заметке с .md' },
            text: { type: 'string', description: 'Добавляемый фрагмент' },
            createIfMissing: { type: 'boolean', description: 'Создать заметку, если её ещё нет' },
            heading: { type: 'string', description: 'Необязательный заголовок, после которого вставить текст' },
          },
          required: ['path', 'text'],
        },
      });
    }

    if (permissions.move) {
      tools.push({
        name: 'move_note',
        description: 'Переместить или переименовать Markdown-заметку внутри доступного пространства.',
        inputSchema: {
          type: 'object',
          properties: {
            fromPath: { type: 'string', description: 'Текущий путь заметки с .md' },
            toPath: { type: 'string', description: 'Новый путь заметки с .md' },
            expectedSeq: { type: 'number', description: 'Ожидаемый seq исходной заметки' },
          },
          required: ['fromPath', 'toPath'],
        },
      });
    }

    if (permissions.delete) {
      tools.push({
        name: 'delete_note',
        description: 'Удалить Markdown-заметку (перемещается в корзину сервера и синхронизируется с устройствами).',
        inputSchema: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Путь к заметке с .md' },
            expectedSeq: { type: 'number', description: 'Ожидаемый seq для защиты от удаления чужих правок' },
          },
          required: ['path'],
        },
      });
    }

    return tools;
  }

  async callTool(auth: McpAuthContext, name: string, args: Record<string, unknown>): Promise<McpCallResult> {
    try {
      switch (name) {
        case 'list_notes':
          if (!auth.permissions.read) return errText('read permission required for this tool');
          return await this.toolListNotes(auth, args);
        case 'list_folders':
          if (!auth.permissions.read) return errText('read permission required for this tool');
          return await this.toolListFolders(auth, args);
        case 'search_notes':
          if (!auth.permissions.read) return errText('read permission required for this tool');
          return await this.toolSearchNotes(auth, args);
        case 'read_note':
          if (!auth.permissions.read) return errText('read permission required for this tool');
          return await this.toolReadNote(auth, args);
        case 'list_tags':
          if (!auth.permissions.read) return errText('read permission required for this tool');
          return await this.toolListTags(auth, args);
        case 'note_history':
          if (!auth.permissions.read) return errText('read permission required for this tool');
          return await this.toolNoteHistory(auth, args);
        case 'list_trash':
          if (!auth.permissions.read) return errText('read permission required for this tool');
          return await this.toolListTrash(auth, args);
        case 'create_note':
          if (!auth.permissions.create) return errText('create permission required for this tool');
          return await this.toolCreateNote(auth, args);
        case 'create_folder':
          if (!auth.permissions.create) return errText('create permission required for this tool');
          return await this.toolCreateFolder(auth, args);
        case 'update_note':
          if (!auth.permissions.edit) return errText('edit permission required for this tool');
          return await this.toolUpdateNote(auth, args);
        case 'patch_note':
          if (!auth.permissions.edit) return errText('edit permission required for this tool');
          return await this.toolPatchNote(auth, args);
        case 'restore_note':
          if (!auth.permissions.edit) return errText('edit permission required for this tool');
          return await this.toolRestoreNote(auth, args);
        case 'append_to_note':
          if (!auth.permissions.create && !auth.permissions.edit) return errText('create or edit permission required for this tool');
          return await this.toolAppendToNote(auth, args);
        case 'move_note':
          if (!auth.permissions.move) return errText('move permission required for this tool');
          return await this.toolMoveNote(auth, args);
        case 'delete_note':
          if (!auth.permissions.delete) return errText('delete permission required for this tool');
          return await this.toolDeleteNote(auth, args);
        default:
          return errText(`unknown tool: ${name}`);
      }
    } catch (e) {
      return errText((e as Error).message);
    }
  }

  private resolveFilterPrefix(auth: McpAuthContext, rawPrefix: unknown): string | null {
    if (typeof rawPrefix !== 'string' || !rawPrefix.trim()) return null;
    const p = normalizeMcpPrefix(rawPrefix);
    if (p && !isWithinPrefix(p, auth.pathPrefix)) throw new Error('prefix outside token scope');
    return p;
  }

  private async liveNotes(auth: McpAuthContext, rawPrefix?: unknown) {
    const filterPrefix = this.resolveFilterPrefix(auth, rawPrefix);
    const rows = await this.db
      .selectFrom('entries')
      .select(['path', 'hash', 'size', 'mtime', 'seq'])
      .where('vault_id', '=', auth.vaultId)
      .where('deleted', '=', 0)
      .where('kind', '=', 'file')
      .orderBy('path')
      .execute();
    return rows.filter(
      (r) =>
        isNotePath(r.path) &&
        !isMcpForbiddenPath(r.path) &&
        isWithinPrefix(r.path, auth.pathPrefix) &&
        isWithinPrefix(r.path, filterPrefix),
    );
  }

  private async toolListNotes(auth: McpAuthContext, args: Record<string, unknown>): Promise<McpCallResult> {
    const limit = Math.min(500, Math.max(1, typeof args.limit === 'number' ? Math.floor(args.limit) : 100));
    const notes = await this.liveNotes(auth, args.prefix);
    return okText({
      total: notes.length,
      notes: notes.slice(0, limit).map((n) => ({ path: n.path, size: n.size, mtime: n.mtime, seq: n.seq })),
    });
  }

  private async toolListFolders(auth: McpAuthContext, args: Record<string, unknown>): Promise<McpCallResult> {
    const filterPrefix = this.resolveFilterPrefix(auth, args.prefix);
    const [notes, dirs] = await Promise.all([
      this.liveNotes(auth, args.prefix),
      this.db
        .selectFrom('entries')
        .select('path')
        .where('vault_id', '=', auth.vaultId)
        .where('deleted', '=', 0)
        .where('kind', '=', 'dir')
        .execute(),
    ]);

    const counts = new Map<string, number>();
    const addFolder = (dirPath: string, addNote: number) => {
      if (!dirPath || isMcpForbiddenPath(dirPath)) return;
      if (!isWithinPrefix(dirPath, auth.pathPrefix) || !isWithinPrefix(dirPath, filterPrefix)) return;
      counts.set(dirPath, (counts.get(dirPath) ?? 0) + addNote);
    };

    for (const d of dirs) addFolder(d.path, 0);
    for (const n of notes) {
      const parts = n.path.split('/');
      for (let i = 1; i < parts.length; i++) {
        addFolder(parts.slice(0, i).join('/'), 1);
      }
    }
    const folders = [...counts.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([path, noteCount]) => ({ path, noteCount }));
    return okText({ folders });
  }

  private async toolSearchNotes(auth: McpAuthContext, args: Record<string, unknown>): Promise<McpCallResult> {
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    const rawTag = typeof args.tag === 'string' ? args.tag.trim().replace(/^#/, '').toLowerCase() : '';
    if (!query && !rawTag) return errText('query or tag is required');
    const qLower = query.toLowerCase();
    const limit = Math.min(50, Math.max(1, typeof args.limit === 'number' ? Math.floor(args.limit) : 20));
    const notes = await this.liveNotes(auth, args.prefix);

    const hits: { path: string; title: string; snippet: string; tags: string[]; seq: number }[] = [];
    for (const n of notes) {
      if (hits.length >= limit) break;
      if (!n.hash || n.size > MAX_READ_BYTES) continue;
      const text = await this.readTextBlob(auth.vaultId, n.hash);
      const tags = extractTags(text);
      if (rawTag && !tags.some((t) => t.toLowerCase() === rawTag || t.toLowerCase().startsWith(`${rawTag}/`))) continue;
      const idx = qLower ? text.toLowerCase().indexOf(qLower) : 0;
      const pathMatch = qLower ? n.path.toLowerCase().includes(qLower) : true;
      if (qLower && idx < 0 && !pathMatch) continue;
      const start = Math.max(0, (idx >= 0 ? idx : 0) - 60);
      const end = Math.min(text.length, (idx >= 0 ? idx : 0) + Math.max(query.length, 40) + 100);
      const snippet = text.slice(start, end).replace(/\s+/g, ' ').trim();
      hits.push({ path: n.path, title: noteTitle(n.path), snippet, tags, seq: n.seq });
    }
    return okText({ query: query || null, tag: rawTag || null, hits });
  }

  private async toolReadNote(auth: McpAuthContext, args: Record<string, unknown>): Promise<McpCallResult> {
    const raw = typeof args.path === 'string' ? args.path : '';
    const path = this.checkNoteTarget(auth, raw);
    const row = await this.db
      .selectFrom('entries')
      .selectAll()
      .where('vault_id', '=', auth.vaultId)
      .where('path_key', '=', pathKey(path))
      .executeTakeFirst();
    if (!row || row.deleted === 1 || row.kind !== 'file' || !row.hash) {
      return errText(`note not found: ${path}`);
    }
    if (row.size > MAX_READ_BYTES) return errText(`note too large (${row.size} bytes)`);
    const content = await this.readTextBlob(auth.vaultId, row.hash);
    return okText({ path: row.path, seq: row.seq, mtime: row.mtime, size: row.size, tags: extractTags(content), content });
  }

  private async toolListTags(auth: McpAuthContext, args: Record<string, unknown>): Promise<McpCallResult> {
    const notes = await this.liveNotes(auth, args.prefix);
    const counts = new Map<string, number>();
    for (const n of notes) {
      if (!n.hash || n.size > MAX_READ_BYTES) continue;
      const text = await this.readTextBlob(auth.vaultId, n.hash);
      for (const tag of extractTags(text)) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
    const tags = [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([tag, count]) => ({ tag, count }));
    return okText({ tags });
  }

  private async toolNoteHistory(auth: McpAuthContext, args: Record<string, unknown>): Promise<McpCallResult> {
    const path = this.checkNoteTarget(auth, typeof args.path === 'string' ? args.path : '');
    const limit = Math.min(100, Math.max(1, typeof args.limit === 'number' ? Math.floor(args.limit) : 20));
    const entry = await this.db
      .selectFrom('entries')
      .select(['path'])
      .where('vault_id', '=', auth.vaultId)
      .where('path_key', '=', pathKey(path))
      .executeTakeFirst();
    const lookupPath = entry?.path ?? path;
    const versions = await this.db
      .selectFrom('oplog')
      .select(['seq', 'op', 'path', 'from_path', 'size', 'mtime', 'device_id', 'ts', 'hash'])
      .where('vault_id', '=', auth.vaultId)
      .where('path', '=', lookupPath)
      .orderBy('seq', 'desc')
      .limit(limit)
      .execute();
    return okText({
      path: lookupPath,
      versions: versions.map((v) => ({
        seq: v.seq,
        op: v.op,
        fromPath: v.from_path,
        size: v.size,
        mtime: v.mtime,
        ts: v.ts,
        actor: v.device_id,
        restorable: v.op !== 'delete' && v.hash !== null,
      })),
    });
  }

  private async toolListTrash(auth: McpAuthContext, args: Record<string, unknown>): Promise<McpCallResult> {
    const filterPrefix = this.resolveFilterPrefix(auth, args.prefix);
    const limit = Math.min(200, Math.max(1, typeof args.limit === 'number' ? Math.floor(args.limit) : 100));
    const rows = await this.db
      .selectFrom('entries')
      .select(['path', 'size', 'ts', 'seq'])
      .where('vault_id', '=', auth.vaultId)
      .where('deleted', '=', 1)
      .where('kind', '=', 'file')
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('oplog')
              .select('oplog.seq')
              .whereRef('oplog.vault_id', '=', 'entries.vault_id')
              .whereRef('oplog.seq', '=', 'entries.seq')
              .where('oplog.op', '=', 'rename')
              .whereRef('oplog.from_path', '=', 'entries.path'),
          ),
        ),
      )
      .orderBy('ts', 'desc')
      .execute();
    const filtered = rows.filter(
      (r) =>
        isNotePath(r.path) &&
        !isMcpForbiddenPath(r.path) &&
        isWithinPrefix(r.path, auth.pathPrefix) &&
        isWithinPrefix(r.path, filterPrefix),
    );
    return okText({
      total: filtered.length,
      notes: filtered.slice(0, limit).map((n) => ({ path: n.path, size: n.size, deletedAt: n.ts, seq: n.seq })),
    });
  }

  private async toolCreateNote(auth: McpAuthContext, args: Record<string, unknown>): Promise<McpCallResult> {
    const path = this.checkNoteTarget(auth, typeof args.path === 'string' ? args.path : '');
    if (typeof args.content !== 'string') return errText('content must be a string');
    const overwrite = args.overwrite === true;

    const existing = await this.db
      .selectFrom('entries')
      .select(['path', 'deleted', 'seq', 'kind'])
      .where('vault_id', '=', auth.vaultId)
      .where('path_key', '=', pathKey(path))
      .executeTakeFirst();

    if (existing && existing.deleted === 0) {
      if (!overwrite) return errText(`note already exists: ${existing.path}`);
      if (!auth.permissions.edit) return errText('edit permission required to overwrite an existing note');
      if (existing.kind !== 'file') return errText(`path is a folder: ${existing.path}`);
    }
    const targetPath = existing && existing.deleted === 0 ? existing.path : path;
    const prevSeq = existing && existing.path === targetPath ? existing.seq : null;
    const seq = await this.writeNote(auth, targetPath, args.content, prevSeq);
    return okText({ ok: true, path: targetPath, seq });
  }

  private async toolCreateFolder(auth: McpAuthContext, args: Record<string, unknown>): Promise<McpCallResult> {
    const raw = typeof args.path === 'string' ? args.path : '';
    let folderPath: string | null = null;
    try {
      folderPath = normalizeMcpPrefix(raw);
    } catch {
      return errText('forbidden or invalid folder path');
    }
    if (!folderPath) return errText('folder path is required');
    if (!isWithinPrefix(folderPath, auth.pathPrefix)) return errText('path is outside token prefix');

    const existing = await this.db
      .selectFrom('entries')
      .select(['path', 'deleted', 'seq', 'kind'])
      .where('vault_id', '=', auth.vaultId)
      .where('path_key', '=', pathKey(folderPath))
      .executeTakeFirst();
    if (existing && existing.deleted === 0) {
      if (existing.kind !== 'dir') return errText(`a file already exists at ${existing.path}`);
      return okText({ ok: true, path: existing.path, seq: existing.seq, existed: true });
    }
    const prevSeq = existing && existing.path === folderPath ? existing.seq : null;
    const out = await commitPlainOps(
      { db: this.db, store: this.store, hub: this.hub, config: this.config, now: this.now, diskProbe: this.diskProbe },
      {
        vaultId: auth.vaultId,
        actorId: `mcp:${auth.name}`,
        ops: [{ op: 'put', path: folderPath, kind: 'dir', hash: null, size: 0, mtime: this.now(), prevSeq }],
      },
    );
    const res = out.results[0]!;
    if (!('seq' in res)) return errText(`create_folder failed: ${res.status}`);
    return okText({ ok: true, path: folderPath, seq: res.seq });
  }

  private async toolUpdateNote(auth: McpAuthContext, args: Record<string, unknown>): Promise<McpCallResult> {
    const path = this.checkNoteTarget(auth, typeof args.path === 'string' ? args.path : '');
    if (typeof args.content !== 'string') return errText('content must be a string');
    const existing = await this.db
      .selectFrom('entries')
      .select(['path', 'deleted', 'seq', 'kind'])
      .where('vault_id', '=', auth.vaultId)
      .where('path_key', '=', pathKey(path))
      .executeTakeFirst();
    if (!existing || existing.deleted === 1 || existing.kind !== 'file') return errText(`note not found: ${path}`);
    if (typeof args.expectedSeq === 'number' && args.expectedSeq !== existing.seq) {
      return errText(`conflict: expected seq ${args.expectedSeq}, current seq is ${existing.seq}`);
    }
    const seq = await this.writeNote(auth, existing.path, args.content, existing.seq);
    return okText({ ok: true, path: existing.path, seq });
  }

  private async toolPatchNote(auth: McpAuthContext, args: Record<string, unknown>): Promise<McpCallResult> {
    const path = this.checkNoteTarget(auth, typeof args.path === 'string' ? args.path : '');
    if (typeof args.oldText !== 'string' || !args.oldText) return errText('oldText must be a non-empty string');
    if (typeof args.newText !== 'string') return errText('newText must be a string');
    const replaceAll = args.replaceAll === true;

    const existing = await this.db
      .selectFrom('entries')
      .select(['path', 'deleted', 'seq', 'kind', 'hash', 'size'])
      .where('vault_id', '=', auth.vaultId)
      .where('path_key', '=', pathKey(path))
      .executeTakeFirst();
    if (!existing || existing.deleted === 1 || existing.kind !== 'file' || !existing.hash) {
      return errText(`note not found: ${path}`);
    }
    if (typeof args.expectedSeq === 'number' && args.expectedSeq !== existing.seq) {
      return errText(`conflict: expected seq ${args.expectedSeq}, current seq is ${existing.seq}`);
    }
    if (existing.size > MAX_READ_BYTES) return errText(`note too large (${existing.size} bytes)`);

    const current = await this.readTextBlob(auth.vaultId, existing.hash);
    const parts = current.split(args.oldText);
    const occurrences = parts.length - 1;
    if (occurrences === 0) return errText('oldText not found in note');
    if (!replaceAll && occurrences > 1) {
      return errText(`oldText matched ${occurrences} times; provide more context or set replaceAll=true`);
    }
    const nextContent = replaceAll ? parts.join(args.newText) : current.replace(args.oldText, args.newText);
    const seq = await this.writeNote(auth, existing.path, nextContent, existing.seq);
    return okText({ ok: true, path: existing.path, seq, replacements: replaceAll ? occurrences : 1 });
  }

  private async toolRestoreNote(auth: McpAuthContext, args: Record<string, unknown>): Promise<McpCallResult> {
    const path = this.checkNoteTarget(auth, typeof args.path === 'string' ? args.path : '');
    const targetSeq = typeof args.targetSeq === 'number' ? Math.floor(args.targetSeq) : null;

    const existing = await this.db
      .selectFrom('entries')
      .select(['path', 'deleted', 'seq', 'kind'])
      .where('vault_id', '=', auth.vaultId)
      .where('path_key', '=', pathKey(path))
      .executeTakeFirst();
    const targetPath = existing?.path ?? path;

    let histQuery = this.db
      .selectFrom('oplog')
      .select(['seq', 'op', 'hash', 'size'])
      .where('vault_id', '=', auth.vaultId)
      .where('path', '=', targetPath);
    histQuery = targetSeq !== null
      ? histQuery.where('seq', '=', targetSeq)
      : histQuery.where('op', '!=', 'delete').where('hash', 'is not', null).orderBy('seq', 'desc');
    const ver = await histQuery.limit(1).executeTakeFirst();
    if (!ver || ver.op === 'delete' || !ver.hash) {
      return errText(targetSeq !== null ? `restorable version seq ${targetSeq} not found for ${targetPath}` : `no restorable version found for ${targetPath}`);
    }

    const blob = await this.db
      .selectFrom('blobs')
      .select('hash')
      .where('vault_id', '=', auth.vaultId)
      .where('hash', '=', ver.hash)
      .executeTakeFirst();
    if (!blob) return errText('note content is no longer retained on server');

    const prevSeq = existing ? existing.seq : null;
    const out = await commitPlainOps(
      { db: this.db, store: this.store, hub: this.hub, config: this.config, now: this.now, diskProbe: this.diskProbe },
      {
        vaultId: auth.vaultId,
        actorId: `mcp:${auth.name}`,
        ops: [{
          op: 'put',
          path: targetPath,
          kind: 'file',
          hash: ver.hash,
          size: ver.size,
          mtime: this.now(),
          prevSeq,
          text: true,
        }],
      },
    );
    const res = out.results[0]!;
    if (!('seq' in res)) return errText(`restore failed: ${res.status}`);
    return okText({ ok: true, path: targetPath, restoredFromSeq: ver.seq, seq: res.seq });
  }

  private async toolAppendToNote(auth: McpAuthContext, args: Record<string, unknown>): Promise<McpCallResult> {
    const path = this.checkNoteTarget(auth, typeof args.path === 'string' ? args.path : '');
    if (typeof args.text !== 'string') return errText('text must be a string');
    const createIfMissing = args.createIfMissing !== false;
    const heading = typeof args.heading === 'string' && args.heading.trim() ? args.heading.trim() : null;

    const existing = await this.db
      .selectFrom('entries')
      .select(['path', 'deleted', 'seq', 'kind', 'hash', 'size'])
      .where('vault_id', '=', auth.vaultId)
      .where('path_key', '=', pathKey(path))
      .executeTakeFirst();

    let nextContent: string;
    let targetPath = path;
    let prevSeq: number | null = existing && existing.path === targetPath ? existing.seq : null;

    if (!existing || existing.deleted === 1) {
      if (!createIfMissing) return errText(`note not found: ${path}`);
      if (!auth.permissions.create) return errText('create permission required to create a missing note');
      nextContent = heading ? `# ${heading.replace(/^#+\s*/, '')}\n\n${args.text}` : args.text;
    } else {
      if (!auth.permissions.edit) return errText('edit permission required to modify an existing note');
      if (existing.kind !== 'file' || !existing.hash) return errText(`not a readable file: ${existing.path}`);
      if (existing.size > MAX_READ_BYTES) return errText(`note too large (${existing.size} bytes)`);
      targetPath = existing.path;
      prevSeq = existing.seq;
      const current = await this.readTextBlob(auth.vaultId, existing.hash);
      nextContent = insertIntoMarkdown(current, args.text, heading);
    }
    const seq = await this.writeNote(auth, targetPath, nextContent, prevSeq);
    return okText({ ok: true, path: targetPath, seq });
  }

  private async toolMoveNote(auth: McpAuthContext, args: Record<string, unknown>): Promise<McpCallResult> {
    const fromRaw = typeof args.fromPath === 'string' ? args.fromPath : '';
    const toRaw = typeof args.toPath === 'string' ? args.toPath : '';
    const fromPath = this.checkNoteTarget(auth, fromRaw);
    const toPath = this.checkNoteTarget(auth, toRaw);

    const existing = await this.db
      .selectFrom('entries')
      .select(['path', 'deleted', 'seq', 'kind', 'hash', 'size'])
      .where('vault_id', '=', auth.vaultId)
      .where('path_key', '=', pathKey(fromPath))
      .executeTakeFirst();
    if (!existing || existing.deleted === 1 || existing.kind !== 'file' || !existing.hash) {
      return errText(`note not found: ${fromPath}`);
    }
    if (existing.path === toPath) return errText('source and destination paths are identical');
    if (typeof args.expectedSeq === 'number' && args.expectedSeq !== existing.seq) {
      return errText(`conflict: expected seq ${args.expectedSeq}, current seq is ${existing.seq}`);
    }

    if (pathKey(existing.path) !== pathKey(toPath)) {
      const dest = await this.db
        .selectFrom('entries')
        .select(['path', 'deleted'])
        .where('vault_id', '=', auth.vaultId)
        .where('path_key', '=', pathKey(toPath))
        .executeTakeFirst();
      if (dest && dest.deleted === 0) return errText(`destination already exists: ${dest.path}`);
    }

    const out = await commitPlainOps(
      { db: this.db, store: this.store, hub: this.hub, config: this.config, now: this.now, diskProbe: this.diskProbe },
      {
        vaultId: auth.vaultId,
        actorId: `mcp:${auth.name}`,
        ops: [{
          op: 'rename',
          fromPath: existing.path,
          path: toPath,
          kind: 'file',
          hash: existing.hash,
          size: existing.size,
          mtime: this.now(),
          prevSeq: existing.seq,
          text: true,
        }],
      },
    );
    const res = out.results[0]!;
    if (!('seq' in res)) return errText(`move failed: ${res.status}`);
    return okText({ ok: true, fromPath: existing.path, toPath, seq: res.seq });
  }

  private async toolDeleteNote(auth: McpAuthContext, args: Record<string, unknown>): Promise<McpCallResult> {
    const path = this.checkNoteTarget(auth, typeof args.path === 'string' ? args.path : '');
    const existing = await this.db
      .selectFrom('entries')
      .select(['path', 'deleted', 'seq', 'kind'])
      .where('vault_id', '=', auth.vaultId)
      .where('path_key', '=', pathKey(path))
      .executeTakeFirst();
    if (!existing || existing.deleted === 1 || existing.kind !== 'file') {
      return errText(`note not found: ${path}`);
    }
    if (typeof args.expectedSeq === 'number' && args.expectedSeq !== existing.seq) {
      return errText(`conflict: expected seq ${args.expectedSeq}, current seq is ${existing.seq}`);
    }

    const out = await commitPlainOps(
      { db: this.db, store: this.store, hub: this.hub, config: this.config, now: this.now, diskProbe: this.diskProbe },
      {
        vaultId: auth.vaultId,
        actorId: `mcp:${auth.name}`,
        ops: [{ op: 'delete', path: existing.path, prevSeq: existing.seq }],
      },
    );
    const res = out.results[0]!;
    if (!('seq' in res)) return errText(`delete failed: ${res.status}`);
    return okText({ ok: true, path: existing.path, seq: res.seq, recoverableInTrash: true });
  }

  private checkNoteTarget(auth: McpAuthContext, rawPath: string): string {
    const norm = normalizeMcpPath(rawPath);
    if (!norm) throw new Error('forbidden or invalid path');
    if (!isNotePath(norm)) throw new Error('only .md notes are allowed');
    if (!isWithinPrefix(norm, auth.pathPrefix)) throw new Error('path is outside token prefix');
    return norm;
  }

  private async readTextBlob(vaultId: string, blobHash: string): Promise<string> {
    const chunkRows = await this.db
      .selectFrom('blob_chunks')
      .select('chunk_hash')
      .where('vault_id', '=', vaultId)
      .where('blob_hash', '=', blobHash)
      .orderBy('idx')
      .execute();
    const parts: Uint8Array[] = [];
    for (const row of chunkRows) {
      const c = await this.store.get(vaultId, row.chunk_hash);
      if (!c) throw new Error('chunk missing');
      parts.push(c);
    }
    return Buffer.concat(parts).toString('utf8');
  }

  private async writeNote(auth: McpAuthContext, path: string, content: string, prevSeq: number | null): Promise<number> {
    return writePlainFile(
      { db: this.db, store: this.store, hub: this.hub, config: this.config, now: this.now, diskProbe: this.diskProbe },
      { vaultId: auth.vaultId, path, data: content, prevSeq, actorId: `mcp:${auth.name}`, text: true },
    );
  }
}

function insertIntoMarkdown(current: string, text: string, heading: string | null): string {
  if (!heading) {
    if (!current) return text;
    return current.endsWith('\n') ? `${current}${text}` : `${current}\n${text}`;
  }
  const target = heading.replace(/^#+\s*/, '').trim().toLowerCase();
  const lines = current.split('\n');
  let hIdx = -1;
  let hLevel = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = /^(#{1,6})\s+(.+?)\s*$/.exec(lines[i]!);
    if (m && m[2]!.trim().toLowerCase() === target) {
      hIdx = i;
      hLevel = m[1]!.length;
      break;
    }
  }
  if (hIdx < 0) {
    const sep = current && !current.endsWith('\n') ? '\n\n' : current ? '\n' : '';
    return `${current}${sep}## ${heading.replace(/^#+\s*/, '')}\n\n${text}`;
  }
  let insertAt = lines.length;
  for (let j = hIdx + 1; j < lines.length; j++) {
    const m = /^(#{1,6})\s+/.exec(lines[j]!);
    if (m && m[1]!.length <= hLevel) {
      insertAt = j;
      break;
    }
  }
  const before = lines.slice(0, insertAt);
  const after = lines.slice(insertAt);
  if (before.length > 0 && before[before.length - 1] !== '') before.push(text);
  else if (before.length > 0) before.splice(before.length - 1, 0, text);
  return [...before, ...after].join('\n');
}
