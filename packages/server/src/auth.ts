import { createHash, randomBytes } from 'node:crypto';
import { hash as argonHash, verify as argonVerify } from '@node-rs/argon2';

export async function hashPassword(password: string): Promise<string> {
  return argonHash(password);
}

export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  try {
    return await argonVerify(hash, password);
  } catch {
    return false;
  }
}

/** Случайный токен 32 байта; хранится только его sha256 — токен нельзя восстановить из базы. */
export function newToken(): string {
  return randomBytes(32).toString('base64url');
}

export function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

const PAIRING_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** 8 символов без похожих (0/O, 1/I/L) — читается с экрана и диктуется голосом. */
export function newPairingCode(): string {
  const bytes = randomBytes(8);
  let out = '';
  for (const b of bytes) out += PAIRING_ALPHABET[b % PAIRING_ALPHABET.length];
  return out;
}

/** Пользователь может ввести код с пробелами и в нижнем регистре; 0/O и 1/I/L в алфавите не встречаются, их не путаем. */
export function normalizePairingCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/**
 * Защита от перебора: после 5 неудач ключ (ip+login / pair|ip / setup|ip) ждёт 2^(n−5) секунд,
 * дальше пауза удваивается. Карта ограничена по TTL и числу записей (защита памяти от перебора с разных ключей).
 */
export class LoginLimiter {
  private readonly state = new Map<string, { fails: number; until: number; lastFailAt: number }>();

  constructor(
    private readonly clock: () => number,
    private readonly maxEntries = 10_000,
    private readonly ttlMs = 24 * 3600 * 1000,
  ) {}

  get size(): number {
    return this.state.size;
  }

  /** сколько миллисекунд ещё ждать; 0 — можно пробовать */
  check(key: string): number {
    const s = this.state.get(key);
    if (!s) return 0;
    const now = this.clock();
    if (now - s.lastFailAt > this.ttlMs) {
      this.state.delete(key);
      return 0;
    }
    return Math.max(0, s.until - now);
  }

  fail(key: string): void {
    const now = this.clock();
    const existing = this.state.get(key);
    const active = existing && now - existing.lastFailAt <= this.ttlMs ? existing : null;
    const s = active
      ? { fails: active.fails + 1, until: active.until, lastFailAt: now }
      : { fails: 1, until: 0, lastFailAt: now };
    if (s.fails >= 5) s.until = now + 1000 * 2 ** (s.fails - 5);
    // Обновляем порядок в Map при повторной неудаче, чтобы чаще атакуемые ключи оставались в конце (LRU).
    if (existing) this.state.delete(key);
    this.state.set(key, s);
    this.pruneOverflow(now);
  }

  ok(key: string): void {
    this.state.delete(key);
  }

  private pruneOverflow(now: number): void {
    if (this.state.size <= this.maxEntries) return;
    for (const [k, v] of this.state) {
      if (now - v.lastFailAt > this.ttlMs) this.state.delete(k);
    }
    while (this.state.size > this.maxEntries) {
      const oldest = this.state.keys().next().value;
      if (oldest === undefined) break;
      this.state.delete(oldest);
    }
  }
}

export class AppError extends Error {
  constructor(public readonly status: number, public readonly code: string, message?: string) {
    super(message ?? code);
  }
}

export function bearer(header: string | undefined): string | null {
  if (!header) return null;
  const m = /^Bearer\s+(\S+)$/i.exec(header);
  return m ? m[1]! : null;
}
