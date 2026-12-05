/**
 * «Устройство с новой версией» для проверки обновлений через синхронизацию: кладёт текущую сборку плагина
 * под версией <версия> в папку плагина vault CLI (она исключена из синхронизации, как на настоящем
 * устройстве) и запускает настоящую публикацию SelfUpdater. Затем `sync-cmd sync --dir <vault>` — и релиз
 * уезжает на сервер, а устройства с автообновлением его ставят.
 *
 *   npx tsx packages/testkit/tools/publish-release.ts <папка vault> <версия>
 *
 * В main.js дописывается метка globalThis.__syncCmdE2EBuild = '<версия>': по ней видно, что после
 * перезапуска Obsidian работает именно новый код, а не только новый манифест (cdp-eval.mjs).
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SelfUpdater, type SelfUpdateFs } from '../../plugin/src/selfUpdate.js';

const [root, version] = process.argv.slice(2);
if (!root || !version) { console.error('использование: publish-release.ts <папка vault> <версия>'); process.exit(2); }

const build = fileURLToPath(new URL('../../plugin/', import.meta.url));
const pluginDir = '.obsidian/plugins/sync-cmd';
await fs.mkdir(join(root, pluginDir), { recursive: true });
const manifest = JSON.parse(await fs.readFile(join(build, 'manifest.json'), 'utf8')) as { version: string };
manifest.version = version;
await fs.writeFile(join(root, pluginDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
const code = await fs.readFile(join(build, 'main.js'), 'utf8');
await fs.writeFile(join(root, pluginDir, 'main.js'), `${code}\n;globalThis.__syncCmdE2EBuild = ${JSON.stringify(version)};\n`);
await fs.copyFile(join(build, 'styles.css'), join(root, pluginDir, 'styles.css'));

const nodeFs: SelfUpdateFs = {
  exists: (p) => fs.access(join(root, p)).then(() => true, () => false),
  list: async (dir) => {
    const ents = await fs.readdir(join(root, dir), { withFileTypes: true });
    return { files: ents.filter((e) => e.isFile()).map((e) => `${dir}/${e.name}`), folders: ents.filter((e) => e.isDirectory()).map((e) => `${dir}/${e.name}`) };
  },
  read: async (p) => new Uint8Array(await fs.readFile(join(root, p))),
  write: (p, d) => fs.writeFile(join(root, p), d),
  mkdir: async (p) => { await fs.mkdir(join(root, p), { recursive: true }); },
  rmdir: (p) => fs.rm(join(root, p), { recursive: true, force: true }),
};
const sha256 = async (d: Uint8Array) => createHash('sha256').update(d).digest('hex');
const r = await new SelfUpdater({ fs: nodeFs, sha256, pluginDir, runningVersion: version }).check();
console.log(r.kind === 'published' ? `опубликована ${r.version}: ${r.paths.length} путей` : `не опубликовано: ${r.kind}`);
