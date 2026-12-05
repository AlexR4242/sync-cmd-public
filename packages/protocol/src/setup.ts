import { z } from 'zod';

/** Секрет настройки: без него запросы мастера не работают (спека публичного релиза 5.4). */
export const SETUP_TOKEN_HEADER = 'x-setup-token';

/** Пароль панели — как при смене пароля: 8–200 символов. */
export const PASSWORD_MIN = 8;

const HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Имя сервера из того, что ввёл человек: без схемы, пути, порта и точки в конце, в нижнем регистре,
 * кириллица — в punycode. IP-адрес — не домен. null — ввели не имя сайта.
 */
export function normalizeDomain(input: string): string | null {
  let s = input.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  s = (s.split(/[/?#]/)[0] ?? '').replace(/:\d+$/, '').replace(/\.$/, '');
  if (!s || s.includes('@')) return null;
  let host: string;
  try {
    host = new URL(`http://${s}`).hostname;
  } catch {
    return null;
  }
  if (/^\d+(\.\d+){3}$/.test(host) || host.startsWith('[')) return null;
  return HOST_RE.test(host) ? host : null;
}

export const SetupDomainReqSchema = z.object({
  domain: z.string().min(1).max(300),
  publishDomain: z.string().max(300).nullable().optional(),
  force: z.boolean().optional(),
});
export type SetupDomainReq = z.infer<typeof SetupDomainReqSchema>;

export const SetupPasswordReqSchema = z.object({ password: z.string().min(PASSWORD_MIN).max(200) });
export type SetupPasswordReq = z.infer<typeof SetupPasswordReqSchema>;

/** Что не так с DNS-записью адреса. */
export type DnsProblem = 'invalid' | 'same' | 'not-found' | 'wrong-ip' | 'extra-ip' | 'aaaa' | 'cloudflare' | 'lookup-failed';

export interface DnsCheck {
  /** адрес как ввели (для invalid) или нормализованный */
  domain: string;
  ok: boolean;
  a: string[];
  aaaa: string[];
  problem: DnsProblem | null;
}

export type SetupStage = 'domain' | 'certificate' | 'password';

/** Ответ без секрета — только это; по нему панель показывает «Сервер ещё не настроен». */
export interface SetupStatusPublic {
  configured: false;
}

export interface SetupStatus {
  configured: false;
  stage: SetupStage;
  domain: string | null;
  publishDomain: string | null;
  publicIp: string | null;
  /** запрос пришёл по https на адрес сервера (или напрямую с loopback — разработка) */
  secure: boolean;
  /** адрес публикации сохранён, но сервер ещё работает со старым — нужен перезапуск */
  restartPending: boolean;
  version: string;
}

export interface SetupDomainRes {
  saved: boolean;
  checks: DnsCheck[];
  /** сервер перезапустится, чтобы включить адрес публикации */
  restart: boolean;
}

export type CertProblem = 'timeout' | 'refused' | 'handshake' | 'untrusted' | 'name-mismatch';

export interface CertCheck {
  domain: string;
  ok: boolean;
  problem: CertProblem | null;
  issuer: string | null;
  validTo: string | null;
}

export interface SetupCertRes {
  ok: boolean;
  checks: CertCheck[];
}

/** Имя записи у регистратора: sync.example.ru → «sync», example.ru → «@». */
export function recordName(domain: string): string {
  const labels = domain.split('.');
  return labels.length <= 2 ? '@' : labels.slice(0, -2).join('.');
}

/** Что сказать человеку про DNS-запись: первая строка — суть, дальше — что сделать. Пусто, если всё хорошо. */
export function dnsAdvice(check: DnsCheck, publicIp: string | null): string[] {
  const ip = publicIp ?? '<IP сервера>';
  const add = `Добавьте у регистратора домена запись: тип A, имя «${recordName(check.domain)}» (полностью — ${check.domain}), значение ${ip}.`;
  switch (check.problem) {
    case null:
      return [];
    case 'invalid':
      return [`«${check.domain}» не похоже на адрес сайта.`, 'Нужно имя вроде sync.example.ru — без https:// и без / в конце.'];
    case 'same':
      return ['Адрес публикации должен отличаться от адреса сервера.', 'Например: сервер — sync.example.ru, публикация — pub.example.ru.'];
    case 'not-found':
      return [`DNS-запись для ${check.domain} не найдена.`, add, 'Новая запись начинает работать через несколько минут, иногда — через час.'];
    case 'wrong-ip':
      return [`${check.domain} указывает на ${check.a.join(', ')}, а IP этого сервера — ${ip}.`, `Исправьте значение A-записи у регистратора на ${ip}.`];
    case 'extra-ip':
      return [`У ${check.domain} несколько A-записей: ${check.a.join(', ')}.`, `Оставьте одну — ${ip}, остальные удалите.`];
    case 'aaaa':
      return [
        `У ${check.domain} есть AAAA-запись (IPv6): ${check.aaaa.join(', ')}.`,
        'Она не совпадает с IPv6 этого сервера, а Let\'s Encrypt проверяет именно по ней и не выдаст сертификат. Удалите AAAA-запись у регистратора.',
      ];
    case 'cloudflare':
      return [
        `${check.domain} указывает на Cloudflare (${check.a.join(', ')}), а не на сервер.`,
        'В панели Cloudflare нажмите на оранжевое облако у записи, чтобы оно стало серым («DNS only»), и проверьте, что значение — ' + ip + '.',
      ];
    case 'lookup-failed':
      return ['Не удалось проверить DNS: серверы имён не ответили.', 'Проверьте, что у сервера есть выход в интернет, и попробуйте ещё раз.'];
  }
}

/** Что сказать про сертификат. Пусто, если всё хорошо. */
export function certAdvice(check: CertCheck): string[] {
  switch (check.problem) {
    case null:
      return [];
    case 'refused':
      return ['Не удалось связаться с Caddy — он не запущен.', 'На сервере выполните: sync-cmd status'];
    case 'name-mismatch':
      return [`Сертификат выдан не на ${check.domain}.`, 'Проверьте адрес и попробуйте ещё раз.'];
    case 'untrusted':
      return [`Сертификат для ${check.domain} есть, но ему нельзя доверять (${check.issuer ?? 'неизвестный выдавший'}).`, 'Попробуйте ещё раз через минуту.'];
    case 'timeout':
    case 'handshake':
      return [
        `Let's Encrypt не выдал сертификат для ${check.domain}.`,
        'Частые причины: у провайдера закрыты порты 80 и 443 — откройте их в панели провайдера (раздел «Файрвол», «Сеть» или «Группы безопасности»); DNS-запись ещё обновилась не везде; для домена исчерпан лимит Let\'s Encrypt — подождите час.',
        'Подробности на сервере: sync-cmd logs caddy',
      ];
  }
}
