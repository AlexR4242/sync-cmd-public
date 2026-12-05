import { afterEach, describe, expect, it } from 'vitest';
import { createWorld, type World } from '../src/index.js';

let w: World;
afterEach(async () => { await w?.closeWorld(); });

describe('время изменения скачанных файлов', () => {
  // Obsidian перечитывает appearance.json и настройки плагинов, только если время изменения файла
  // новее его собственного последнего сохранения. Настройки, записанные со временем исходного устройства,
  // оказывались «старее» и молча игнорировались — и на ПК, и на телефоне.
  it('файлы настроек записываются с текущим временем, заметки — со временем исходного устройства', async () => {
    const keepSourceMtime = (p: string) => !p.startsWith('.obsidian/');
    w = await createWorld({
      devices: [
        { name: 'PC', platform: 'windows', keepSourceMtime },
        { name: 'Phone', platform: 'android', keepSourceMtime },
      ],
    });
    const written = w.now();
    w.device('PC').write('.obsidian/appearance.json', '{"cssTheme":"Minimal"}');
    w.device('PC').write('Заметки/план.md', 'план');
    await w.device('PC').sync();

    w.tick(3_600_000);
    await w.device('Phone').sync();

    const phone = w.device('Phone').fs;
    expect((await phone.stat('.obsidian/appearance.json'))!.mtime).toBeGreaterThanOrEqual(written + 3_600_000);
    expect((await phone.stat('Заметки/план.md'))!.mtime).toBe(written);
  });

  it('без правила время исходного устройства сохраняется у всех файлов (CLI, зеркала)', async () => {
    w = await createWorld({ devices: [{ name: 'PC', platform: 'windows' }, { name: 'NAS', platform: 'windows' }] });
    const written = w.now();
    w.device('PC').write('.obsidian/appearance.json', '{}');
    await w.device('PC').sync();
    w.tick(60_000);
    await w.device('NAS').sync();
    expect((await w.device('NAS').fs.stat('.obsidian/appearance.json'))!.mtime).toBe(written);
  });
});

describe('одновременно созданные настройки плагина', () => {
  // Плагин, впервые включённый на двух устройствах, на каждом сразу пишет свои настройки по умолчанию.
  // Conflict-копию data.json Obsidian никогда не прочитает — это мусор в скрытой папке, а чьё-то значение
  // терялось. Настройки сливаются по ключам: у каждой стороны свои ключи, при споре — remote.
  it('data.json с двух устройств сливается по ключам, без conflict-копий', async () => {
    w = await createWorld({ devices: [{ name: 'PC', platform: 'windows' }, { name: 'Phone', platform: 'android' }] });
    w.device('PC').write('.obsidian/plugins/x/data.json', JSON.stringify({ lineWidth: 55, pcOnly: 1 }, null, 2));
    w.device('Phone').write('.obsidian/plugins/x/data.json', JSON.stringify({ lineWidth: 40, phoneOnly: 2 }, null, 2));
    await w.device('PC').sync();
    await w.device('Phone').sync();
    await w.device('PC').sync();

    for (const name of ['PC', 'Phone']) {
      expect(JSON.parse(w.device(name).read('.obsidian/plugins/x/data.json')!)).toEqual({ lineWidth: 55, pcOnly: 1, phoneOnly: 2 });
      expect(w.device(name).files().filter((f) => f.includes('конфликт'))).toEqual([]);
    }
  });

  it('заметки по-прежнему не сливаются вслепую: одновременно созданная заметка — conflict-копия', async () => {
    w = await createWorld({ devices: [{ name: 'PC', platform: 'windows' }, { name: 'Phone', platform: 'android' }] });
    w.device('PC').write('план.md', 'версия ПК');
    w.device('Phone').write('план.md', 'версия телефона');
    await w.device('PC').sync();
    await w.device('Phone').sync();
    expect(w.device('Phone').conflicts).toHaveLength(1);
  });
});

describe('правки настроек с двух сторон', () => {
  // Построчно такие правки конфликтуют (соседние строки), а посимвольное слияние «удаётся» и склеивает
  // значение одного ключа с другим: {"a":1,"b":1} + {"a":2} давало {"a":1,"b":2} — ни одно устройство так не писало.
  it('сливаются по ключам, а не посимвольно', async () => {
    w = await createWorld({ devices: [{ name: 'PC', platform: 'windows' }, { name: 'Phone', platform: 'android' }] });
    const path = '.obsidian/app.json';
    w.device('PC').write(path, '{\n  "a": 1\n}');
    await w.device('PC').sync();
    await w.device('Phone').sync();

    w.device('PC').write(path, '{\n  "a": 2\n}');
    w.device('Phone').write(path, '{\n  "a": 1,\n  "b": 1\n}');
    await w.device('PC').sync();
    await w.device('Phone').sync();
    await w.device('PC').sync();

    for (const name of ['PC', 'Phone']) expect({ name, v: JSON.parse(w.device(name).read(path)!) }).toEqual({ name, v: { a: 2, b: 1 } });
  });
});
