/**
 * Обновление Sync.CMD через саму синхронизацию.
 *
 * Папка плагина остаётся личной (там токен и ключ). Устройство, на котором работает версия новее
 * опубликованной, выкладывает свои файлы в .obsidian/sync-cmd/release/<версия>/ с контрольными суммами;
 * остальные ставят оттуда только версию новее своей и только если все суммы сошлись. Каждая версия —
 * в своей папке, поэтому публикациям нечему конфликтовать; откатов нет: побеждает самая новая версия,
 * а не та, что раньше оказалась на сервере. Новая версия включается при следующем запуске Obsidian.
 */

export const RELEASE_DIR = '.obsidian/sync-cmd/release';
export const RELEASE_GLOB = `${RELEASE_DIR}/**`;
const SELF_ID = 'sync-cmd';
const FILES = ['manifest.json', 'styles.css', 'main.js'] as const;
const INSTALL_ORDER = ['main.js', 'styles.css', 'manifest.json'] as const;
const REQUIRED = ['manifest.json', 'main.js'];
const INDEX = 'release.json';

export interface SelfUpdateFs {
  exists(path: string): Promise<boolean>;
  /** полные пути файлов и папок непосредственно внутри dir */
  list(dir: string): Promise<{ files: string[]; folders: string[] }>;
  read(path: string): Promise<Uint8Array>;
  write(path: string, data: Uint8Array): Promise<void>;
  mkdir(path: string): Promise<void>;
  /** рекурсивно */
  rmdir(path: string): Promise<void>;
}

export interface SelfUpdateDeps {
  fs: SelfUpdateFs;
  sha256: (data: Uint8Array) => Promise<string>;
  pluginDir: string;
  /** версия, которая работает сейчас (manifest загруженного плагина) */
  runningVersion: string;
}

export type SelfUpdateResult =
  | { kind: 'none' }
  /** paths — всё, что записано и удалено в папке релизов, включая сами папки: движку надо о них сказать */
  | { kind: 'published'; version: string; paths: string[] }
  | { kind: 'installed'; version: string };

/** Семантическая версия x.y.z; всё остальное считается старее любой настоящей версии. */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => (/^\d+\.\d+\.\d+$/.test(v) ? v.split('.').map(Number) : null);
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return (pa ? 1 : 0) - (pb ? 1 : 0);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i]! - pb[i]!;
  return 0;
}

interface ReleaseIndex { id: string; version: string; files: Record<string, string> }

export interface SelfUpdateSchedulerDeps {
  check: () => Promise<SelfUpdateResult>;
  enabled: () => boolean;
  onPublished: (paths: string[], version: string) => void;
  onInstalled: (version: string) => void;
  onError: (e: unknown) => void;
}

/**
 * Когда проверять: после первой синхронизации и всякий раз, когда приехало что-то из папки релизов.
 * Релиз приезжает за несколько циклов, и о каждом сообщают — проверки идут по одной (две установки
 * в одну папку разом ни к чему), а запросы, пришедшие во время проверки, сливаются в одну следующую.
 */
export class SelfUpdateScheduler {
  /** версия, установленная и ждущая перезапуска Obsidian */
  pending: string | null = null;
  private running: Promise<void> | null = null;
  private again = false;

  constructor(private readonly d: SelfUpdateSchedulerDeps) {}

  request(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = this.loop().finally(() => { this.running = null; });
    return this.running;
  }

  private async loop(): Promise<void> {
    do {
      this.again = false;
      if (!this.d.enabled()) return;
      try {
        const r = await this.d.check();
        if (r.kind === 'published') this.d.onPublished(r.paths, r.version);
        else if (r.kind === 'installed') {
          this.pending = r.version;
          this.d.onInstalled(r.version);
        }
      } catch (e) {
        this.d.onError(e);
      }
    } while (this.again);
  }
}

export class SelfUpdater {
  constructor(private readonly d: SelfUpdateDeps) {}

  async check(): Promise<SelfUpdateResult> {
    const releases = await this.validReleases();
    const newest = releases[0] ?? null;
    const onDisk = await this.versionAt(this.d.pluginDir);
    const running = this.d.runningVersion;

    // Публикуем только то, что и работает, и лежит на диске: скопированную, но ещё не запущенную сборку — нет.
    if (onDisk === running && (!newest || compareVersions(running, newest) > 0)) return this.publish(running);
    if (newest && compareVersions(newest, running) > 0 && (!onDisk || compareVersions(newest, onDisk) > 0)) {
      await this.install(newest);
      return { kind: 'installed', version: newest };
    }
    return { kind: 'none' };
  }

  /** Версии в папке релизов, у которых всё на месте и суммы сошлись, — от новой к старой. */
  private async validReleases(): Promise<string[]> {
    if (!(await this.d.fs.exists(RELEASE_DIR))) return [];
    const out: string[] = [];
    for (const folder of (await this.d.fs.list(RELEASE_DIR)).folders) {
      const version = folder.slice(RELEASE_DIR.length + 1);
      if (await this.isValid(version)) out.push(version);
    }
    return out.sort((a, b) => compareVersions(b, a));
  }

  private async isValid(version: string): Promise<boolean> {
    const dir = `${RELEASE_DIR}/${version}`;
    try {
      const index = JSON.parse(new TextDecoder().decode(await this.d.fs.read(`${dir}/${INDEX}`))) as ReleaseIndex;
      if (index.id !== SELF_ID || index.version !== version || typeof index.files !== 'object') return false;
      if (!REQUIRED.every((f) => typeof index.files[f] === 'string')) return false;
      for (const [name, hash] of Object.entries(index.files)) {
        if (!(FILES as readonly string[]).includes(name)) return false;
        if ((await this.d.sha256(await this.d.fs.read(`${dir}/${name}`))) !== hash) return false;
      }
      return (await this.versionAt(dir)) === version;
    } catch {
      return false; // нет файла, битый JSON — релиз ещё не доехал целиком
    }
  }

  /** Версия из manifest.json в папке; null — нет или чужой плагин. */
  private async versionAt(dir: string): Promise<string | null> {
    try {
      const m = JSON.parse(new TextDecoder().decode(await this.d.fs.read(`${dir}/manifest.json`))) as { id?: string; version?: string };
      return m.id === SELF_ID && typeof m.version === 'string' ? m.version : null;
    } catch {
      return null;
    }
  }

  private async publish(version: string): Promise<SelfUpdateResult> {
    const dir = `${RELEASE_DIR}/${version}`;
    const paths: string[] = [dir];
    const files: Record<string, string> = {};
    await this.d.fs.mkdir(dir);
    for (const name of FILES) {
      const src = `${this.d.pluginDir}/${name}`;
      if (!(await this.d.fs.exists(src))) continue;
      const data = await this.d.fs.read(src);
      await this.d.fs.write(`${dir}/${name}`, data);
      files[name] = await this.d.sha256(data);
      paths.push(`${dir}/${name}`);
    }
    // Оглавление — последним: пока его нет, релиз считается недоехавшим и никем не ставится.
    const index: ReleaseIndex = { id: SELF_ID, version, files };
    await this.d.fs.write(`${dir}/${INDEX}`, new TextEncoder().encode(JSON.stringify(index, null, 2)));
    paths.push(`${dir}/${INDEX}`);
    for (const folder of (await this.d.fs.list(RELEASE_DIR)).folders) {
      const other = folder.slice(RELEASE_DIR.length + 1);
      if (compareVersions(other, version) >= 0) continue;
      paths.push(folder, ...(await this.filesUnder(folder)));
      await this.d.fs.rmdir(folder);
    }
    return { kind: 'published', version, paths };
  }

  private async install(version: string): Promise<void> {
    const dir = `${RELEASE_DIR}/${version}`;
    // Манифест — последним: пока на диске старая версия, прерванная установка (Android закрыл Obsidian)
    // при следующей проверке повторится. Запиши его первым — старый код жил бы под новой версией навсегда.
    for (const name of INSTALL_ORDER) {
      const src = `${dir}/${name}`;
      if (await this.d.fs.exists(src)) await this.d.fs.write(`${this.d.pluginDir}/${name}`, await this.d.fs.read(src));
    }
  }

  private async filesUnder(dir: string): Promise<string[]> {
    const { files, folders } = await this.d.fs.list(dir);
    const out = [...files];
    for (const f of folders) out.push(...(await this.filesUnder(f)));
    return out;
  }
}
