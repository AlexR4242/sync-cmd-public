import { afterEach, describe, expect, it } from 'vitest';
import { createWorld, type World } from '../src/index.js';

let w: World;
afterEach(async () => { await w?.closeWorld(); });

describe('код плагинов в .obsidian', () => {
  // Две версии кода, поправленные с двух сторон, построчно слились бы в код, которого нет ни в одной
  // версии, — и он разошёлся бы по всем устройствам. Код, стили и манифесты плагинов и тем — только целиком.
  it('одновременно разные версии кода плагина: целиком одна из версий, вторая — рядом копией', async () => {
    w = await createWorld({ devices: [{ name: 'PC', platform: 'windows' }, { name: 'Phone', platform: 'android' }] });
    const path = '.obsidian/plugins/dataview/main.js';
    w.device('PC').write(path, 'строка 1\nстрока 2\nстрока 3\n');
    await w.device('PC').sync();
    await w.device('Phone').sync();

    w.device('PC').write(path, 'строка 1 из версии ПК\nстрока 2\nстрока 3\n');
    w.device('Phone').write(path, 'строка 1\nстрока 2\nстрока 3 из версии телефона\n');
    await w.device('PC').sync();
    await w.device('Phone').sync();
    await w.device('PC').sync();

    for (const name of ['PC', 'Phone']) expect(w.device(name).read(path)).toBe('строка 1 из версии ПК\nстрока 2\nстрока 3\n');
    expect(w.device('Phone').conflicts).toHaveLength(1);
  });

  it('настройки плагина при этом сливаются как обычно', async () => {
    w = await createWorld({ devices: [{ name: 'PC', platform: 'windows' }, { name: 'Phone', platform: 'android' }] });
    const path = '.obsidian/plugins/dataview/data.json';
    w.device('PC').write(path, '{\n  "a": 1,\n  "b": 1\n}');
    await w.device('PC').sync();
    await w.device('Phone').sync();
    w.device('PC').write(path, '{\n  "a": 2,\n  "b": 1\n}');
    w.device('Phone').write(path, '{\n  "a": 1,\n  "b": 2\n}');
    await w.device('PC').sync();
    await w.device('Phone').sync();
    await w.device('PC').sync();

    for (const name of ['PC', 'Phone']) expect(JSON.parse(w.device(name).read(path)!)).toEqual({ a: 2, b: 2 });
    expect(w.device('Phone').conflicts).toHaveLength(0);
  });
});
