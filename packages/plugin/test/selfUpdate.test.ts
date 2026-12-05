import { webcrypto } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { RELEASE_DIR, SelfUpdateScheduler, SelfUpdater, compareVersions, type SelfUpdateFs, type SelfUpdateResult } from '../src/selfUpdate.js';

const DIR = '.obsidian/plugins/sync-cmd';
const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const sha256 = async (data: Uint8Array) => Buffer.from(await webcrypto.subtle.digest('SHA-256', data)).toString('hex');

class MemFs implements SelfUpdateFs {
  readonly files = new Map<string, Uint8Array>();
  async exists(p: string) { return this.files.has(p) || [...this.files.keys()].some((k) => k.startsWith(`${p}/`)); }
  async list(dir: string) {
    const files = new Set<string>();
    const folders = new Set<string>();
    for (const k of this.files.keys()) {
      if (!k.startsWith(`${dir}/`)) continue;
      const rest = k.slice(dir.length + 1);
      const i = rest.indexOf('/');
      if (i < 0) files.add(k);
      else folders.add(`${dir}/${rest.slice(0, i)}`);
    }
    return { files: [...files], folders: [...folders] };
  }
  /** сколько записей пройдёт до «обрыва» (Android закрыл Obsidian); null — без обрыва */
  failWritesAfter: number | null = null;
  async read(p: string) { const d = this.files.get(p); if (!d) throw new Error(`нет файла ${p}`); return d; }
  async write(p: string, d: Uint8Array) {
    if (this.failWritesAfter !== null && this.failWritesAfter-- <= 0) throw new Error('обрыв записи');
    this.files.set(p, d);
  }
  async mkdir() {}
  async rmdir(p: string) { for (const k of [...this.files.keys()]) if (k.startsWith(`${p}/`)) this.files.delete(k); }
  text(p: string) { const d = this.files.get(p); return d ? dec(d) : null; }
}

const manifest = (version: string, id = 'sync-cmd') => JSON.stringify({ id, name: 'Sync.CMD', version });

function installed(fs: MemFs, version: string, code = `код ${version}`) {
  fs.files.set(`${DIR}/manifest.json`, enc(manifest(version)));
  fs.files.set(`${DIR}/main.js`, enc(code));
  fs.files.set(`${DIR}/styles.css`, enc(`.v${version.replace(/\./g, '')}{}`));
  fs.files.set(`${DIR}/data.json`, enc('{"deviceToken":"секрет"}'));
}

async function published(fs: MemFs, version: string, opts: { code?: string; id?: string; corrupt?: boolean; withoutIndex?: boolean } = {}) {
  const dir = `${RELEASE_DIR}/${version}`;
  const files: Record<string, Uint8Array> = {
    'main.js': enc(opts.code ?? `код ${version}`),
    'manifest.json': enc(manifest(version, opts.id)),
    'styles.css': enc(`.v${version.replace(/\./g, '')}{}`),
  };
  const hashes: Record<string, string> = {};
  for (const [name, data] of Object.entries(files)) { fs.files.set(`${dir}/${name}`, data); hashes[name] = await sha256(data); }
  if (opts.corrupt) fs.files.set(`${dir}/main.js`, enc('обрыв на середине'));
  if (!opts.withoutIndex) fs.files.set(`${dir}/release.json`, enc(JSON.stringify({ id: opts.id ?? 'sync-cmd', version, files: hashes })));
}

const updater = (fs: MemFs, runningVersion: string) => new SelfUpdater({ fs, sha256, pluginDir: DIR, runningVersion });

describe('версии', () => {
  it('сравниваются как числа, а не как строки', () => {
    expect(compareVersions('0.4.10', '0.4.9')).toBeGreaterThan(0);
    expect(compareVersions('1.0.0', '0.9.9')).toBeGreaterThan(0);
    expect(compareVersions('0.4.1', '0.4.1')).toBe(0);
    expect(compareVersions('мусор', '0.0.1')).toBeLessThan(0);
  });
});

describe('публикация своей версии', () => {
  it('работающая версия новее опубликованной — выкладывается целиком, с контрольными суммами, без личных файлов', async () => {
    const fs = new MemFs();
    installed(fs, '0.4.2');
    const r = await updater(fs, '0.4.2').check();

    expect(r).toMatchObject({ kind: 'published', version: '0.4.2' });
    expect(fs.text(`${RELEASE_DIR}/0.4.2/main.js`)).toBe('код 0.4.2');
    expect(JSON.parse(fs.text(`${RELEASE_DIR}/0.4.2/release.json`)!).files['main.js']).toBe(await sha256(enc('код 0.4.2')));
    expect([...fs.files.keys()].some((k) => k.startsWith(RELEASE_DIR) && k.endsWith('data.json'))).toBe(false);
  });

  it('старые релизы убираются, чтобы не копились на сервере', async () => {
    const fs = new MemFs();
    await published(fs, '0.4.1');
    installed(fs, '0.4.2');
    const r = await updater(fs, '0.4.2').check();
    expect(r.kind).toBe('published');
    expect(await fs.exists(`${RELEASE_DIR}/0.4.1`)).toBe(false);
    if (r.kind === 'published') expect(r.paths).toEqual(expect.arrayContaining([`${RELEASE_DIR}/0.4.1/main.js`, `${RELEASE_DIR}/0.4.2/release.json`]));
  });

  // Движок узнаёт о папке, только если о ней сказать: иначе на других устройствах после удаления файлов
  // старого релиза остаётся пустая папка, и следующий полный проход возвращает её на сервер.
  it('о папках релизов — новой и убранных — движку тоже сообщается', async () => {
    const fs = new MemFs();
    await published(fs, '0.4.1');
    installed(fs, '0.4.2');
    const r = await updater(fs, '0.4.2').check();
    if (r.kind !== 'published') throw new Error(r.kind);
    expect(r.paths).toEqual(expect.arrayContaining([`${RELEASE_DIR}/0.4.2`, `${RELEASE_DIR}/0.4.1`]));
  });

  it('на диске уже другая версия (скопировали, но Obsidian не перезапускали) — не публикуем то, что работает', async () => {
    const fs = new MemFs();
    installed(fs, '0.4.3');
    expect((await updater(fs, '0.4.1').check()).kind).toBe('none');
    expect(await fs.exists(RELEASE_DIR)).toBe(false);
  });
});

describe('установка новой версии', () => {
  it('опубликована версия новее — ставится в папку плагина, личные файлы не трогаются', async () => {
    const fs = new MemFs();
    installed(fs, '0.4.1');
    await published(fs, '0.4.2');
    const r = await updater(fs, '0.4.1').check();

    expect(r).toEqual({ kind: 'installed', version: '0.4.2' });
    expect(fs.text(`${DIR}/main.js`)).toBe('код 0.4.2');
    expect(JSON.parse(fs.text(`${DIR}/manifest.json`)!).version).toBe('0.4.2');
    expect(fs.text(`${DIR}/data.json`)).toBe('{"deviceToken":"секрет"}');
  });

  it('повреждённый или неполный релиз не ставится', async () => {
    for (const opts of [{ corrupt: true }, { withoutIndex: true }]) {
      const fs = new MemFs();
      installed(fs, '0.4.1');
      await published(fs, '0.4.2', opts);
      expect((await updater(fs, '0.4.1').check()).kind).not.toBe('installed');
      expect(fs.text(`${DIR}/main.js`)).toBe('код 0.4.1');
    }
  });

  it('никаких откатов: опубликованное старее работающего не ставится, а своя новее — публикуется', async () => {
    const fs = new MemFs();
    installed(fs, '0.4.2');
    await published(fs, '0.4.1');
    expect(await updater(fs, '0.4.2').check()).toMatchObject({ kind: 'published', version: '0.4.2' });
    expect(fs.text(`${DIR}/main.js`)).toBe('код 0.4.2');

    const fs2 = new MemFs(); // на диске уже 0.4.3, работает 0.4.2 — старый релиз 0.4.1 не ставится
    installed(fs2, '0.4.3');
    await published(fs2, '0.4.1');
    expect((await updater(fs2, '0.4.2').check()).kind).toBe('none');
    expect(fs2.text(`${DIR}/main.js`)).toBe('код 0.4.3');
  });

  it('установку оборвали на середине — после перезапуска она доводится до конца, старый код не остаётся под новой версией', async () => {
    for (let okWrites = 0; okWrites < 3; okWrites++) {
      const fs = new MemFs();
      installed(fs, '0.4.1');
      await published(fs, '0.4.2');
      fs.failWritesAfter = okWrites;
      await expect(updater(fs, '0.4.1').check()).rejects.toThrow('обрыв записи');
      fs.failWritesAfter = null;

      // Obsidian перезапустили: работает код с диска, версией он считает ту, что в манифесте на диске.
      const running = JSON.parse(fs.text(`${DIR}/manifest.json`)!).version as string;
      await updater(fs, running).check();
      expect({ okWrites, code: fs.text(`${DIR}/main.js`), version: JSON.parse(fs.text(`${DIR}/manifest.json`)!).version })
        .toEqual({ okWrites, code: 'код 0.4.2', version: '0.4.2' });
    }
  });

  it('уже установлено и ждёт перезапуска — повторно не ставим и старое не публикуем', async () => {
    const fs = new MemFs();
    installed(fs, '0.4.2');
    await published(fs, '0.4.2');
    expect((await updater(fs, '0.4.1').check()).kind).toBe('none');
  });

  it('из нескольких релизов берётся самый новый целый', async () => {
    const fs = new MemFs();
    installed(fs, '0.4.0');
    await published(fs, '0.4.1');
    await published(fs, '0.4.2');
    await published(fs, '0.4.3', { corrupt: true });
    expect(await updater(fs, '0.4.0').check()).toEqual({ kind: 'installed', version: '0.4.2' });
  });

  it('в папке релиза чужой плагин — игнорируется', async () => {
    const fs = new MemFs();
    installed(fs, '0.4.1');
    await published(fs, '0.4.2', { id: 'evil-plugin' });
    expect((await updater(fs, '0.4.1').check()).kind).not.toBe('installed');
    expect(fs.text(`${DIR}/main.js`)).toBe('код 0.4.1');
  });
});

describe('когда проверять', () => {
  function scheduler(results: (() => Promise<SelfUpdateResult>)[], enabled = () => true) {
    const log: string[] = [];
    let calls = 0;
    const s = new SelfUpdateScheduler({
      check: async () => { const r = results[calls++]; if (!r) throw new Error('лишняя проверка'); return r(); },
      enabled,
      onPublished: (paths, v) => log.push(`опубликована ${v}: ${paths.length}`),
      onInstalled: (v) => log.push(`установлена ${v}`),
      onError: (e) => log.push(`ошибка: ${(e as Error).message}`),
    });
    return { s, log, calls: () => calls };
  }

  // Релиз приезжает несколькими циклами синхронизации, и о каждом сообщают: проверки не должны идти
  // одновременно (две установки в одну папку), а десяток запросов — превращаться в десяток проверок.
  it('по одной; запросы во время проверки сливаются в одну следующую', async () => {
    let release!: () => void;
    const first = new Promise<SelfUpdateResult>((r) => { release = () => r({ kind: 'none' }); });
    const t = scheduler([() => first, async () => ({ kind: 'installed', version: '0.4.2' }), async () => ({ kind: 'none' })]);
    const done = t.s.request();
    void t.s.request();
    void t.s.request();
    release();
    await done;
    await t.s.request(); // после того как всё улеглось, новая проверка — снова одна
    expect(t.calls()).toBe(3);
  });

  it('установленная версия ждёт перезапуска Obsidian и видна настройкам', async () => {
    const t = scheduler([async () => ({ kind: 'installed', version: '0.4.2' })]);
    expect(t.s.pending).toBeNull();
    await t.s.request();
    expect(t.s.pending).toBe('0.4.2');
    expect(t.log).toEqual(['установлена 0.4.2']);
  });

  it('опубликованные пути передаются дальше — движку', async () => {
    const t = scheduler([async () => ({ kind: 'published', version: '0.4.2', paths: ['a', 'b'] })]);
    await t.s.request();
    expect(t.log).toEqual(['опубликована 0.4.2: 2']);
  });

  it('ошибка проверки не ломает следующие', async () => {
    const t = scheduler([async () => { throw new Error('нет места'); }, async () => ({ kind: 'installed', version: '0.4.2' })]);
    await t.s.request();
    await t.s.request();
    expect(t.log).toEqual(['ошибка: нет места', 'установлена 0.4.2']);
  });

  it('автообновление выключено — не проверяет', async () => {
    const t = scheduler([], () => false);
    await t.s.request();
    expect(t.calls()).toBe(0);
  });
});
