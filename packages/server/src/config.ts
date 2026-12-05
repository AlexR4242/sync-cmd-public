/** Сайт публикаций (спека публикации 11): свой адрес, по нему запросы сайта отличаются от API и панели. */
export interface PublishConfig {
  /** адрес сайта без завершающего «/»: https://pub.example.com */
  url: string;
  /** имя хоста в нижнем регистре, без порта */
  host: string;
}

export interface ServerConfig {
  port: number;
  dataDir: string;
  adminPassword: string | null;
  adminPasswordReset: boolean;
  maxDataBytes: number;
  logLevel: string;
  /**
   * null — публикация выключена. При старте, если PUBLISH_DOMAIN не задан, сюда подставляется адрес
   * из мастера установки (server_kv): маршруты сайта регистрируются один раз, поэтому новый адрес — с перезапуском.
   */
  publish: PublishConfig | null;
  /** адрес публикации задан переменной PUBLISH_DOMAIN — она главнее мастера */
  publishFromEnv: boolean;
  /** публичный IPv4 сервера — с ним мастер сверяет DNS-запись (передаёт установщик) */
  publicIp: string | null;
  /** публичный IPv6 сервера, если есть */
  publicIp6: string | null;
  /** где Caddy: проверка сертификата соединяется с ним по имени домена */
  caddyHost: string;
  /** учебный режим: сертификаты от внутреннего центра Caddy — цепочку не проверяем */
  tlsInternal: boolean;
}

const GiB = 1024 ** 3;

/** PUBLISH_DOMAIN: «pub.example.com» (сайт по https) или полный адрес «http://pub.localtest.me:8787» для локальной проверки. */
export function parsePublishDomain(value: string | undefined): PublishConfig | null {
  const raw = value?.trim();
  if (!raw) return null;
  const url = new URL(raw.includes('://') ? raw : `https://${raw}`);
  return { url: url.origin, host: url.hostname.toLowerCase() };
}

const trimmed = (v: string | undefined): string | null => (v?.trim() ? v.trim() : null);

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const publish = parsePublishDomain(env.PUBLISH_DOMAIN);
  return {
    port: Number(env.PORT ?? 8080),
    dataDir: env.DATA_DIR ?? './data',
    adminPassword: env.ADMIN_PASSWORD?.length ? env.ADMIN_PASSWORD : null,
    /** забыли пароль: ADMIN_PASSWORD_RESET=1 при старте перезаписывает пароль администратора значением ADMIN_PASSWORD */
    adminPasswordReset: env.ADMIN_PASSWORD_RESET === '1',
    maxDataBytes: Math.round(Number(env.MAX_DATA_GB ?? 20) * GiB),
    logLevel: env.LOG_LEVEL ?? 'info',
    publish,
    publishFromEnv: publish !== null,
    publicIp: trimmed(env.PUBLIC_IP),
    publicIp6: trimmed(env.PUBLIC_IP6),
    caddyHost: trimmed(env.CADDY_HOST) ?? 'caddy',
    tlsInternal: env.SYNCCMD_TLS_INTERNAL === '1',
  };
}
