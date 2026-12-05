import { afterEach, describe, expect, it } from 'vitest';
import { assertConverged, assertServerConsistent, createWorld, type World } from '../src/index.js';

let w: World;
afterEach(async () => { await w?.closeWorld(); });

/** Роли живого редактирования: пока заметка открыта на двух устройствах, у пути один писатель. */
describe('роли живого редактирования в движке', () => {
  async function seeded(): Promise<World> {
    const world = await createWorld({ devices: [{ name: 'A', platform: 'windows' }, { name: 'B', platform: 'android' }] });
    world.device('A').write('n.md', 'v1');
    await world.device('A').sync();
    await world.device('B').sync();
    world.device('A').runner.setLiveRole('n.md', 'leader');
    world.device('B').runner.setLiveRole('n.md', 'follower');
    return world;
  }
  const versions = async (world: World) =>
    world.db.selectFrom('oplog').select(['seq', 'device_id']).where('path', '=', 'n.md').orderBy('seq').execute();

  it('оба сошлись к одному тексту (CRDT) → на сервере пишет только ведущий, копий нет', async () => {
    w = await seeded();
    const a = w.device('A'); const b = w.device('B');
    a.write('n.md', 'v2 — одинаково'); b.write('n.md', 'v2 — одинаково');
    await b.sync(); // ведомый первым: ничего не выгружает
    expect((await versions(w))).toHaveLength(1);
    await a.sync(); await b.sync();
    const vs = await versions(w);
    expect(vs).toHaveLength(2);
    expect(new Set(vs.map((v) => v.device_id)).size).toBe(1);
    expect(b.conflicts).toHaveLength(0);
    assertConverged(w.devices);
    await assertServerConsistent(w);
  });

  it('ведомый ещё не сошёлся: серверная версия откладывается, диск не тронут; сошёлся → adopt', async () => {
    w = await seeded();
    const a = w.device('A'); const b = w.device('B');
    a.write('n.md', 'v2'); await a.sync();
    b.write('n.md', 'v2 (ещё печатается)');
    await b.sync();
    expect(b.read('n.md')).toBe('v2 (ещё печатается)'); // диск не тронут
    expect((await versions(w))).toHaveLength(2); // ничего не выгружено
    expect(b.conflicts).toHaveLength(0);
    b.write('n.md', 'v2'); // редактор сошёлся, Obsidian сохранил
    await b.sync();
    expect((await versions(w))).toHaveLength(2);
    assertConverged(w.devices);
  });

  it('ведомый вышел из комнаты с расхождением → правка уезжает, у ведущего слияние без копии', async () => {
    w = await seeded();
    const a = w.device('A'); const b = w.device('B');
    a.runner.setLiveRole('n.md', null); b.runner.setLiveRole('n.md', null);
    a.write('n.md', 'строка 1\nстрока 2\n'); await a.sync(); await b.sync(); // общий base у обоих
    a.runner.setLiveRole('n.md', 'leader'); b.runner.setLiveRole('n.md', 'follower');
    a.write('n.md', 'строка 1 (A)\nстрока 2\n'); await a.sync();
    b.write('n.md', 'строка 1\nстрока 2 (B)\n'); await b.sync(); // ведомый: base = версия A, диск не тронут
    b.runner.setLiveRole('n.md', null); // заметка закрыта на B
    await b.sync(); await a.sync(); await b.sync();
    expect(a.read('n.md')).toBe('строка 1 (A)\nстрока 2 (B)\n');
    expect(a.conflicts).toHaveLength(0); expect(b.conflicts).toHaveLength(0);
    assertConverged(w.devices);
    await assertServerConsistent(w);
  });

  it('ведущий ушёл → ведомый становится ведущим и выгружает накопленное', async () => {
    w = await seeded();
    const a = w.device('A'); const b = w.device('B');
    b.write('n.md', 'v1 + правка B'); await b.sync();
    expect((await versions(w))).toHaveLength(1);
    a.runner.setLiveRole('n.md', null);
    b.runner.setLiveRole('n.md', 'leader');
    await b.sync(); await a.sync();
    expect(a.read('n.md')).toBe('v1 + правка B');
    assertConverged(w.devices);
  });

  it('снятие роли само помечает путь и запускает цикл', async () => {
    w = await seeded();
    const b = w.device('B');
    b.write('n.md', 'v1 + B'); await b.sync();
    b.runner.setLiveRole('n.md', null);
    expect(b.runner.status().pending).toBeGreaterThan(0);
  });
});
