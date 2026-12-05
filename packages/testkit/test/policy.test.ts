import { afterEach, describe, expect, it } from 'vitest';
import { assertConverged, assertServerConsistent, createWorld, type World } from '../src/index.js';

let w: World;
afterEach(async () => { await w?.closeWorld(); });

describe('политика переносов: вложения только по Wi-Fi', () => {
  it('без Wi-Fi заметки ездят, вложения ждут; с Wi-Fi — доезжают', async () => {
    let wifi = false;
    w = await createWorld({ devices: [{ name: 'PC', platform: 'windows' }, { name: 'Phone', platform: 'android', allowBinary: () => wifi }] });
    w.device('PC').write('note.md', 'текст');
    w.device('PC').write('img.png', new Uint8Array([1, 2, 3]));
    await w.device('PC').sync();
    await w.device('Phone').sync();
    expect(w.device('Phone').read('note.md')).toBe('текст');
    expect(w.device('Phone').has('img.png')).toBe(false);
    expect(w.device('Phone').runner.status().pending).toBeGreaterThan(0);

    // Телефон сам сделал вложение офлайн от Wi-Fi: заметка уезжает, картинка ждёт.
    w.device('Phone').write('photo.jpg', new Uint8Array([9, 9]));
    w.device('Phone').write('todo.md', 'дела');
    await w.device('Phone').sync();
    await w.device('PC').sync();
    expect(w.device('PC').read('todo.md')).toBe('дела');
    expect(w.device('PC').has('photo.jpg')).toBe(false);

    wifi = true;
    await w.device('Phone').sync();
    await w.device('PC').sync();
    expect(w.device('Phone').has('img.png')).toBe(true);
    expect(w.device('PC').has('photo.jpg')).toBe(true);
    expect(w.device('Phone').runner.status().pending).toBe(0);
    assertConverged(w.devices);
    await assertServerConsistent(w);
  });
});

describe('мастер первого подключения', () => {
  async function seeded(policy: 'both' | 'server' | 'local'): Promise<World> {
    const world = await createWorld({ devices: [{ name: 'A', platform: 'windows' }] });
    world.device('A').write('same.md', 'одинаково');
    world.device('A').write('differs.md', 'версия сервера');
    await world.device('A').sync();
    const b = await world.addDevice({ name: 'B', platform: 'android', initialLink: policy });
    b.write('same.md', 'одинаково');
    b.write('differs.md', 'версия устройства');
    await b.sync();
    await world.device('A').sync();
    await b.sync();
    return world;
  }

  it('both: обе версии сохраняются', async () => {
    w = await seeded('both');
    expect(w.device('B').read('differs.md')).toBe('версия сервера');
    expect(w.device('B').conflicts).toHaveLength(1);
    expect(w.device('A').files().some((f) => f.startsWith('differs (конфликт B'))).toBe(true);
  });

  it('server: локальная версия уступает без копии', async () => {
    w = await seeded('server');
    expect(w.device('B').read('differs.md')).toBe('версия сервера');
    expect(w.device('B').conflicts).toHaveLength(0);
    expect(w.device('B').files()).toEqual(['differs.md', 'same.md']);
    assertConverged(w.devices);
  });

  it('local: версия устройства побеждает, старая — в истории сервера', async () => {
    w = await seeded('local');
    expect(w.device('A').read('differs.md')).toBe('версия устройства');
    expect(w.device('B').conflicts).toHaveLength(0);
    const versions = await w.db.selectFrom('oplog').select('seq').where('path', '=', 'differs.md').execute();
    expect(versions).toHaveLength(2);
    assertConverged(w.devices);
  });

  it('both: настройки .obsidian берутся с сервера без копий — на новом устройстве они всё равно свежие', async () => {
    w = await createWorld({ devices: [{ name: 'A', platform: 'windows' }] });
    w.device('A').write('.obsidian/app.json', '{"a":1}');
    w.device('A').write('.obsidian/core-plugins.json', '["x"]');
    await w.device('A').sync();
    const b = await w.addDevice({ name: 'B', platform: 'android', initialLink: 'both' });
    b.write('.obsidian/app.json', '{}');
    b.write('.obsidian/core-plugins.json', '[\n  "x"\n]');
    await b.sync();
    expect(b.read('.obsidian/app.json')).toBe('{"a":1}');
    expect(b.read('.obsidian/core-plugins.json')).toBe('["x"]');
    expect(b.conflicts).toHaveLength(0);
    expect(b.files().filter((f) => f.includes('конфликт'))).toEqual([]);
    await w.device('A').sync();
    expect(w.device('A').files().filter((f) => f.includes('конфликт'))).toEqual([]);
  });

  it('политика действует только при первом подключении', async () => {
    w = await createWorld({ devices: [{ name: 'A', platform: 'windows' }, { name: 'B', platform: 'android', initialLink: 'server' }] });
    w.device('A').write('n.md', 'v1');
    await w.device('A').sync(); await w.device('B').sync();
    w.device('A').write('n.md', 'v1 + A');
    w.device('B').write('n.md', 'v1 + B');
    await w.device('A').sync(); await w.device('B').sync();
    expect(w.device('B').conflicts).toHaveLength(1); // обычный конфликт → копия, а не молчаливая потеря
  });
});

describe('счётчик pending в статусе', () => {
  it('после успешного коммита conflict-копии и слитого файла ничего не «ждёт»', async () => {
    w = await createWorld({ devices: [{ name: 'A', platform: 'windows' }, { name: 'B', platform: 'android' }] });
    w.device('A').write('n.md', 'v1');
    w.device('A').write('m.md', 'a\nb\nc\n');
    await w.device('A').sync(); await w.device('B').sync();
    w.device('A').write('n.md', 'v1 + A'); w.device('A').write('m.md', 'A\nb\nc\n');
    w.device('B').write('n.md', 'v1 + B'); w.device('B').write('m.md', 'a\nb\nC\n');
    await w.device('A').sync(); await w.device('B').sync();
    expect(w.device('B').conflicts).toHaveLength(1);
    expect(w.device('B').read('m.md')).toBe('A\nb\nC\n');
    expect(w.device('B').runner.status().pending).toBe(0);
    expect(w.device('B').runner.status().waitingWifi).toBe(0);
  });

  it('отложенные по Wi-Fi считаются отдельно и без двойного счёта', async () => {
    w = await createWorld({ devices: [{ name: 'PC', platform: 'windows' }, { name: 'Phone', platform: 'android', allowBinary: () => false }] });
    w.device('PC').write('img.png', new Uint8Array([1, 2, 3]));
    await w.device('PC').sync();
    w.device('Phone').write('photo.jpg', new Uint8Array([9]));
    await w.device('Phone').sync();
    const st = w.device('Phone').runner.status();
    expect(st.waitingWifi).toBe(2);
    expect(st.pending).toBe(2);
  });
});
