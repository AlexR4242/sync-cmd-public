import { DEFAULT_EXCLUDES } from '@sync-cmd/engine';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorld, type World } from '../src/index.js';

let w: World;
afterEach(async () => { await w?.closeWorld(); });

describe('исключения работают в обе стороны', () => {
  // Исключение означает «этот путь на этом устройстве не синхронизируется»: ни выгрузка, ни приём.
  // Раньше исключённый путь не уезжал, но приезжал — и затирал локальную версию.
  it('исключённый путь не скачивается и не затирает локальную версию', async () => {
    w = await createWorld({
      devices: [
        { name: 'PC', platform: 'windows' },
        { name: 'Phone', platform: 'android', excludes: [...DEFAULT_EXCLUDES, '.obsidian/appearance.json'] },
      ],
    });
    w.device('PC').write('.obsidian/appearance.json', '{"cssTheme":"Minimal"}');
    await w.device('PC').sync();
    w.device('Phone').write('.obsidian/appearance.json', '{"cssTheme":""}');
    await w.device('Phone').sync();
    await w.device('PC').sync();

    expect(w.device('Phone').read('.obsidian/appearance.json')).toBe('{"cssTheme":""}');
    expect(w.device('PC').read('.obsidian/appearance.json')).toBe('{"cssTheme":"Minimal"}');
    expect(w.device('Phone').conflicts).toHaveLength(0);
  });

  it('путь, исключённый после синхронизации, перестаёт принимать изменения', async () => {
    w = await createWorld({ devices: [{ name: 'PC', platform: 'windows' }] });
    w.device('PC').write('.obsidian/community-plugins.json', '["a","b"]');
    await w.device('PC').sync();
    const phone = await w.addDevice({ name: 'Phone', platform: 'android', excludes: [...DEFAULT_EXCLUDES, '.obsidian/community-plugins.json'] });
    // До исключения файл у телефона уже был (например, приехал со старой версией настроек).
    phone.write('.obsidian/community-plugins.json', '["a","b"]');
    await phone.sync();

    w.device('PC').write('.obsidian/community-plugins.json', '["a","b","c"]');
    await w.device('PC').sync();
    await phone.sync();

    expect(phone.read('.obsidian/community-plugins.json')).toBe('["a","b"]');
  });

  // Исключили то, что уже синхронизировалось (например, выключили «Синхронизировать папку .obsidian»):
  // файлы по-прежнему на диске, просто больше не видны движку. Это не удаление — иначе выключение
  // настройки на телефоне стёрло бы настройки на всех остальных устройствах.
  it('исключили уже синхронизированное — у других устройств ничего не удаляется', async () => {
    w = await createWorld({ devices: [{ name: 'PC', platform: 'windows' }, { name: 'Phone', platform: 'android' }] });
    w.device('PC').write('.obsidian/app.json', '{"a":1}');
    w.device('PC').write('Заметки/общая.md', 'текст');
    await w.device('PC').sync();
    await w.device('Phone').sync();

    await w.device('Phone').restart({ syncObsidianDir: false });
    await w.device('Phone').sync();
    await w.device('PC').sync();

    expect(w.device('PC').read('.obsidian/app.json')).toBe('{"a":1}');
    expect(w.device('Phone').read('.obsidian/app.json')).toBe('{"a":1}');

    // И папку с исключённым внутри удалили целиком — удаление исключённого тоже не уезжает.
    await w.device('Phone').restart({ excludes: [...DEFAULT_EXCLUDES, 'Заметки/общая.md'] });
    await w.device('Phone').sync();
    w.device('Phone').delete('Заметки/общая.md');
    await w.device('Phone').sync();
    await w.device('PC').sync();
    expect(w.device('PC').read('Заметки/общая.md')).toBe('текст');
  });

  it('удалили папку, где лежит исключённое: уезжает удаление только неисключённого', async () => {
    w = await createWorld({ devices: [{ name: 'PC', platform: 'windows' }, { name: 'Phone', platform: 'android' }] });
    w.device('PC').write('Папка/общая.md', 'общая');
    w.device('PC').write('Папка/личная.md', 'личная');
    await w.device('PC').sync();
    await w.device('Phone').sync();
    await w.device('Phone').restart({ excludes: [...DEFAULT_EXCLUDES, 'Папка/личная.md'] });
    await w.device('Phone').sync();

    w.device('Phone').delete('Папка');
    await w.device('Phone').sync();
    await w.device('PC').sync();

    expect(w.device('PC').has('Папка/общая.md')).toBe(false);
    expect(w.device('PC').read('Папка/личная.md')).toBe('личная');
  });

  it('папка с исключённым внутри изменилась (например, её вернули переименованием) — исключённое не удаляется', async () => {
    w = await createWorld({ devices: [{ name: 'PC', platform: 'windows' }, { name: 'Phone', platform: 'android' }] });
    w.device('PC').write('Папка/общая.md', 'общая');
    w.device('PC').write('Папка/личная.md', 'личная');
    await w.device('PC').sync();
    await w.device('Phone').sync();
    await w.device('Phone').restart({ excludes: [...DEFAULT_EXCLUDES, 'Папка/личная.md'] });
    await w.device('Phone').sync();

    w.device('Phone').runner.markDirty('Папка'); // так движку сообщают о папке, появившейся под этим именем
    await w.device('Phone').sync();
    await w.device('PC').sync();

    expect(w.device('PC').read('Папка/личная.md')).toBe('личная');
    expect(w.device('PC').read('Папка/общая.md')).toBe('общая');
  });

  it('правка исключённого пути не уезжает, даже если о ней сообщили движку напрямую', async () => {
    w = await createWorld({ devices: [{ name: 'PC', platform: 'windows' }, { name: 'Phone', platform: 'android', excludes: [...DEFAULT_EXCLUDES, 'local.json'] }] });
    await w.device('Phone').sync(); // первый цикл — полный; дальше движок смотрит только на помеченные пути
    w.device('Phone').write('local.json', 'только для телефона');
    await w.device('Phone').sync();
    await w.device('PC').sync();
    expect(w.device('PC').has('local.json')).toBe(false);
  });

  // Пока путь был исключён, его правки с других устройств пролистывались вместе с oplog. Когда исключение
  // сняли, их уже нет «впереди» — без сверки с сервером устройство так и жило бы со старой версией.
  it('исключение сняли — изменения, сделанные за это время на других устройствах, доезжают', async () => {
    w = await createWorld({ devices: [{ name: 'PC', platform: 'windows' }, { name: 'Phone', platform: 'android' }] });
    w.device('PC').write('.obsidian/app.json', '{\n  "a": 1\n}');
    w.device('PC').write('.obsidian/hotkeys.json', '{}');
    await w.device('PC').sync();
    await w.device('Phone').sync();

    await w.device('Phone').restart({ syncObsidianDir: false });
    await w.device('Phone').sync();
    w.device('PC').write('.obsidian/app.json', '{\n  "a": 2\n}');
    w.device('PC').write('.obsidian/hotkeys.json', '{"x":1}');
    w.device('PC').write('.obsidian/graph.json', '{"новый":true}');
    await w.device('PC').sync();
    w.device('Phone').write('.obsidian/app.json', '{\n  "a": 1,\n  "b": 1\n}'); // своя правка, пока было исключено
    await w.device('Phone').sync();
    expect(w.device('Phone').read('.obsidian/hotkeys.json')).toBe('{}');

    await w.device('Phone').restart({ syncObsidianDir: true });
    await w.device('Phone').sync();
    await w.device('PC').sync();

    expect(w.device('Phone').read('.obsidian/hotkeys.json')).toBe('{"x":1}');
    expect(w.device('Phone').read('.obsidian/graph.json')).toBe('{"новый":true}');
    for (const name of ['PC', 'Phone']) expect(JSON.parse(w.device(name).read('.obsidian/app.json')!)).toEqual({ a: 2, b: 1 });
  });

  it('сверку с сервером после снятия исключения оборвала сеть — она повторяется, а не теряется', async () => {
    w = await createWorld({ devices: [{ name: 'PC', platform: 'windows' }, { name: 'Phone', platform: 'android' }] });
    w.device('PC').write('.obsidian/hotkeys.json', '{}');
    await w.device('PC').sync();
    await w.device('Phone').sync();
    await w.device('Phone').restart({ syncObsidianDir: false });
    await w.device('Phone').sync();
    w.device('PC').write('.obsidian/hotkeys.json', '{"x":1}');
    await w.device('PC').sync();
    await w.device('Phone').sync(); // правка ПК пролистана, пока путь исключён

    await w.device('Phone').restart({ syncObsidianDir: true });
    w.device('Phone').faults.dropEveryNth = 2; // состояние сервера получено, скачивание оборвалось
    await w.device('Phone').runner.runOnce();
    expect(w.device('Phone').runner.status().state).toBe('offline');
    w.device('Phone').faults.dropEveryNth = undefined;
    await w.device('Phone').sync();

    expect(w.device('Phone').read('.obsidian/hotkeys.json')).toBe('{"x":1}');
  });

  it('релизы Sync.CMD доезжают и до устройства, где синхронизация .obsidian выключена', async () => {
    const RELEASE = '.obsidian/sync-cmd/release/**';
    w = await createWorld({ devices: [{ name: 'PC', platform: 'windows' }, { name: 'Phone', platform: 'android' }] });
    await w.device('Phone').restart({ syncObsidianDir: false, alwaysInclude: [RELEASE] });
    w.device('PC').write('.obsidian/app.json', '{"a":1}');
    w.device('PC').write('.obsidian/sync-cmd/release/0.4.2/main.js', 'код 0.4.2');
    w.device('PC').write('.obsidian/sync-cmd/release/0.4.2/release.json', '{}');
    await w.device('PC').sync();
    await w.device('Phone').sync();

    expect(w.device('Phone').read('.obsidian/sync-cmd/release/0.4.2/main.js')).toBe('код 0.4.2');
    expect(w.device('Phone').has('.obsidian/app.json')).toBe(false);

    // Публикация новой версии убирает старую — удаление тоже доезжает.
    w.device('PC').delete('.obsidian/sync-cmd/release/0.4.2');
    w.device('PC').write('.obsidian/sync-cmd/release/0.4.3/main.js', 'код 0.4.3');
    await w.device('PC').sync();
    await w.device('Phone').sync();
    expect(w.device('Phone').has('.obsidian/sync-cmd/release/0.4.2/main.js')).toBe(false);
    expect(w.device('Phone').read('.obsidian/sync-cmd/release/0.4.3/main.js')).toBe('код 0.4.3');
  });

  it('удаление исключённого пути на другом устройстве его не удаляет', async () => {
    w = await createWorld({ devices: [{ name: 'PC', platform: 'windows' }] });
    w.device('PC').write('local.json', 'настройка ПК');
    await w.device('PC').sync();
    const phone = await w.addDevice({ name: 'Phone', platform: 'android', excludes: [...DEFAULT_EXCLUDES, 'local.json'] });
    phone.write('local.json', 'своя настройка');
    await phone.sync();

    w.device('PC').delete('local.json');
    await w.device('PC').sync();
    await phone.sync();

    expect(phone.read('local.json')).toBe('своя настройка');
  });
});

describe('движок сообщает, какие пути записал с сервера', () => {
  // Нужно приложению: Obsidian не перечитывает свои настройки сам (на телефоне — вообще никакие),
  // плагин должен знать, что именно поменялось на диске из-за других устройств.
  it('скачанные, удалённые и переименованные пути попадают в onRemoteApplied, свои — нет', async () => {
    w = await createWorld({ devices: [{ name: 'PC', platform: 'windows' }, { name: 'Phone', platform: 'android' }] });
    w.device('PC').write('a.md', 'a');
    w.device('PC').write('b.md', 'b');
    w.device('PC').write('c.md', 'c');
    await w.device('PC').sync();
    await w.device('Phone').sync();
    expect(w.device('Phone').applied.flat().sort()).toEqual(['a.md', 'b.md', 'c.md']);

    w.device('Phone').applied.length = 0;
    w.device('Phone').write('mine.md', 'своё');
    w.device('PC').delete('b.md');
    w.device('PC').rename('c.md', 'd.md');
    await w.device('PC').sync();
    await w.device('Phone').sync();

    expect(w.device('Phone').applied.flat().sort()).toEqual(['b.md', 'c.md', 'd.md']);
    expect(w.device('PC').applied.flat()).not.toContain('a.md');
  });
});
