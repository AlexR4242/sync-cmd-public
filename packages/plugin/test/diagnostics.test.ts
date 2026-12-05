import { describe, expect, it } from 'vitest';
import { DEFAULT_FILE_TYPES } from '@sync-cmd/engine';
import { buildDiagnosticsReport, sanitizeText } from '../src/diagnostics.js';

describe('sanitizeText & buildDiagnosticsReport', () => {
  it('вырезает URL, Bearer-токены, пути на диске, IP, хосты и base64-секреты', () => {
    const cleaned = sanitizeText(
      'GET https://secret.example.com/vault?x=1 failed at C:\\Users\\alice\\Vault\\Note.md /Users/alice/Vault/Secret.md ENOTFOUND sync.private.local 10.0.0.5:3000 Bearer tok+1234567890abcdef/1234== key=ABCDEFGHIJKLMNOPQRSTUVWXYZ1234',
    );
    expect(cleaned).not.toContain('secret.example.com');
    expect(cleaned).not.toContain('alice');
    expect(cleaned).not.toContain('Secret.md');
    expect(cleaned).not.toContain('sync.private.local');
    expect(cleaned).not.toContain('10.0.0.5');
    expect(cleaned).not.toContain('tok+1234567890');
    expect(cleaned).not.toContain('ABCDEFGHIJKLMNOPQRSTUVWXYZ1234');
    expect(cleaned).toContain('[server]');
    expect(cleaned).toContain('[path]');
    expect(cleaned).toContain('[host]');
    expect(cleaned).toContain('Bearer [redacted]');
  });

  it('формирует отчёт без имён заметок, скрытых файлов (.DS_Store/.env), ключей и адресов сервера', () => {
    const report = buildDiagnosticsReport({
      pluginVersion: '0.5.0',
      serverVersion: '0.5.0',
      platform: 'desktop',
      transportMode: 'ws',
      paired: true,
      e2eeEnabled: true,
      settings: {
        syncObsidianDir: true,
        localAppearance: true,
        localHotkeys: false,
        maxFileMb: 64,
        paused: false,
        attachmentsWifiOnly: false,
        liveEditing: true,
        syncPluginStates: true,
        autoUpdate: true,
        excludes: ['PrivateFolder/**'],
        fileTypes: DEFAULT_FILE_TYPES,
      },
      status: {
        state: 'error',
        lastSyncAt: Date.UTC(2026, 11, 4, 5, 0),
        pending: 2,
        waitingWifi: 0,
        lastError: 'connect ETIMEDOUT https://my.private.domain:443',
        conflicts: 1,
      },
      events: [
        { ts: Date.UTC(2026, 11, 4, 5, 1), action: 'upload', path: 'Дневник/Секретная заметка.md', size: 512 },
        { ts: Date.UTC(2026, 11, 4, 5, 1, 15), action: 'delete-local', path: '.DS_Store' },
        { ts: Date.UTC(2026, 11, 4, 5, 1, 20), action: 'upload', path: 'secrets/.env' },
        { ts: Date.UTC(2026, 11, 4, 5, 1, 30), action: 'rename-local', path: 'Личное/Новое имя.md', detail: 'Личное/Старое приватное имя.md' },
        { ts: Date.UTC(2026, 11, 4, 5, 1, 45), action: 'conflict', path: 'Секреты/Пароли.md', detail: 'Секреты/Пароли (конфликт Телефон).md' },
        { ts: Date.UTC(2026, 11, 4, 5, 2), action: 'error', path: '', detail: 'Bearer abcdef1234567890abcdef1234567890' },
      ],
      now: Date.UTC(2026, 11, 4, 5, 3),
    });

    expect(report).toContain('# Sync.CMD Diagnostics');
    expect(report).toContain('Transport: ws');
    expect(report).toContain('[file.md] 512B');
    expect(report).not.toContain('.DS_Store');
    expect(report).not.toContain('.env');
    expect(report).not.toContain('Секретная');
    expect(report).not.toContain('Старое приватное');
    expect(report).not.toContain('Пароли');
    expect(report).not.toContain('my.private.domain');
    expect(report).not.toContain('PrivateFolder');
    expect(report).not.toContain('abcdef1234567890');
  });
});
