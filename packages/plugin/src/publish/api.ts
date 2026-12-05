import { NetworkError, type RestClient, type RestRequest } from '@sync-cmd/engine';
import type { Publication, PublicationKind, PublicationListRes } from '@sync-cmd/protocol';

type ErrorBody = { code?: string; error?: string } | null;

/** Ошибка API публикаций: code — из ответа сервера (`path-not-found`, `hidden`, …) или `offline`. */
export class PublishError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

/** REST публикаций (спека публикации 6.3) тем же клиентом и тем же токеном, что у синхронизации. */
export class PublishApi {
  constructor(private readonly rest: RestClient, private readonly vaultId: string) {}

  list(): Promise<PublicationListRes> {
    return this.call('GET', '') as Promise<PublicationListRes>;
  }

  create(kind: PublicationKind, path: string, password?: string): Promise<Publication> {
    return this.call('POST', '', password ? { kind, path, password } : { kind, path }) as Promise<Publication>;
  }

  /** null — снять пароль. */
  setPassword(id: string, password: string | null): Promise<Publication> {
    return this.call('PATCH', `/${id}`, { password }) as Promise<Publication>;
  }

  /** Новая ссылка: старая перестаёт открываться, пароль у всех спрашивается заново. */
  rotate(id: string): Promise<Publication> {
    return this.call('PATCH', `/${id}`, { rotate: true }) as Promise<Publication>;
  }

  /** Привязать к другому пути того же вида; ссылка сохраняется. */
  rebind(id: string, path: string): Promise<Publication> {
    return this.call('PATCH', `/${id}`, { path }) as Promise<Publication>;
  }

  /** Обновить метаданные (заголовок, описание, slug, срок действия, индексацию). */
  updateMeta(
    id: string,
    meta: { title?: string | null; description?: string | null; expiresAt?: number | null; slug?: string | null; robotsIndex?: boolean },
  ): Promise<Publication> {
    return this.call('PATCH', `/${id}`, meta) as Promise<Publication>;
  }

  async remove(id: string): Promise<void> {
    await this.call('DELETE', `/${id}`);
  }

  private async call(method: RestRequest['method'], suffix: string, json?: unknown): Promise<unknown> {
    let res;
    try {
      res = await this.rest.request({ method, path: `/vaults/${this.vaultId}/publications${suffix}`, json });
    } catch (e) {
      if (e instanceof NetworkError) throw new PublishError('offline', e.message);
      throw e;
    }
    if (res.status >= 200 && res.status < 300) return res.status === 204 ? null : res.json();
    let body: ErrorBody = null;
    try {
      body = res.json() as ErrorBody;
    } catch {
      // не JSON — берём код ответа
    }
    throw new PublishError(body?.code ?? `http-${res.status}`, body?.error ?? `HTTP ${res.status}`);
  }
}
