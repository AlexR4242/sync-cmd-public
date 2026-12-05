import { describe, expect, it } from 'vitest';
import {
  BlobCheckReqSchema,
  ChangesResSchema,
  CommitOpSchema,
  CommitReqSchema,
  CommitResSchema,
  CreateMcpTokenReqSchema,
  CreatePublicationReqSchema,
  EntryStateSchema,
  LoginReqSchema,
  PairReqSchema,
  PatchMcpTokenReqSchema,
  PatchPublicationReqSchema,
  PublicationListResSchema,
  SnapshotResSchema,
  StatusResSchema,
  mcpPermissionsForScope,
  mcpScopeFromPermissions,
} from './api.js';

const HASH = 'a'.repeat(64);

describe('CommitOpSchema', () => {
  it('принимает put файла с хешем', () => {
    const r = CommitOpSchema.safeParse({ op: 'put', path: 'a.md', kind: 'file', hash: HASH, size: 3, mtime: 1, prevSeq: null });
    expect(r.success).toBe(true);
  });
  it('отвергает put файла без хеша', () => {
    const r = CommitOpSchema.safeParse({ op: 'put', path: 'a.md', kind: 'file', hash: null, size: 3, mtime: 1, prevSeq: null });
    expect(r.success).toBe(false);
  });
  it('принимает put папки с hash null и size 0', () => {
    const r = CommitOpSchema.safeParse({ op: 'put', path: 'dir', kind: 'dir', hash: null, size: 0, mtime: 1, prevSeq: null });
    expect(r.success).toBe(true);
  });
  it('отвергает хеш не из 64 hex-символов', () => {
    const r = CommitOpSchema.safeParse({ op: 'put', path: 'a.md', kind: 'file', hash: 'xyz', size: 3, mtime: 1, prevSeq: null });
    expect(r.success).toBe(false);
  });
  it('принимает delete и rename', () => {
    expect(CommitOpSchema.safeParse({ op: 'delete', path: 'a.md', prevSeq: 5 }).success).toBe(true);
    expect(
      CommitOpSchema.safeParse({ op: 'rename', fromPath: 'a.md', path: 'b.md', kind: 'file', hash: HASH, size: 3, mtime: 1, prevSeq: 5 }).success,
    ).toBe(true);
  });
});

describe('схемы запросов и ответов', () => {
  it('LoginReq', () => {
    expect(LoginReqSchema.safeParse({ login: 'admin', password: 'x' }).success).toBe(true);
    expect(LoginReqSchema.safeParse({ login: 'admin' }).success).toBe(false);
  });
  it('PairReq отвергает неизвестную платформу', () => {
    expect(PairReqSchema.safeParse({ code: 'ABCD2345', deviceName: 'PC', platform: 'windows' }).success).toBe(true);
    expect(PairReqSchema.safeParse({ code: 'ABCD2345', deviceName: 'PC', platform: 'symbian' }).success).toBe(false);
  });
  it('CommitReq', () => {
    expect(CommitReqSchema.safeParse({ baseSeq: 0, ops: [{ op: 'delete', path: 'a', prevSeq: 1 }] }).success).toBe(true);
  });
  it('CommitRes с ошибкой и сервером', () => {
    const entry = { path: 'a.md', kind: 'file', hash: HASH, size: 1, mtime: 1, deleted: false, seq: 3, deviceId: 'd', ts: 1 };
    expect(EntryStateSchema.safeParse(entry).success).toBe(true);
    const r = CommitResSchema.safeParse({ headSeq: 3, results: [{ path: 'a.md', status: 'conflict', server: entry }, { path: 'b.md', seq: 4 }] });
    expect(r.success).toBe(true);
  });
  it('ChangesRes и SnapshotRes', () => {
    const op = { seq: 1, op: 'put', path: 'a.md', fromPath: null, kind: 'file', hash: HASH, size: 1, mtime: 1, prevSeq: null, deviceId: 'd', ts: 1 };
    expect(ChangesResSchema.safeParse({ ops: [op], headSeq: 1, more: false }).success).toBe(true);
    expect(SnapshotResSchema.safeParse({ entries: [], headSeq: 0, cursor: null }).success).toBe(true);
  });
  it('BlobCheckReq', () => {
    expect(BlobCheckReqSchema.safeParse({ blobs: [{ hash: HASH, size: 1, chunks: [HASH] }] }).success).toBe(true);
  });
  it('StatusRes', () => {
    const r = StatusResSchema.safeParse({
      dataBytes: 1, quotaBytes: 2, freeDiskBytes: 3, level: 'ok', warnings: [],
      retention: { textDays: 90, binaryVersions: 2, binaryDays: 14, trashDays: 30 },
    });
    expect(r.success).toBe(true);
  });
});

describe('публикация', () => {
  it('создание: вид, путь, пароль от 6 символов', () => {
    expect(CreatePublicationReqSchema.safeParse({ kind: 'folder', path: 'Работа' }).success).toBe(true);
    expect(CreatePublicationReqSchema.safeParse({ kind: 'note', path: 'a.md', password: 'коллегам' }).success).toBe(true);
    expect(CreatePublicationReqSchema.safeParse({ kind: 'note', path: 'a.md', password: '12345' }).success).toBe(false);
    expect(CreatePublicationReqSchema.safeParse({ kind: 'site', path: 'a' }).success).toBe(false);
    expect(CreatePublicationReqSchema.safeParse({ kind: 'folder', path: '' }).success).toBe(false);
  });

  it('изменение: ровно одно действие', () => {
    for (const ok of [
      { password: 'новыйпароль' },
      { password: null },
      { rotate: true },
      { path: 'Job' },
      { title: 'Мой блог', slug: 'my-blog', robotsIndex: true },
      { expiresAt: null, description: null },
    ]) {
      expect(PatchPublicationReqSchema.safeParse(ok).success).toBe(true);
    }
    for (const bad of [
      {},
      { rotate: false },
      { rotate: true, password: null },
      { path: '' },
      { password: '123' },
      { slug: 'Bad Slug!' },
      { slug: 'a' },
    ]) {
      expect(PatchPublicationReqSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('mcp токены: имя, права, префикс и обновление', () => {
    expect(CreateMcpTokenReqSchema.safeParse({ name: 'Claude', scope: 'read' }).success).toBe(true);
    expect(CreateMcpTokenReqSchema.safeParse({ name: 'Cursor', scope: 'write', pathPrefix: 'Inbox' }).success).toBe(true);
    expect(CreateMcpTokenReqSchema.safeParse({ name: 'Agent', scope: 'full' }).success).toBe(true);
    expect(
      CreateMcpTokenReqSchema.safeParse({
        name: 'Inbox Bot',
        scope: 'custom',
        permissions: { read: false, create: true, edit: false, move: false, delete: false },
      }).success,
    ).toBe(true);
    expect(CreateMcpTokenReqSchema.safeParse({ name: '', scope: 'read' }).success).toBe(false);
    expect(CreateMcpTokenReqSchema.safeParse({ name: 'X', scope: 'admin' }).success).toBe(false);
    expect(CreateMcpTokenReqSchema.safeParse({ name: 'X' }).success).toBe(false);
    expect(CreateMcpTokenReqSchema.safeParse({ name: 'X', scope: 'custom' }).success).toBe(false);
    expect(
      CreateMcpTokenReqSchema.safeParse({
        name: 'None',
        permissions: { read: false, create: false, edit: false, move: false, delete: false },
      }).success,
    ).toBe(false);

    expect(PatchMcpTokenReqSchema.safeParse({ scope: 'full' }).success).toBe(true);
    expect(PatchMcpTokenReqSchema.safeParse({ pathPrefix: null, expiresAt: null }).success).toBe(true);
    expect(PatchMcpTokenReqSchema.safeParse({}).success).toBe(false);
    expect(
      PatchMcpTokenReqSchema.safeParse({
        permissions: { read: false, create: false, edit: false, move: false, delete: false },
      }).success,
    ).toBe(false);

    expect(mcpScopeFromPermissions(mcpPermissionsForScope('full'))).toBe('full');
    expect(mcpScopeFromPermissions(mcpPermissionsForScope('read'))).toBe('read');
    expect(mcpScopeFromPermissions(mcpPermissionsForScope('write'))).toBe('write');
    expect(mcpScopeFromPermissions({ read: true, create: false, edit: false, move: false, delete: true })).toBe('custom');
  });

  it('список: выключено — с причиной', () => {
    expect(PublicationListResSchema.safeParse({ enabled: false, reason: 'e2ee', baseUrl: 'https://pub.example.com', publications: [] }).success).toBe(true);
    expect(PublicationListResSchema.safeParse({ enabled: false, reason: 'other', baseUrl: null, publications: [] }).success).toBe(false);
  });
});
