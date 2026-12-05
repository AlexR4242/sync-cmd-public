import { z } from 'zod';

/** Канал событий: сервер шлёт только номер, содержимое клиент забирает через /changes. */
export type ServerEvent = { type: 'changed'; headSeq: number } | { type: 'ping' } | LiveServerEvent;
export type ClientEvent = { type: 'auth'; token: string } | { type: 'pong' } | LiveClientEvent;

// --- живое редактирование (спека, раздел 15) ---------------------------------------------
// Сервер не разбирает data: это байты Yjs/awareness (при E2EE — зашифрованные), base64.

/** Предел одного сообщения в base64 (~1 МиБ данных). */
export const LIVE_MAX_MESSAGE = 1_400_000;
/** Журнал комнаты больше этого — сервер просит участника прислать полное состояние. */
export const LIVE_LOG_LIMIT = 2 * 1024 * 1024;

const path = z.string().min(1).max(4096);
const data = z.string().max(LIVE_MAX_MESSAGE).regex(/^[A-Za-z0-9+/]*={0,2}$/, 'base64');
const peer = z.object({ id: z.string().min(1), name: z.string() });

export const LiveClientEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('live:join'), path }),
  z.object({ type: z.literal('live:leave'), path }),
  z.object({ type: z.literal('live:update'), path, data }),
  z.object({ type: z.literal('live:awareness'), path, data }),
  /** Полное состояние документа по запросу сервера (compact) — заменяет журнал комнаты. */
  z.object({ type: z.literal('live:state'), path, data }),
]);
export type LiveClientEvent = z.infer<typeof LiveClientEventSchema>;

export const LiveServerEventSchema = z.discriminatedUnion('type', [
  /**
   * Ответ на join: кто уже в комнате и журнал обновлений с момента её создания.
   * init — этому участнику поручено задать начальное состояние документа (комната новая):
   * без назначенного инициализатора два устройства вставили бы полный текст независимо и продублировали его.
   */
  z.object({ type: z.literal('live:peers'), path, peers: z.array(peer), updates: z.array(data), init: z.boolean() }),
  /** Инициализатор пропал, не прислав состояния — поручение переходит следующему. */
  z.object({ type: z.literal('live:init'), path }),
  z.object({ type: z.literal('live:joined'), path, peer }),
  z.object({ type: z.literal('live:left'), path, id: z.string().min(1) }),
  z.object({ type: z.literal('live:update'), path, from: z.string().min(1), data }),
  z.object({ type: z.literal('live:awareness'), path, from: z.string().min(1), data }),
  z.object({ type: z.literal('live:compact'), path }),
]);
export type LiveServerEvent = z.infer<typeof LiveServerEventSchema>;
export type LivePeer = z.infer<typeof peer>;

export const isLiveEvent = (e: { type: string }): boolean => e.type.startsWith('live:');
