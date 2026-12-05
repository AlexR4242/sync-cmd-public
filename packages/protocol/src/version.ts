export const PROTOCOL_VERSION = 1;
export const PROTOCOL_HEADER = 'x-protocol-version';
/** Для WebSocket из браузера/WebView (заголовки недоступны) версия передаётся субпротоколом. */
export const WS_SUBPROTOCOL = `synccmd.v${PROTOCOL_VERSION}`;
