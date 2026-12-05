import type { SyncProgress, SyncStatus } from '@sync-cmd/engine';
import { pt, type PluginLocale } from '../i18n.js';

export type StatusTone = 'ok' | 'busy' | 'warn' | 'error' | 'off';

export interface StatusContext {
  paused: boolean;
  paired: boolean;
  /** для подсветки «только что» — подменяется в тестах */
  now?: number;
  /** до этого момента держим «Синхронизация…»: короткий цикл иначе проходит незаметно */
  busyUntil?: number;
  /** язык интерфейса (auto -> ru/en; по умолчанию ru для обратной совместимости) */
  locale?: PluginLocale | 'ru' | 'en';
}

/** Свежая синхронизация: пока прошло меньше этого, пишем «только что» — чтобы было видно, что нажатие сработало. */
const JUST_NOW_MS = 10_000;

/**
 * Время последней синхронизации — всегда 24-часовое, с ведущими нулями.
 * Формат хоста не спрашиваем: Electron в Obsidian показывал «1:5» вместо «19:05».
 */
export const hhmm = (ts: number): string => {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

const fmtMb = (bytes: number): string => (bytes / (1024 * 1024)).toFixed(1);

const fmtEta = (sec: number, locale?: PluginLocale): string => {
  if (sec < 60) return `~${Math.max(1, Math.round(sec))} ${pt(locale, 'progress.sec')}`;
  return `~${Math.max(1, Math.round(sec / 60))} ${pt(locale, 'progress.min')}`;
};

/** Форматирует текущий прогресс цикла (файлы, МБ, скорость, ETA). */
export function formatProgress(p: SyncProgress, now: number, locale?: PluginLocale): string {
  if (p.phase === 'pull') return pt(locale, 'progress.pull');
  if (p.phase === 'scan') {
    const count = p.total > 0 ? ` ${p.done}/${p.total}` : '';
    return `${pt(locale, 'progress.scan')}${count}`;
  }
  const verb = p.phase === 'download' ? pt(locale, 'progress.download') : pt(locale, 'progress.upload');
  const count = p.total > 0 ? ` ${p.done}/${p.total}` : '';
  if (p.bytesTotal <= 0) return `${verb}${count}`;
  const pct = Math.min(100, Math.round((p.bytesDone / p.bytesTotal) * 100));
  const elapsedSec = (now - p.startedAt) / 1000;
  let speedPart = '';
  if (elapsedSec >= 1 && p.bytesDone > 0) {
    const bps = p.bytesDone / elapsedSec;
    const speedMb = (bps / (1024 * 1024)).toFixed(1);
    const remain = p.bytesTotal - p.bytesDone;
    const eta = remain > 0 && bps > 0 ? ` · ${fmtEta(remain / bps, locale)}` : '';
    speedPart = ` · ${speedMb} ${pt(locale, 'progress.unitMbSec')}${eta}`;
  }
  return `${verb}${count} · ${fmtMb(p.bytesDone)}/${fmtMb(p.bytesTotal)} ${pt(locale, 'progress.unitMb')} (${pct}%${speedPart})`;
}

/**
 * Человеческая строка состояния для вкладки настроек: что происходит прямо сейчас.
 * В отдельном окне настроек не видно ни строки состояния, ни уведомлений главного окна,
 * поэтому вся обратная связь — здесь.
 */
export function statusLine(st: SyncStatus | null, ctx: StatusContext): { text: string; tone: StatusTone } {
  const now = ctx.now ?? Date.now();
  const l = ctx.locale;
  if (ctx.busyUntil !== undefined && now < ctx.busyUntil) return { text: pt(l, 'status.syncingEllipsis'), tone: 'busy' };

  if (!st) {
    if (!ctx.paired) return { text: pt(l, 'status.unpaired'), tone: 'off' };
    return ctx.paused ? { text: pt(l, 'status.paused'), tone: 'off' } : { text: pt(l, 'status.starting'), tone: 'busy' };
  }

  const tail: string[] = [];
  if (st.waitingWifi > 0) tail.push(pt(l, 'status.waitingWifi', { n: st.waitingWifi }));
  if (st.conflicts > 0) tail.push(pt(l, 'status.conflicts', { n: st.conflicts }));
  const withTail = (text: string): string => [text, ...tail].join(' · ');

  switch (st.state) {
    case 'syncing': {
      if (st.progress && (st.progress.total > 0 || st.progress.bytesTotal > 0)) {
        return { text: withTail(pt(l, 'status.syncingProgress', { detail: formatProgress(st.progress, now, l) })), tone: 'busy' };
      }
      return { text: withTail(st.pending > 0 ? pt(l, 'status.syncingRemain', { n: st.pending }) : pt(l, 'status.syncingEllipsis')), tone: 'busy' };
    }
    case 'offline':
      return { text: withTail(pt(l, 'status.offline')), tone: 'warn' };
    case 'error':
      return { text: withTail(pt(l, 'status.error', { err: st.lastError ?? pt(l, 'status.unknown') })), tone: 'error' };
    case 'paused':
      return { text: withTail(pt(l, 'status.paused')), tone: 'off' };
    case 'unpaired':
      return { text: pt(l, 'status.kicked'), tone: 'error' };
    case 'idle': {
      if (!st.lastSyncAt) return { text: withTail(pt(l, 'status.ready')), tone: 'ok' };
      const fresh = now - st.lastSyncAt < JUST_NOW_MS;
      return { text: withTail(fresh ? pt(l, 'status.justNow') : pt(l, 'status.syncedAt', { time: hhmm(st.lastSyncAt) })), tone: 'ok' };
    }
  }
}
