import { NetworkError } from '@sync-cmd/engine';
import { DEFAULT_GC, runGc } from '@sync-cmd/server/src/gc.js';
import { afterEach, describe, expect, it } from 'vitest';
import { assertConverged, assertNothingLost, assertServerBlind, assertServerConsistent, createWorld, type DeviceOptions, type World } from '../src/index.js';

/** Один и тот же набор сценариев гоняется в обычном режиме и с E2EE. */
export function defineRunnerSuite(e2ee: boolean): void {
let w: World;
afterEach(async () => { await w?.closeWorld(); });

const mk = (devices: DeviceOptions[]) => createWorld({ devices, e2ee });

async function syncAll(...names: string[]): Promise<void> {
  for (const n of names) await w.device(n).sync();
}

/** Пути на сервере в открытом виде (при E2EE — расшифрованные). */
async function serverPaths(table: 'entries' | 'oplog' = 'entries'): Promise<string[]> {
  const rows = await w.db.selectFrom(table).select('path').execute();
  return Promise.all(rows.map((r) => w.cipher.fromWire(r.path)));
}

async function checkAll(): Promise<void> {
  assertConverged(w.devices.filter((d) => !d.faults.offline));
  await assertNothingLost(w);
  await assertServerConsistent(w);
  if (e2ee) {
    const paths = (await w.db.selectFrom('entries').select('path').execute()).map((e) => e.path);
    const secrets = [...w.written, ...w.devices.flatMap((d) => d.files())].filter((s) => s.length >= 4);
    assertServerBlind(w, secrets, paths);
  }
}

describe('базовые потоки', () => {
  it('создать на A → появилось на B, с тем же mtime', async () => {
    w = await mk([{ name: 'A', platform: 'windows' }, { name: 'B', platform: 'android' }]);
    w.device('A').fs.userWrite('Заметки/первая.md', '# Привет', 1_700_000_000_000);
    w.device('A').runner.markDirty('Заметки/первая.md');
    await syncAll('A', 'B');
    expect(w.device('B').read('Заметки/первая.md')).toBe('# Привет');
    expect((await w.device('B').fs.stat('Заметки/первая.md'))!.mtime).toBe(1_700_000_000_000);
    await checkAll();
  });

  it('изменить на B → на A; удалить на A → на B', async () => {
    w = await mk([{ name: 'A', platform: 'windows' }, { name: 'B', platform: 'macos' }]);
    w.device('A').write('a.md', 'v1');
    await syncAll('A', 'B');
    w.device('B').write('a.md', 'v2');
    await syncAll('B', 'A');
    expect(w.device('A').read('a.md')).toBe('v2');
    w.device('A').delete('a.md');
    await syncAll('A', 'B');
    expect(w.device('B').has('a.md')).toBe(false);
    await checkAll();
  });

  it('переименование папки из 3 файлов: 3 rename в oplog и ни одного нового блоба', async () => {
    w = await mk([{ name: 'A', platform: 'windows' }, { name: 'B', platform: 'android' }]);
    for (const i of [1, 2, 3]) w.device('A').write(`d/${i}.md`, `файл ${i}`);
    await syncAll('A', 'B');
    const blobsBefore = (await w.db.selectFrom('blobs').selectAll().execute()).length;
    w.device('A').rename('d', 'e');
    await syncAll('A', 'B');
    const renames = await w.db.selectFrom('oplog').select('op').where('op', '=', 'rename').execute();
    expect(renames).toHaveLength(3);
    expect((await w.db.selectFrom('blobs').selectAll().execute()).length).toBe(blobsBefore);
    expect(w.device('B').files()).toEqual(['e/1.md', 'e/2.md', 'e/3.md']);
    await checkAll();
  });

  it('эхо: после скачивания на B цикл B ничего не заливает', async () => {
    w = await mk([{ name: 'A', platform: 'windows' }, { name: 'B', platform: 'android' }]);
    w.device('A').write('a.md', 'x');
    await syncAll('A', 'B');
    const head = (await w.db.selectFrom('vaults').select('head_seq').executeTakeFirstOrThrow()).head_seq;
    await w.device('B').runner.fullRescan();
    await w.device('B').runner.fullRescan();
    expect((await w.db.selectFrom('vaults').select('head_seq').executeTakeFirstOrThrow()).head_seq).toBe(head);
  });

  it('пустая папка синхронизируется', async () => {
    w = await mk([{ name: 'A', platform: 'windows' }, { name: 'B', platform: 'android' }]);
    await w.device('A').fs.mkdir('Проекты/Пустая');
    await w.device('A').runner.fullRescan();
    await syncAll('B');
    expect(await w.device('B').fs.stat('Проекты/Пустая')).toMatchObject({ kind: 'dir' });
  });

  // Удаление папки приходит одной пачкой: сама папка и её файлы. Если папку обработать раньше файлов,
  // она ещё не пуста и остаётся на диске — пустой и уже неизвестной движку; следующий полный проход
  // выгружает её как новую, и удалённая папка возвращается на все устройства.
  it('удалённая папка удаляется и у других, а не возвращается пустой', async () => {
    w = await mk([{ name: 'A', platform: 'windows' }, { name: 'B', platform: 'android' }]);
    w.device('A').write('Проект/Планы/a.md', 'a');
    w.device('A').write('Проект/b.md', 'b');
    await syncAll('A', 'B');

    w.device('A').delete('Проект');
    await syncAll('A', 'B');
    expect(await w.device('B').fs.stat('Проект')).toBeNull();

    await w.device('B').restart(); // полный проход
    await syncAll('B', 'A');
    expect(await w.device('A').fs.stat('Проект')).toBeNull();
    const live = await w.db.selectFrom('entries').select('path').where('deleted', '=', 0).execute();
    expect((await Promise.all(live.map((r) => w.cipher.fromWire(r.path)))).filter((p) => p.startsWith('Проект'))).toEqual([]);
    await checkAll();
  });
});

describe('конфликты', () => {
  const base = '# Покупки\n- молоко\n- хлеб\n';

  it('«Покупки»: разные места сливаются автоматически на всех устройствах', async () => {
    w = await mk([{ name: 'Ноутбук', platform: 'windows' }, { name: 'Телефон', platform: 'android' }, { name: 'Mac', platform: 'macos' }]);
    w.device('Ноутбук').write('Покупки.md', base);
    await syncAll('Ноутбук', 'Телефон', 'Mac');
    // Оба офлайн правят.
    w.device('Ноутбук').write('Покупки.md', '# Покупки\n- молоко\n- хлеб\n- сыр\n');
    w.device('Телефон').write('Покупки.md', '# Покупки\n- молоко\n- яблоки\n- хлеб\n');
    await syncAll('Ноутбук', 'Телефон', 'Ноутбук', 'Mac');
    const expected = '# Покупки\n- молоко\n- яблоки\n- хлеб\n- сыр\n';
    for (const d of w.devices) expect(d.read('Покупки.md'), d.name).toBe(expected);
    expect(w.devices.flatMap((d) => d.conflicts)).toHaveLength(0);
    await checkAll();
  });

  it('та же строка: remote побеждает, локальная версия — в копии с именем устройства, обе версии везде', async () => {
    w = await mk([{ name: 'Ноутбук', platform: 'windows' }, { name: 'Телефон', platform: 'android' }]);
    w.device('Ноутбук').write('Покупки.md', base);
    await syncAll('Ноутбук', 'Телефон');
    w.device('Ноутбук').write('Покупки.md', base.replace('хлеб', 'хлеб чёрный'));
    w.device('Телефон').write('Покупки.md', base.replace('хлеб', 'хлеб белый'));
    await syncAll('Ноутбук', 'Телефон', 'Ноутбук');
    const phone = w.device('Телефон');
    expect(phone.read('Покупки.md')).toContain('хлеб чёрный');
    const copies = phone.files().filter((f) => f.startsWith('Покупки (конфликт Телефон '));
    expect(copies).toHaveLength(1);
    expect(phone.read(copies[0]!)).toContain('хлеб белый');
    expect(phone.conflicts).toEqual([{ path: 'Покупки.md', copyPath: copies[0] }]);
    expect(w.device('Ноутбук').files()).toEqual(phone.files());
    await checkAll();
  });

  it('удалил на A, дописал на B → заметка воскресает с правкой', async () => {
    w = await mk([{ name: 'A', platform: 'windows' }, { name: 'B', platform: 'android' }]);
    w.device('A').write('n.md', 'base');
    await syncAll('A', 'B');
    w.device('A').delete('n.md');
    w.device('B').write('n.md', 'base + правка');
    await syncAll('A', 'B', 'A');
    expect(w.device('A').read('n.md')).toBe('base + правка');
    expect(w.device('B').read('n.md')).toBe('base + правка');
    await checkAll();
  });

  it('дописал на A, удалил на B → remote (правка) побеждает', async () => {
    w = await mk([{ name: 'A', platform: 'windows' }, { name: 'B', platform: 'android' }]);
    w.device('A').write('n.md', 'base');
    await syncAll('A', 'B');
    w.device('A').write('n.md', 'base + правка');
    w.device('B').delete('n.md');
    await syncAll('A', 'B');
    expect(w.device('B').read('n.md')).toBe('base + правка');
    await checkAll();
  });

  it('оба создали один путь с разным содержимым → conflict-копия без base', async () => {
    w = await mk([{ name: 'A', platform: 'windows' }, { name: 'B', platform: 'android' }]);
    w.device('A').write('same.md', 'от A');
    w.device('B').write('same.md', 'от B');
    await syncAll('A', 'B', 'A');
    expect(w.device('B').read('same.md')).toBe('от A');
    expect(w.device('B').conflicts).toHaveLength(1);
    await checkAll();
  });

  it('бинарные файлы не сливаются — только копия', async () => {
    w = await mk([{ name: 'A', platform: 'windows' }, { name: 'B', platform: 'android' }]);
    w.device('A').write('img.png', new Uint8Array([1, 2, 3]));
    await syncAll('A', 'B');
    w.device('A').write('img.png', new Uint8Array([1, 2, 3, 4]));
    w.device('B').write('img.png', new Uint8Array([9]));
    await syncAll('A', 'B', 'A');
    expect(w.device('B').conflicts).toHaveLength(1);
    expect(w.device('B').files().filter((f) => f.startsWith('img (конфликт'))).toHaveLength(1);
    await checkAll();
  });
});

describe('платформы', () => {
  it('коллизия регистра с Android → локальное переименование, vault представим на Windows', async () => {
    w = await mk([{ name: 'Win', platform: 'windows' }, { name: 'Droid', platform: 'android' }]);
    w.device('Win').write('Note.md', 'первая');
    await syncAll('Win', 'Droid');
    w.device('Droid').write('note.md', 'вторая');
    await syncAll('Droid', 'Win');
    const droidFiles = w.device('Droid').files();
    expect(droidFiles).toContain('Note.md');
    expect(droidFiles).toContain('note (коллизия регистра).md');
    expect(w.device('Win').files()).toEqual(droidFiles);
    expect(w.device('Win').read('note (коллизия регистра).md')).toBe('вторая');
    await checkAll();
  });

  it('коллизия регистра папки с Android: папка и файл внутри переезжают согласованно', async () => {
    w = await mk([{ name: 'Win', platform: 'windows' }, { name: 'Droid', platform: 'android' }]);
    w.device('Win').write('Заметки/первая.md', 'с Windows');
    await syncAll('Win', 'Droid');
    w.device('Droid').write('заметки/первая.md', 'с Android');
    await syncAll('Droid', 'Win', 'Droid');
    expect(w.device('Droid').statuses.filter((s) => s.state === 'error')).toEqual([]);
    const files = w.device('Droid').files();
    expect(files).toContain('Заметки/первая.md');
    expect(files.some((f) => f.startsWith('заметки (коллизия регистра)/'))).toBe(true);
    expect(w.device('Win').files()).toEqual(files);
    await checkAll();
  });

  it('NFD-имя с macOS приходит на Windows в NFC, дублей нет', async () => {
    w = await mk([{ name: 'Mac', platform: 'macos' }, { name: 'Win', platform: 'windows' }]);
    w.device('Mac').write('йё.md', 'йё'); // Mac сохранит как NFD
    await syncAll('Mac', 'Win');
    expect(await serverPaths()).toEqual(['йё.md']);
    expect(w.device('Win').files()).toEqual(['йё.md']);
    w.device('Win').write('йё.md', 'правка с Windows');
    await syncAll('Win', 'Mac');
    expect(w.device('Mac').read('йё.md')).toBe('правка с Windows');
    expect(w.device('Mac').files()).toHaveLength(1);
    await checkAll();
  });

  it('недопустимое на Windows имя пропускается там и живёт на остальных', async () => {
    w = await mk([{ name: 'Droid', platform: 'android' }, { name: 'Win', platform: 'windows' }]);
    w.device('Droid').write('Что?.md', 'вопрос');
    await syncAll('Droid', 'Win');
    expect(w.device('Win').has('Что?.md')).toBe(false);
    expect(await serverPaths()).toEqual(['Что?.md']);
    await assertNothingLost(w);
  });
});

describe('правила и большие файлы', () => {
  it('.obsidian/workspace.json не уезжает, app.json — уезжает', async () => {
    w = await mk([{ name: 'A', platform: 'windows' }, { name: 'B', platform: 'android' }]);
    w.device('A').write('.obsidian/workspace.json', '{"layout":1}');
    w.device('A').write('.obsidian/app.json', '{"theme":"dark"}');
    await syncAll('A', 'B');
    expect(w.device('B').has('.obsidian/workspace.json')).toBe(false);
    expect(w.device('B').read('.obsidian/app.json')).toBe('{"theme":"dark"}');
  });

  it('файл больше порога на телефоне не скачивается и не считается удалённым', async () => {
    w = await mk([{ name: 'PC', platform: 'windows' }, { name: 'Phone', platform: 'android', maxFileBytes: 100 }]);
    w.device('PC').write('big.bin', new Uint8Array(500).fill(1));
    w.device('PC').write('small.md', 'ok');
    await syncAll('PC', 'Phone');
    expect(w.device('Phone').has('big.bin')).toBe(false);
    expect(w.device('Phone').read('small.md')).toBe('ok');
    await w.device('Phone').runner.fullRescan();
    await syncAll('PC');
    expect(w.device('PC').has('big.bin')).toBe(true);
    await assertServerConsistent(w);
  });
});

describe('сбои и восстановление', () => {
  it('офлайн: правки накапливаются, после выхода в сеть доезжают', async () => {
    w = await mk([{ name: 'A', platform: 'windows' }, { name: 'B', platform: 'android' }]);
    w.device('A').offline();
    w.device('A').write('off.md', 'написано офлайн');
    await w.device('A').sync();
    expect(w.device('A').runner.status().state).toBe('offline');
    w.device('A').online();
    await syncAll('A', 'B');
    expect(w.device('B').read('off.md')).toBe('написано офлайн');
    await checkAll();
  });

  it('перезапуск движка посреди работы: состояние переживает, дублей нет', async () => {
    w = await mk([{ name: 'A', platform: 'windows' }, { name: 'B', platform: 'android' }]);
    w.device('A').write('a.md', 'x');
    await syncAll('A', 'B');
    await w.device('B').restart();
    w.device('B').write('b.md', 'y');
    await syncAll('B', 'A');
    const head = (await w.db.selectFrom('vaults').select('head_seq').executeTakeFirstOrThrow()).head_seq;
    await w.device('B').runner.fullRescan();
    expect((await w.db.selectFrom('vaults').select('head_seq').executeTakeFirstOrThrow()).head_seq).toBe(head);
    await checkAll();
  });

  it('обрыв после коммита (ответ потерян): повтор не создаёт дублей', async () => {
    w = await mk([{ name: 'A', platform: 'windows' }, { name: 'B', platform: 'android' }]);
    w.device('A').write('a.md', 'x');
    w.device('A').faults.dropEveryNth = 1;
    w.device('A').faults.dropAfter = true;
    await w.device('A').runner.runOnce().catch(() => undefined);
    w.device('A').faults.dropEveryNth = undefined;
    w.device('A').faults.dropAfter = false;
    await syncAll('A', 'B');
    expect((await serverPaths('oplog')).filter((p) => p === 'a.md')).toHaveLength(1);
    await checkAll();
  });

  it('история подрезана (410) → полный ресинк без потерь', async () => {
    w = await mk([{ name: 'A', platform: 'windows' }, { name: 'B', platform: 'android' }]);
    w.device('A').write('a.md', '1');
    w.device('A').write('b.md', '2');
    await syncAll('A', 'B');
    w.device('A').write('c.md', '3');
    w.device('A').delete('a.md');
    await syncAll('A');
    // B «спал» месяц, а сервер тем временем вычистил корзину.
    w.tick(31 * 24 * 3600 * 1000);
    await runGc(w.db, w.store, w.vaultId, DEFAULT_GC, w.now());
    expect((await w.db.selectFrom('vaults').select('history_floor').executeTakeFirstOrThrow()).history_floor).toBeGreaterThan(0);
    await syncAll('B');
    expect(w.device('B').files()).toEqual(['b.md', 'c.md']);
    await checkAll();
  });

  it('устройство подключается к vault, где уже есть данные, а у него — своя копия', async () => {
    w = await mk([{ name: 'A', platform: 'windows' }]);
    w.device('A').write('same.md', 'одинаково');
    w.device('A').write('differs.md', 'версия A');
    await syncAll('A');
    const b = await w.addDevice({ name: 'B', platform: 'android' });
    b.write('same.md', 'одинаково');
    b.write('differs.md', 'версия B');
    b.write('only-b.md', 'только B');
    await syncAll('B', 'A');
    expect(b.read('same.md')).toBe('одинаково');
    expect(b.read('differs.md')).toBe('версия A');
    expect(b.conflicts).toHaveLength(1);
    expect(w.device('A').read('only-b.md')).toBe('только B');
    await checkAll();
  });

  it('первая большая синхронизация 600 мелких файлов: пакетный перенос и чекпоинты', async () => {
    w = await mk([{ name: 'A', platform: 'windows' }, { name: 'B', platform: 'android' }]);
    for (let i = 0; i < 600; i++) {
      const dir = `folder-${i % 10}`;
      w.device('A').write(`${dir}/note-${String(i).padStart(4, '0')}.md`, `# Заметка ${i}\nтекст строки ${i}`);
    }
    await syncAll('A', 'B');
    expect(w.device('B').files()).toHaveLength(600);
    expect(w.device('B').read('folder-5/note-0595.md')).toBe('# Заметка 595\nтекст строки 595');
    await checkAll();
  });

  it('обрыв после первого чекпоинта коммита (250 из 350 файлов) продолжает без дублей', async () => {
    w = await mk([{ name: 'A', platform: 'windows' }, { name: 'B', platform: 'android' }]);
    const devA = w.device('A');
    for (let i = 0; i < 350; i++) {
      devA.write(`n/item-${String(i).padStart(3, '0')}.md`, `body-${i}`);
    }
    let commits = 0;
    devA.faults.onBefore = (req) => {
      if (req.method === 'POST' && req.path.endsWith('/commit')) {
        commits++;
        if (commits === 2) throw new NetworkError('mid-push drop');
      }
    };

    await devA.runner.runOnce();
    expect(devA.runner.status().state).toBe('offline');
    // Первый чекпоинт из 250 файлов уже зафиксирован на сервере и в локальном состоянии.
    expect(await devA.state.settings.get('lastSeq')).toBe(250);
    expect(devA.state.snapshot.map.size).toBe(250);

    devA.faults.onBefore = undefined;
    await syncAll('A', 'B');
    expect(w.device('B').files()).toHaveLength(350);
    expect((await serverPaths('oplog')).filter((p) => p.startsWith('n/'))).toHaveLength(350);
    await checkAll();
  });

  it('чекпоинт продвигает lastSeq даже при неалфавитном порядке и защищает правку во время скачивания', async () => {
    w = await mk([{ name: 'A', platform: 'windows' }, { name: 'B', platform: 'android' }]);
    const devA = w.device('A');
    const devB = w.device('B');
    for (let i = 0; i < 4; i++) devA.write(`z-${i}.md`, `remote-${i}`);
    await syncAll('A');

    // Во время batch-get загрузки на B пользователь редактирует z-2.md прямо перед записью.
    let edited = false;
    devB.faults.onBefore = (req) => {
      if (!edited && req.path.endsWith('/blobs/batch-get')) {
        edited = true;
        devB.fs.userWrite('z-2.md', 'local concurrent edit', 1_700_000_999_000);
      }
    };
    await devB.runner.runOnce();
    devB.faults.onBefore = undefined;
    expect(edited).toBe(true);
    // z-2.md не затёрся молча: создана conflict-копия с локальной правкой.
    expect(devB.conflicts.some((c) => c.path === 'z-2.md')).toBe(true);
    await syncAll('B', 'A');
    await checkAll();
  });
});
}
