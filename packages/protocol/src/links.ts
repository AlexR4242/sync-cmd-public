/** Открытый репозиторий проекта и инструкции для людей (спека публичного релиза 11). */
export const PROJECT_REPO = 'AlexR4242/sync-cmd-public';
export const PROJECT_URL = `https://github.com/${PROJECT_REPO}`;
export const GUIDE_URL = `${PROJECT_URL}/blob/main/docs/guide`;
export const GUIDE_PLUGIN_URL = `${GUIDE_URL}/plugin.md`;
export const GUIDE_INSTALL_URL = `${GUIDE_URL}/install.md`;

/** Действие ссылки obsidian://sync-cmd — плагин открывает по ней окно подключения. */
export const PAIR_LINK_ACTION = 'sync-cmd';

/** Ссылка, открывающая в Obsidian окно подключения с заполненными адресом и кодом. */
export function obsidianPairLink(server: string, code: string): string {
  return `obsidian://${PAIR_LINK_ACTION}?server=${encodeURIComponent(server)}&code=${encodeURIComponent(code)}`;
}

/** Страница подключения для QR: код — после «#», в журналы сервера он не попадает. */
export function connectPageUrl(origin: string, code: string): string {
  return `${origin.replace(/\/+$/, '')}/connect#${encodeURIComponent(code)}`;
}
