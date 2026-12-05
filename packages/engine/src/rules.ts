import picomatch from 'picomatch';
import { isTextPath } from './textkind.js';

/** Категории нетекстовых файлов (вложений) для фильтрации в настройках. */
export type FileTypeCategory = 'images' | 'audio' | 'video' | 'pdf' | 'other';

export interface FileTypeFilters {
  images: boolean;
  audio: boolean;
  video: boolean;
  pdf: boolean;
  other: boolean;
}

export const DEFAULT_FILE_TYPES: FileTypeFilters = {
  images: true,
  audio: true,
  video: true,
  pdf: true,
  other: true,
};

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.ico', '.avif', '.heic', '.heif', '.tif', '.tiff']);
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.ogg', '.m4a', '.flac', '.aac', '.opus', '.weba', '.wma']);
const VIDEO_EXTS = new Set(['.mp4', '.mov', '.webm', '.mkv', '.avi', '.m4v', '.wmv', '.ogv']);

const CATEGORY_REASON: Record<FileTypeCategory, string> = {
  images: 'тип файла отключён (изображения)',
  audio: 'тип файла отключён (аудио)',
  video: 'тип файла отключён (видео)',
  pdf: 'тип файла отключён (PDF)',
  other: 'тип файла отключён (прочие вложения)',
};

export function classifyFileType(path: string): 'text' | FileTypeCategory {
  if (isTextPath(path)) return 'text';
  const dot = path.lastIndexOf('.');
  const slash = path.lastIndexOf('/');
  const ext = dot > slash && dot >= 0 ? path.slice(dot).toLowerCase() : '';
  if (IMAGE_EXTS.has(ext)) return 'images';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (ext === '.pdf') return 'pdf';
  return 'other';
}

/**
 * Что не синхронизируем по умолчанию: раскладка окон (своя на каждом устройстве),
 * наши же настройки (device-токен не должен уезжать), корзина, служебный мусор ОС.
 */
export const DEFAULT_EXCLUDES: string[] = [
  '.obsidian/workspace.json',
  '.obsidian/workspace-mobile.json',
  '.obsidian/workspace/**',
  '.obsidian/plugins/sync-cmd/**',
  '.sync-cmd/**',
  '.trash/**',
  '.git/**',
  '**/.DS_Store',
  '**/Thumbs.db',
  '**/desktop.ini',
  '**/*.tmp',
  '**/~$*',
];

export interface RulesConfig {
  excludes: string[];
  syncObsidianDir: boolean;
  maxFileBytes: number | null;
  /**
   * Исключения из исключений: синхронизируются, даже если попали под исключение. Нужно, например, папке
   * релизов Sync.CMD — обновления плагина работают и при выключенной синхронизации .obsidian.
   */
  alwaysInclude?: string[];
  /** Фильтры типов бинарных вложений (текстовые файлы и заметки синхронизируются всегда). */
  fileTypes?: Partial<FileTypeFilters>;
}

export class Rules {
  /**
   * Отпечаток того, что исключено. Сменился — значит, какие-то пути снова видны движку, а их изменения
   * на сервере, сделанные, пока они были исключены, уже позади lastSeq: нужна сверка с сервером целиком.
   */
  readonly key: string;
  private readonly match: (path: string) => boolean;
  private readonly include: (path: string) => boolean;
  private readonly syncObsidianDir: boolean;
  private readonly maxFileBytes: number | null;
  private readonly fileTypes: FileTypeFilters;

  constructor(cfg: RulesConfig) {
    const globs = cfg.syncObsidianDir ? cfg.excludes : [...cfg.excludes, '.obsidian/**'];
    this.syncObsidianDir = cfg.syncObsidianDir;
    this.match = picomatch(globs, { dot: true });
    this.include = cfg.alwaysInclude?.length ? picomatch(cfg.alwaysInclude, { dot: true }) : () => false;
    this.maxFileBytes = cfg.maxFileBytes;
    this.fileTypes = { ...DEFAULT_FILE_TYPES, ...cfg.fileTypes };
    const hasTypeFilter = Object.values(this.fileTypes).some((v) => !v);
    const keyPayload: Record<string, unknown> = {
      excludes: [...globs].sort(),
      alwaysInclude: [...(cfg.alwaysInclude ?? [])].sort(),
    };
    if (hasTypeFilter) keyPayload.fileTypes = this.fileTypes;
    this.key = JSON.stringify(keyPayload);
  }

  isExcluded(path: string, kind: 'file' | 'dir' = 'file'): boolean {
    if (this.match(path) && !this.include(path)) return true;
    if (kind === 'dir') return false;
    const cat = classifyFileType(path);
    return cat !== 'text' && !this.fileTypes[cat];
  }

  exceedsSize(size: number): boolean {
    return this.maxFileBytes !== null && size > this.maxFileBytes;
  }

  /** Человекопонятная причина, почему файл не синхронизируется (null — синхронизируется). */
  exclusionReason(path: string, size?: number, kind: 'file' | 'dir' = 'file'): string | null {
    if (this.match(path) && !this.include(path)) {
      return !this.syncObsidianDir && (path === '.obsidian' || path.startsWith('.obsidian/'))
        ? 'синхронизация .obsidian отключена'
        : 'исключение по шаблону';
    }
    if (kind === 'file') {
      const cat = classifyFileType(path);
      if (cat !== 'text' && !this.fileTypes[cat]) return CATEGORY_REASON[cat];
      if (size !== undefined && this.exceedsSize(size)) return 'превышен максимальный размер';
    }
    return null;
  }
}

export interface RulesPreviewEntry {
  path: string;
  size?: number;
  kind?: 'file' | 'dir';
}

export interface RulesPreviewResult {
  includedCount: number;
  excludedCount: number;
  excluded: { path: string; reason: string }[];
}

/** Предпросмотр действия текущих правил на списке файлов vault. */
export function previewRules(entries: Iterable<RulesPreviewEntry>, rules: Rules, limit = 50): RulesPreviewResult {
  let includedCount = 0;
  let excludedCount = 0;
  const excluded: { path: string; reason: string }[] = [];
  for (const e of entries) {
    if (e.kind === 'dir') continue;
    const reason = rules.exclusionReason(e.path, e.size, e.kind ?? 'file');
    if (reason) {
      excludedCount++;
      if (excluded.length < limit) excluded.push({ path: e.path, reason });
    } else {
      includedCount++;
    }
  }
  return { includedCount, excludedCount, excluded };
}
