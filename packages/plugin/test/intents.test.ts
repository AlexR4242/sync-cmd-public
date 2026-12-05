import { describe, expect, it } from 'vitest';
import {
  SELF_ID,
  bootstrapEntries,
  detectChanges,
  mergeIntents,
  nextStamp,
  parseIntentFile,
  planActions,
  type Availability,
  type IntentFile,
} from '../src/settingsSync/intents.js';

const file = (device: string, entries: IntentFile['entries']): IntentFile => ({ version: 1, device, name: device, entries });
const avail = (over: Partial<Availability> = {}): Availability => ({
  installed: new Map([['dataview', { desktopOnly: false }], ['kanban', { desktopOnly: false }], ['excalidraw', { desktopOnly: true }]]),
  coreIds: new Set(['graph', 'backlink', 'sync']),
  mobile: false,
  ...over,
});
const state = (plugins: string[], core: string[] = []) => ({ plugins: new Set(plugins), core: new Set(core) });

describe('слияние намерений устройств', () => {
  it('по каждому плагину побеждает самое позднее намерение', () => {
    const eff = mergeIntents([
      file('pc', { 'plugin:dataview': { on: true, at: 10 }, 'plugin:kanban': { on: true, at: 30 } }),
      file('phone', { 'plugin:dataview': { on: false, at: 20 }, 'plugin:kanban': { on: false, at: 5 } }),
    ]);
    expect(eff.get('plugin:dataview')).toMatchObject({ on: false, device: 'phone' });
    expect(eff.get('plugin:kanban')).toMatchObject({ on: true, device: 'pc' });
  });

  it('при равном времени решает устройство — одинаково на всех устройствах', () => {
    const a = file('aaa', { 'plugin:dataview': { on: true, at: 7 } });
    const b = file('bbb', { 'plugin:dataview': { on: false, at: 7 } });
    expect(mergeIntents([a, b]).get('plugin:dataview')?.on).toBe(false);
    expect(mergeIntents([b, a]).get('plugin:dataview')?.on).toBe(false);
  });

  it('битые и чужие файлы пропускаются, а не роняют синхронизацию', () => {
    expect(parseIntentFile('не json')).toBeNull();
    expect(parseIntentFile('{"version":2,"device":"x","entries":{}}')).toBeNull();
    expect(parseIntentFile('{"version":1,"device":"x","entries":{"plugin:a":{"on":"yes","at":1}}}')?.entries).toEqual({});
    expect(parseIntentFile('{"version":1,"device":"x","name":"X","entries":{"plugin:a":{"on":true,"at":3}}}')?.entries).toEqual({ 'plugin:a': { on: true, at: 3 } });
  });
});

describe('ручные переключения на устройстве', () => {
  it('включили и выключили — два намерения; себя не трогаем', () => {
    const known = state(['dataview', SELF_ID], ['graph']);
    const current = state(['kanban', SELF_ID], ['graph', 'backlink']);
    expect(detectChanges(known, current)).toEqual([
      { key: 'core:backlink', on: true },
      { key: 'plugin:dataview', on: false },
      { key: 'plugin:kanban', on: true },
    ]);
    expect(detectChanges(state(['dataview']), state(['dataview', SELF_ID]))).toEqual([]);
  });

  it('новая отметка времени всегда позже всего, что устройство уже видело — даже если часы отстают', () => {
    expect(nextStamp(1000, 0)).toBe(1000);
    expect(nextStamp(1000, 5000)).toBe(5001);
  });
});

describe('первый запуск: снимок состояния устройства', () => {
  // Снимок только добавляет: выключенное на новом устройстве — не решение пользователя, а просто
  // «ещё не включали». Иначе телефон, обновлённый раньше ПК, выключил бы плагины на ПК.
  it('в снимке только включённое, кроме Sync.CMD и Obsidian Sync', () => {
    const entries = bootstrapEntries(state(['dataview', SELF_ID], ['graph', 'sync']), avail());
    expect(entries).toEqual([
      { key: 'core:graph', on: true },
      { key: 'plugin:dataview', on: true },
    ]);
  });
});

describe('план действий', () => {
  const eff = (entries: IntentFile['entries']) => mergeIntents([file('pc', entries)]);

  it('включает установленное, выключает лишнее, Sync.CMD не выключает никогда', () => {
    const plan = planActions(
      eff({ 'plugin:kanban': { on: true, at: 1 }, 'plugin:dataview': { on: false, at: 1 }, [`plugin:${SELF_ID}`]: { on: false, at: 1 } }),
      state(['dataview', SELF_ID]),
      avail(),
    );
    expect(plan.enablePlugins).toEqual(['kanban']);
    expect(plan.disablePlugins).toEqual(['dataview']);
  });

  it('не установленный плагин ждёт своей папки, а не вычёркивается', () => {
    const plan = planActions(eff({ 'plugin:calendar': { on: true, at: 1 } }), state([]), avail());
    expect(plan.enablePlugins).toEqual([]);
    expect(plan.waiting).toEqual(['calendar']);
  });

  it('плагин «только для компьютера» на телефоне пропускается молча', () => {
    const plan = planActions(eff({ 'plugin:excalidraw': { on: true, at: 1 } }), state([]), avail({ mobile: true }));
    expect(plan.enablePlugins).toEqual([]);
    expect(plan.waiting).toEqual([]);
    expect(planActions(eff({ 'plugin:excalidraw': { on: true, at: 1 } }), state([]), avail()).enablePlugins).toEqual(['excalidraw']);
  });

  it('встроенные: только существующие на устройстве, Obsidian Sync не трогаем', () => {
    const plan = planActions(
      eff({ 'core:graph': { on: false, at: 1 }, 'core:backlink': { on: true, at: 1 }, 'core:canvas': { on: true, at: 1 }, 'core:sync': { on: true, at: 1 } }),
      state([], ['graph']),
      avail(),
    );
    expect(plan.enableCore).toEqual(['backlink']);
    expect(plan.disableCore).toEqual(['graph']);
  });
});
