import { importState } from '@sync-cmd/engine';
import { afterEach, describe, expect, it } from 'vitest';
import { assertConverged, createWorld, type Device, type World } from '../src/index.js';

let w: World;
afterEach(async () => { await w?.closeWorld(); });

/** Chromium на Android при повреждении IndexedDB удаляет базу целиком (видели 23.09.2026 на эмуляторе). */
function loseState(d: Device): void {
  d.state.snapshot.map.clear();
  d.state.settings.map.clear();
  d.state.baseCache.map.clear();
  d.state.journal.items.clear();
}

async function seeded(): Promise<World> {
  const world = await createWorld({ devices: [{ name: 'PC', platform: 'windows' }, { name: 'Phone', platform: 'android' }] });
  world.device('PC').write('a.md', 'a1');
  world.device('PC').write('b.md', 'b1');
  world.device('PC').write('c.md', 'строка 1\nстрока 2\nстрока 3\n');
  await world.device('PC').sync();
  await world.device('Phone').sync();
  return world;
}

describe('потеря базы состояния на телефоне', () => {
  // Копия снимается после каждого успешного цикла; теряется то, что сделал следующий — прерванный — цикл:
  // он успел скачать чужое, выгрузить своё, а поверх выгруженного другое устройство уже что-то дописало.
  it('восстановление из копии прошлого цикла: без conflict-копий и без потерь', async () => {
    w = await seeded();
    const phone = w.device('Phone');
    const backup = phone.runner.exportState(); // после последнего успешного цикла

    phone.write('a.md', 'a1 + телефон'); // правка до прерванного цикла
    w.device('PC').write('b.md', 'b2');
    w.device('PC').delete('c.md');
    await w.device('PC').sync();
    await phone.sync(); // «прерванный» цикл: выгрузил a, скачал b2, удалил c — и Android его убил
    await w.device('PC').sync();
    w.device('PC').write('a.md', 'a1 + телефон + ПК'); // ПК дописал поверх выгруженного телефоном
    await w.device('PC').sync();

    await phone.runner.stop();
    loseState(phone);
    await importState(phone.state, backup);
    await phone.restart();
    await phone.sync();
    await w.device('PC').sync();

    expect(phone.conflicts).toHaveLength(0);
    expect(phone.files().filter((f) => f.includes('конфликт'))).toEqual([]);
    expect(phone.read('a.md')).toBe('a1 + телефон + ПК');
    expect(phone.read('b.md')).toBe('b2');
    expect(phone.read('c.md')).toBeNull();
    assertConverged(w.devices);
  });

  it('своя выгруженная версия — законная база: правки поверх неё с двух сторон сливаются', async () => {
    w = await seeded();
    const phone = w.device('Phone');
    const backup = phone.runner.exportState();

    phone.write('c.md', 'строка 1 с телефона\nстрока 2\nстрока 3\n');
    await phone.sync(); // выгрузил — и потерял состояние
    await w.device('PC').sync();
    w.device('PC').write('c.md', 'строка 1 с телефона\nстрока 2\nстрока 3 с ПК\n');
    await w.device('PC').sync();
    phone.write('c.md', 'строка 1 с телефона\nстрока 2 ещё с телефона\nстрока 3\n');

    await phone.runner.stop();
    loseState(phone);
    await importState(phone.state, backup);
    await phone.restart();
    await phone.sync();

    expect(phone.conflicts).toHaveLength(0);
    expect(phone.read('c.md')).toBe('строка 1 с телефона\nстрока 2 ещё с телефона\nстрока 3 с ПК\n');
  });

  it('без копии та же потеря даёт conflict-копию — от этого и защищаемся', async () => {
    w = await seeded();
    const phone = w.device('Phone');
    phone.write('a.md', 'правка телефона, не успевшая уехать');
    w.device('PC').write('a.md', 'правка ПК');
    await w.device('PC').sync();

    await phone.runner.stop();
    loseState(phone);
    await phone.restart();
    await phone.sync();

    expect(phone.conflicts.length).toBeGreaterThan(0);
  });
});
