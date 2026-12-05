import { randomUUID, timingSafeEqual } from 'node:crypto';
import { PASSWORD_MIN, normalizeDomain, type DnsCheck, type SetupCertRes, type SetupDomainReq, type SetupDomainRes, type SetupStage, type SetupStatus } from '@sync-cmd/protocol';
import type { Kysely } from 'kysely';
import { AppError, hashPassword } from '../auth.js';
import type { ServerConfig } from '../config.js';
import type { Schema } from '../db/schema.js';
import { serverVersion } from '../version.js';
import { checkCertificate, type TlsProbe } from './cert.js';
import { checkDomain, type DnsLookup } from './dns.js';
import { isConfigured, readSetup, writeSetup, type SetupSettings } from './settings.js';

export interface SetupDeps {
  db: Kysely<Schema>;
  config: ServerConfig;
  lookup: DnsLookup;
  probe: TlsProbe;
  /** адрес публикации, с которым запущен процесс сервера: маршруты сайта регистрируются при старте */
  runningPublishHost: string | null;
  now: () => number;
}

/** Откуда пришёл запрос — от этого зависит, можно ли задать пароль (спека публичного релиза 6.2). */
export interface RequestInfo {
  /** по https через Caddy */
  https: boolean;
  /** напрямую с loopback, без заголовков прокси — разработка и тесты */
  local: boolean;
  /** имя хоста без порта, в нижнем регистре */
  host: string;
}

export const CERT_TIMEOUT_MS = 90_000;

/** Коды ошибок SetupService: cli.ts переводит каждый из них на русский (компилятор следит за полнотой). */
export type SetupErrorCode = 'configured' | 'publish-from-env' | 'no-domain' | 'not-configured' | 'bad-password';

/** Один код — два пути: мастер в браузере (routes/setup.ts) и в терминале (setup/cli.ts). */
export class SetupService {
  constructor(private readonly d: SetupDeps) {}

  /** публичный IP сервера, с которым сверяется DNS (передаёт установщик) */
  get publicIp(): string | null {
    return this.d.config.publicIp;
  }

  isConfigured(): Promise<boolean> {
    return isConfigured(this.d.db);
  }

  settings(): Promise<SetupSettings> {
    return readSetup(this.d.db);
  }

  /** Действующий адрес публикации: PUBLISH_DOMAIN из .env главнее адреса, сохранённого мастером. */
  effectivePublishDomain(s: SetupSettings): string | null {
    return this.d.config.publishFromEnv ? (this.d.config.publish?.host ?? null) : s.publishDomain;
  }

  /** Можно ли задать пароль панели по этому запросу: https на свой адрес или прямой loopback (разработка/тесты). */
  isSecure(req: RequestInfo, domain: string | null): boolean {
    return req.local || (req.https && domain !== null && req.host === domain);
  }

  async tokenValid(token: string | undefined): Promise<boolean> {
    const { token: stored } = await this.settings();
    if (!stored || !token) return false;
    // Заголовок Node декодирует как latin1: не-ASCII байты дают JS-строку, чья UTF-8-кодировка
    // длиннее самой строки — сравнивать длины строк до Buffer.from(), как раньше, недостаточно,
    // а timingSafeEqual на буферах разной длины бросает RangeError (500 вместо «неверный секрет»).
    const a = Buffer.from(token);
    const b = Buffer.from(stored);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /** Имена, на которые Caddy может получить сертификат: свои адреса и больше ничего. */
  async allowedTlsNames(current?: SetupSettings): Promise<Set<string>> {
    const s = current ?? (await this.settings());
    const pub = this.effectivePublishDomain(s);
    const running = this.d.config.publishFromEnv ? null : this.d.runningPublishHost;
    return new Set([s.domain, pub, running].filter((x): x is string => x !== null));
  }

  /** Адрес публикации сохранён, а процесс работает со старым — сайт включится после перезапуска. */
  async restartPending(current?: SetupSettings): Promise<boolean> {
    if (this.d.config.publishFromEnv) return false;
    const s = current ?? (await this.settings());
    return s.publishDomain !== this.d.runningPublishHost;
  }

  async status(req: RequestInfo): Promise<SetupStatus> {
    const s = await this.settings();
    const secure = this.isSecure(req, s.domain);
    const stage: SetupStage = s.domain === null ? 'domain' : secure ? 'password' : 'certificate';
    return {
      configured: false, stage, domain: s.domain, publishDomain: this.effectivePublishDomain(s), publicIp: this.d.config.publicIp, secure,
      restartPending: await this.restartPending(s), version: serverVersion(),
    };
  }

  /** Проверить DNS адресов и сохранить. Сохраняется, если записи годятся или человек сказал «всё равно продолжить». */
  async saveDomains(req: SetupDomainReq): Promise<SetupDomainRes> {
    if (await this.isConfigured()) throw new AppError(409, 'configured', 'server is already configured');
    const wantPublish = req.publishDomain !== undefined && req.publishDomain !== null && req.publishDomain.trim() !== '';
    if (wantPublish && this.d.config.publishFromEnv) throw new AppError(409, 'publish-from-env', 'publish domain is set by PUBLISH_DOMAIN');
    const domain = normalizeDomain(req.domain);
    const publishDomain = wantPublish ? normalizeDomain(req.publishDomain!) : null;
    const bad: DnsCheck[] = [];
    if (!domain) bad.push(invalid(req.domain, 'invalid'));
    if (wantPublish && !publishDomain) bad.push(invalid(req.publishDomain!, 'invalid'));
    if (domain && publishDomain && domain === publishDomain) bad.push(invalid(publishDomain, 'same'));
    if (bad.length > 0) return { saved: false, checks: bad, restart: false };
    const checks = await this.checkAll([domain!, ...(publishDomain ? [publishDomain] : [])]);
    if (!checks.every((c) => c.ok) && !req.force) return { saved: false, checks, restart: false };
    await this.d.db.transaction().execute((trx) => writeSetup(trx, { domain, publishDomain }));
    return { saved: true, checks, restart: await this.restartPending() };
  }

  /** Включить или выключить публикацию после установки (sync-cmd publish). */
  async setPublishDomain(input: string | null, force = false): Promise<SetupDomainRes> {
    if (this.d.config.publishFromEnv) throw new AppError(409, 'publish-from-env', 'publish domain is set by PUBLISH_DOMAIN');
    if (input === null) {
      await writeSetup(this.d.db, { publishDomain: null });
      return { saved: true, checks: [], restart: await this.restartPending() };
    }
    const publishDomain = normalizeDomain(input);
    if (!publishDomain) return { saved: false, checks: [invalid(input, 'invalid')], restart: false };
    if (publishDomain === (await this.settings()).domain) return { saved: false, checks: [invalid(publishDomain, 'same')], restart: false };
    const checks = await this.checkAll([publishDomain]);
    if (!checks.every((c) => c.ok) && !force) return { saved: false, checks, restart: false };
    await writeSetup(this.d.db, { publishDomain });
    return { saved: true, checks, restart: await this.restartPending() };
  }

  /** Сертификаты своих адресов: Caddy получает их по требованию во время рукопожатия. */
  async certificates(timeoutMs = CERT_TIMEOUT_MS): Promise<SetupCertRes> {
    const s = await this.settings();
    if (s.domain === null) throw new AppError(409, 'no-domain', 'server domain is not set');
    const pub = this.effectivePublishDomain(s);
    const names = [s.domain, ...(pub && pub !== s.domain ? [pub] : [])];
    const opts = { host: this.d.config.caddyHost, port: 443, internal: this.d.config.tlsInternal, timeoutMs };
    const checks = await Promise.all(names.map((n) => checkCertificate(n, opts, this.d.probe)));
    return { ok: checks.every((c) => c.ok), checks };
  }

  /** Первый и единственный администратор; секрет настройки после этого не нужен. */
  async createAdmin(password: string): Promise<{ userId: string }> {
    checkPassword(password);
    const hash = await hashPassword(password);
    return this.d.db.transaction().execute(async (trx) => {
      if (await isConfigured(trx)) throw new AppError(409, 'configured', 'server is already configured');
      const userId = randomUUID();
      await trx.insertInto('users').values({ id: userId, login: 'admin', password_hash: hash, is_admin: 1, created_at: this.d.now() }).execute();
      await writeSetup(trx, { token: null });
      return { userId };
    });
  }

  /** Сброс забытого пароля с сервера (sync-cmd password): открытые сессии панели закрываются. */
  async resetPassword(password: string): Promise<void> {
    checkPassword(password);
    const hash = await hashPassword(password);
    await this.d.db.transaction().execute(async (trx) => {
      const r = await trx.updateTable('users').set({ password_hash: hash }).where('login', '=', 'admin').executeTakeFirst();
      if (Number(r.numUpdatedRows) === 0) throw new AppError(409, 'not-configured', 'server is not configured yet');
      await trx.deleteFrom('sessions').execute();
    });
  }

  private checkAll(domains: string[]): Promise<DnsCheck[]> {
    return Promise.all(domains.map((d) => checkDomain(d, { ip: this.d.config.publicIp, ip6: this.d.config.publicIp6 }, this.d.lookup)));
  }
}

function invalid(domain: string, problem: 'invalid' | 'same'): DnsCheck {
  return { domain: domain.trim(), ok: false, a: [], aaaa: [], problem };
}

function checkPassword(password: string): void {
  if (password.length < PASSWORD_MIN || password.length > 200) throw new AppError(400, 'bad-password', `password must be ${PASSWORD_MIN}–200 characters`);
}
