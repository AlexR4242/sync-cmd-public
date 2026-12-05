/**
 * Sync.CMD CLI — headless-клиент на том же движке, что и плагин:
 *   sync-cmd pair --server URL --code CODE --name NAME [--dir .] [--passphrase …]
 *   sync-cmd sync [--dir .]            один цикл до стабилизации
 *   sync-cmd watch [--dir .]           непрерывно: события ФС + WebSocket
 *   sync-cmd restore <path> [--seq N]  вернуть версию из истории (по умолчанию предыдущую)
 *   sync-cmd status [--dir .]
 * Состояние и токен — в <dir>/.sync-cmd/ (исключён из синхронизации).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  CHUNK_SIZE, DEFAULT_EXCLUDES, Rules, SyncRunner, VaultCipher, deriveVaultKeys, downloadBlob, verifyKeyCheck, webCrypto,
  type EngineConfig, type KdfParams, type LoggerPort, type VaultKeys,
} from '@sync-cmd/engine';
import { PROTOCOL_HEADER, PROTOCOL_VERSION, normalizePath, type HistoryRes, type PairRes, type VaultInfo } from '@sync-cmd/protocol';
import { Command } from 'commander';
import { NodeFs } from './adapters/nodeFs.js';
import { nodeTransport } from './adapters/nodeTransport.js';
import { SqliteState } from './adapters/sqliteState.js';

interface LinkConfig {
  serverUrl: string;
  vaultId: string;
  vaultName: string;
  deviceId: string;
  deviceName: string;
  deviceToken: string;
  e2ee: boolean;
  /** производные ключи (base64url), чтобы не спрашивать фразу каждый раз */
  keys?: { hmacKey: string; encKey: string; pathKey: string };
}

export interface CliIo { log: (s: string) => void; error: (s: string) => void }

const b64 = (u: Uint8Array): string => Buffer.from(u).toString('base64url');
const unb64 = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'base64url'));

function configPath(dir: string): string {
  return join(dir, '.sync-cmd', 'config.json');
}

function loadLink(dir: string): LinkConfig | null {
  const p = configPath(dir);
  return existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as LinkConfig) : null;
}

function logger(io: CliIo, verbose: boolean): LoggerPort {
  return {
    debug() {},
    info: (m, d) => { if (verbose) io.log(`  ${m}${d ? ' ' + JSON.stringify(d) : ''}`); },
    warn: (m, d) => io.log(`  ! ${m}${d ? ' ' + JSON.stringify(d) : ''}`),
    error: (m, d) => io.error(`  ✗ ${m}${d ? ' ' + JSON.stringify(d) : ''}`),
  };
}

function cipherFor(link: LinkConfig): VaultCipher {
  if (!link.e2ee || !link.keys) return VaultCipher.plain(webCrypto);
  const keys: VaultKeys = { hmacKey: unb64(link.keys.hmacKey), encKey: unb64(link.keys.encKey), pathKey: unb64(link.keys.pathKey) };
  return VaultCipher.e2ee(webCrypto, keys);
}

function makeRunner(dir: string, link: LinkConfig, io: CliIo, verbose: boolean, manual: boolean) {
  const state = SqliteState.open(join(dir, '.sync-cmd', 'state.sqlite'));
  const log = logger(io, verbose);
  const cfg: EngineConfig = {
    deviceId: link.deviceId, deviceName: link.deviceName, vaultId: link.vaultId, chunkSize: CHUNK_SIZE, parallelism: 4,
    maxFileBytes: null, debounceMs: 1500, maxBatchDelayMs: 5000, rescanIntervalMs: manual ? null : 10 * 60 * 1000,
    textMergeMaxBytes: 2 * 1024 * 1024, baseCacheMaxBytes: 1024 * 1024,
  };
  const runner = new SyncRunner(
    { fs: new NodeFs(dir), state, transport: nodeTransport(link.serverUrl, link.vaultId, () => link.deviceToken, log), crypto: webCrypto, clock: { now: () => Date.now() }, log },
    cfg, new Rules({ excludes: DEFAULT_EXCLUDES, syncObsidianDir: true, maxFileBytes: null }),
    {
      onStatus: () => {},
      onConflict: ({ path, copyPath }) => io.log(`  конфликт: ${path} — обе версии сохранены, локальная в ${copyPath}`),
    },
    { manual, cipher: cipherFor(link) },
  );
  return { runner, state };
}

async function pair(opts: { server: string; code: string; name: string; dir: string; passphrase?: string }, io: CliIo): Promise<number> {
  const dir = resolve(opts.dir);
  if (loadLink(dir)) { io.error(`каталог уже подключён: ${configPath(dir)}`); return 2; }
  const platform = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux';
  const res = await fetch(new URL('/v1/pair', opts.server), {
    method: 'POST', headers: { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION), 'content-type': 'application/json' },
    body: JSON.stringify({ code: opts.code, deviceName: opts.name, platform }),
  });
  if (!res.ok) { io.error(`сервер ответил ${res.status}: ${await res.text()}`); return 1; }
  const pr = (await res.json()) as PairRes;
  const vault = pr.vault as VaultInfo;
  const link: LinkConfig = { serverUrl: new URL(opts.server).origin, vaultId: pr.vaultId, vaultName: vault.name, deviceId: pr.deviceId, deviceName: opts.name, deviceToken: pr.deviceToken, e2ee: vault.e2ee };
  if (vault.e2ee) {
    if (!opts.passphrase) { io.error('vault зашифрован: укажите --passphrase'); return 2; }
    const keys = await deriveVaultKeys(webCrypto, opts.passphrase, vault.kdfSalt!, vault.kdfParams as unknown as KdfParams);
    if (!(await verifyKeyCheck(webCrypto, keys, vault.keyCheck!))) { io.error('неверная парольная фраза'); return 2; }
    link.keys = { hmacKey: b64(keys.hmacKey), encKey: b64(keys.encKey), pathKey: b64(keys.pathKey) };
  }
  mkdirSync(join(dir, '.sync-cmd'), { recursive: true });
  writeFileSync(configPath(dir), JSON.stringify(link, null, 2));
  io.log(`подключено к «${vault.name}» как «${opts.name}»`);
  return 0;
}

async function sync(opts: { dir: string; verbose?: boolean }, io: CliIo): Promise<number> {
  const dir = resolve(opts.dir);
  const link = loadLink(dir);
  if (!link) { io.error(`каталог не подключён — выполните: sync-cmd pair --server … --code … --name … --dir ${opts.dir}`); return 2; }
  const { runner, state } = makeRunner(dir, link, io, !!opts.verbose, true);
  try {
    await runner.start();
    for (let i = 0; i < 20; i++) {
      await runner.runOnce();
      const st = runner.status();
      if (st.state === 'offline' || st.state === 'unpaired' || st.state === 'error') { io.error(`синхронизация не завершена: ${st.state}${st.lastError ? ` — ${st.lastError}` : ''}`); return 1; }
      if (st.pending === 0) { io.log(`синхронизировано (конфликтов: ${st.conflicts})`); return 0; }
    }
    io.error('синхронизация не стабилизировалась за 20 циклов');
    return 1;
  } finally {
    await runner.stop();
    state.close();
  }
}

async function watch(opts: { dir: string; verbose?: boolean }, io: CliIo): Promise<number> {
  const dir = resolve(opts.dir);
  const link = loadLink(dir);
  if (!link) { io.error('каталог не подключён — сначала sync-cmd pair'); return 2; }
  const { runner, state } = makeRunner(dir, link, io, !!opts.verbose, false);
  await runner.start();
  io.log(`наблюдаю за ${dir} (Ctrl+C для выхода)`);
  await new Promise<void>((done) => {
    const stop = (): void => { void runner.stop().then(() => { state.close(); done(); }); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
  return 0;
}

async function restore(path: string, opts: { dir: string; seq?: string }, io: CliIo): Promise<number> {
  const dir = resolve(opts.dir);
  const link = loadLink(dir);
  if (!link) { io.error('каталог не подключён — сначала sync-cmd pair'); return 2; }
  const cipher = cipherFor(link);
  const transport = nodeTransport(link.serverUrl, link.vaultId, () => link.deviceToken, logger(io, false));
  const wire = await cipher.toWire(normalizePath(path));
  const h = await transport.rest.request({ method: 'GET', path: `/vaults/${link.vaultId}/history`, query: { path: wire } });
  if (h.status !== 200) { io.error(`история недоступна: ${h.status}`); return 1; }
  const versions = (h.json() as HistoryRes).versions.filter((v) => v.op !== 'delete' && v.hash);
  const target = opts.seq ? versions.find((v) => v.seq === Number(opts.seq)) : versions[1];
  if (!target) { io.error(opts.seq ? `версии с seq ${opts.seq} нет` : 'предыдущей версии нет'); return 1; }
  const fs = new NodeFs(dir);
  const data = await downloadBlob({ fs, rest: transport.rest, crypto: webCrypto, key: cipher.hmacKey, vaultId: link.vaultId, chunkSize: CHUNK_SIZE, parallelism: 4, log: logger(io, false), cipher }, target.hash!);
  await fs.writeAtomic(normalizePath(path), data, { mtime: Date.now() });
  io.log(`восстановлена версия seq ${target.seq} (${new Date(target.ts).toLocaleString()}) → ${path}; запустите sync-cmd sync, чтобы отправить её на сервер`);
  return 0;
}

async function status(opts: { dir: string }, io: CliIo): Promise<number> {
  const dir = resolve(opts.dir);
  const link = loadLink(dir);
  if (!link) { io.error('каталог не подключён'); return 2; }
  const state = SqliteState.open(join(dir, '.sync-cmd', 'state.sqlite'));
  let n = 0;
  for await (const _ of state.snapshot.entries()) { void _; n++; }
  const lastSeq = (await state.settings.get('lastSeq')) as number | undefined;
  state.close();
  const transport = nodeTransport(link.serverUrl, link.vaultId, () => link.deviceToken, logger(io, false));
  const st = await transport.rest.request({ method: 'GET', path: `/vaults/${link.vaultId}/status` });
  io.log(`vault «${link.vaultName}» · устройство «${link.deviceName}» · ${link.e2ee ? 'E2EE' : 'без шифрования'}`);
  io.log(`путей в снимке: ${n}, lastSeq: ${lastSeq ?? 0}`);
  if (st.status === 200) {
    const s = st.json() as { dataBytes: number; quotaBytes: number; level: string; warnings: string[] };
    io.log(`сервер: ${(s.dataBytes / 1024 / 1024).toFixed(1)} МБ из квоты ${(s.quotaBytes / 1024 ** 3).toFixed(0)} ГБ, уровень ${s.level}${s.warnings.length ? ' — ' + s.warnings.join('; ') : ''}`);
  } else io.error(`сервер недоступен: ${st.status}`);
  return 0;
}

export async function runCli(argv: string[], io: CliIo = { log: console.log, error: console.error }): Promise<number> {
  const program = new Command().name('sync-cmd').exitOverride().configureOutput({ writeOut: (s) => io.log(s.trimEnd()), writeErr: (s) => io.error(s.trimEnd()) });
  let code = 0;
  program.command('pair').requiredOption('--server <url>').requiredOption('--code <code>').requiredOption('--name <name>').option('--dir <dir>', 'каталог', '.').option('--passphrase <phrase>', 'фраза E2EE-vault')
    .action(async (o) => { code = await pair(o, io); });
  program.command('sync').option('--dir <dir>', 'каталог', '.').option('-v, --verbose').action(async (o) => { code = await sync(o, io); });
  program.command('watch').option('--dir <dir>', 'каталог', '.').option('-v, --verbose').action(async (o) => { code = await watch(o, io); });
  program.command('restore').argument('<path>').option('--dir <dir>', 'каталог', '.').option('--seq <n>', 'конкретная версия').action(async (p, o) => { code = await restore(p, o, io); });
  program.command('status').option('--dir <dir>', 'каталог', '.').action(async (o) => { code = await status(o, io); });
  try {
    await program.parseAsync(argv, { from: 'user' });
  } catch (e) {
    const err = e as { code?: string; message: string };
    if (err.code === 'commander.helpDisplayed' || err.code === 'commander.version') return 0;
    io.error(err.message);
    return 2;
  }
  return code;
}

// Точка входа bin/sync-cmd.mjs
if (process.argv[1] && /sync-cmd(\.mjs)?$|cli[\\/]src[\\/]index\.ts$/.test(process.argv[1])) {
  // Не process.exit(): WebSocket и соединения fetch в этот момент ещё закрываются, и в Windows libuv
  // падает на «Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)». Даём процессу завершиться самому,
  // а на случай зависшего соединения — страховочный выход, который сам процесс не держит (unref).
  void runCli(process.argv.slice(2)).then((c) => {
    process.exitCode = c;
    setTimeout(() => process.exit(c), 5000).unref();
  });
}
