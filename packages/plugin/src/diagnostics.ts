import type { SyncActivityEvent, SyncStatus } from '@sync-cmd/engine';
import { formatActivityAction } from './activityLog.js';
import type { PluginSettings } from './settings.js';

export interface DiagnosticsInput {
  pluginVersion: string;
  serverVersion: string | null;
  platform: string;
  transportMode: 'ws' | 'poll' | 'closed';
  paired: boolean;
  e2eeEnabled: boolean;
  settings: Pick<
    PluginSettings,
    | 'syncObsidianDir'
    | 'localAppearance'
    | 'localHotkeys'
    | 'maxFileMb'
    | 'paused'
    | 'attachmentsWifiOnly'
    | 'liveEditing'
    | 'syncPluginStates'
    | 'autoUpdate'
    | 'excludes'
    | 'fileTypes'
  >;
  status: SyncStatus | null;
  events: SyncActivityEvent[];
  now?: number;
}

/** Удаляет URL, токены, пути на диске, IP/хосты и длинные секреты из произвольного текста. */
export function sanitizeText(input: string): string {
  return input
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/https?:\/\/[^\s)]+/gi, '[server]')
    .replace(/wss?:\/\/[^\s)]+/gi, '[server]')
    .replace(/[A-Za-z]:\\[^\s)'"]+/g, '[path]')
    .replace(/\/(?:Users|home|var|tmp|mnt|sdcard|storage|data)\/[^\s)'"]+/g, '[path]')
    .replace(/\b(?:ENOTFOUND|ECONNREFUSED|EAI_AGAIN)\s+[^\s]+/g, '$1 [host]')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, '[host]')
    .replace(/[A-Za-z0-9+/=_-]{24,}/g, '[redacted]');
}

/** Скрывает реальные имена заметок и папок, оставляя только тип события и расширение файла. */
function redactPath(path: string): string {
  if (!path) return '-';
  const dot = path.lastIndexOf('.');
  const slash = path.lastIndexOf('/');
  const ext = dot > slash + 1 ? path.slice(dot) : '';
  return ext ? `[file${ext}]` : '[file]';
}

export function buildDiagnosticsReport(input: DiagnosticsInput): string {
  const ts = new Date(input.now ?? Date.now()).toISOString();
  const s = input.settings;
  const st = input.status;
  const lines = [
    '# Sync.CMD Diagnostics',
    `- Generated: ${ts}`,
    `- Plugin: ${input.pluginVersion}`,
    `- Server: ${input.serverVersion ?? 'unknown'}`,
    `- Platform: ${input.platform}`,
    `- Transport: ${input.transportMode}`,
    `- Paired: ${input.paired} | E2EE: ${input.e2eeEnabled} | Paused: ${s.paused}`,
    `- .obsidian sync: ${s.syncObsidianDir} (localAppearance=${s.localAppearance}, localHotkeys=${s.localHotkeys})`,
    `- Flags: autoUpdate=${s.autoUpdate}, wifiOnly=${s.attachmentsWifiOnly}, liveEditing=${s.liveEditing}, pluginStates=${s.syncPluginStates}, maxFileMb=${s.maxFileMb ?? 'none'}`,
    `- FileTypes: img=${s.fileTypes.images}, audio=${s.fileTypes.audio}, video=${s.fileTypes.video}, pdf=${s.fileTypes.pdf}, other=${s.fileTypes.other}`,
    `- Custom excludes count: ${s.excludes.length}`,
  ];

  if (st) {
    lines.push(
      `- Status: ${st.state} | lastSync=${st.lastSyncAt ? new Date(st.lastSyncAt).toISOString() : 'never'} | pending=${st.pending} | waitingWifi=${st.waitingWifi} | conflicts=${st.conflicts}`,
    );
    if (st.lastError) lines.push(`- LastError: ${sanitizeText(st.lastError)}`);
  } else {
    lines.push('- Status: stopped');
  }

  const recent = input.events.slice(0, 15);
  lines.push(`- Recent events (${recent.length}):`);
  for (const ev of recent) {
    const rawDetail = ev.detail
      ? (ev.action === 'rename-local' || ev.action === 'rename-remote' || ev.action === 'conflict'
          ? redactPath(ev.detail)
          : sanitizeText(ev.detail))
      : null;
    const detail = rawDetail ? ` (${rawDetail})` : '';
    const size = ev.size !== undefined ? ` ${ev.size}B` : '';
    lines.push(`  - ${new Date(ev.ts).toISOString()} [${ev.action}] ${formatActivityAction(ev.action)} ${redactPath(ev.path)}${size}${detail}`);
  }
  return lines.join('\n');
}
