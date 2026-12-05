import { describe, expect, it } from 'vitest';
import { GUIDE_PLUGIN_URL, connectPageUrl, obsidianPairLink } from './links.js';

describe('ссылки подключения', () => {
  it('obsidian://sync-cmd с адресом и кодом', () => {
    expect(obsidianPairLink('https://sync.example.ru', 'ABCD2345')).toBe('obsidian://sync-cmd?server=https%3A%2F%2Fsync.example.ru&code=ABCD2345');
  });
  it('страница подключения: код после #', () => {
    expect(connectPageUrl('https://sync.example.ru', 'ABCD2345')).toBe('https://sync.example.ru/connect#ABCD2345');
    expect(connectPageUrl('https://sync.example.ru/', 'ABCD2345')).toBe('https://sync.example.ru/connect#ABCD2345');
  });
  it('инструкция лежит в открытом репозитории', () => {
    expect(GUIDE_PLUGIN_URL).toBe('https://github.com/AlexR4242/sync-cmd-public/blob/main/docs/guide/plugin.md');
  });
});
