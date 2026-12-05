import { assertConverged, assertNothingLost, assertServerConsistent } from './invariants.js';
import type { LoggerPort } from '@sync-cmd/engine';
import { createWorld, type DevicePlatform, type World } from './world.js';

/** Детерминированный ГПСЧ: один seed — один сценарий, воспроизводимый в любой момент. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type StepAction = 'write' | 'append' | 'delete' | 'rename' | 'renameDir' | 'offline' | 'online' | 'sync' | 'crash' | 'flaky' | 'stable';
export interface Step { device: string; action: StepAction; path?: string; to?: string; text?: string }

const NAMES = ['Заметка.md', 'заметка.md', 'Идеи.md', 'Дневник.md', 'йога.md', 'Ёлка.md', 'todo.md', 'README.md', 'план.md', 'Сцена 1.md', 'notes.txt', 'data.json'];
const DIRS = ['', 'Проекты', 'Архив'];
const WORDS = ['молоко', 'хлеб', 'сыр', 'яблоки', 'встреча', 'идея', 'важно', 'позже', 'сделано', 'вопрос'];
const WEIGHTS: [StepAction, number][] = [['write', 30], ['append', 20], ['delete', 10], ['rename', 10], ['renameDir', 5], ['offline', 5], ['online', 5], ['sync', 15], ['crash', 3], ['flaky', 4], ['stable', 4]];

export function generateScenario(seed: number, steps = 60, devices = 3): Step[] {
  const rnd = mulberry32(seed);
  const pick = <T>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)]!;
  const names = Array.from({ length: devices }, (_, i) => `D${i + 1}`);
  const total = WEIGHTS.reduce((s, [, w]) => s + w, 0);
  const out: Step[] = [];
  for (let i = 0; i < steps; i++) {
    let r = rnd() * total;
    let action: StepAction = 'write';
    for (const [a, w] of WEIGHTS) { if (r < w) { action = a; break; } r -= w; }
    const device = pick(names);
    const dir = pick(DIRS);
    const path = (dir ? `${dir}/` : '') + pick(NAMES);
    const step: Step = { device, action };
    if (action === 'write' || action === 'append' || action === 'delete' || action === 'rename') step.path = path;
    if (action === 'write' || action === 'append') {
      const n = 1 + Math.floor(rnd() * 4);
      step.text = Array.from({ length: n }, (_, k) => `${pick(WORDS)} ${seed}-${i}-${k}`).join('\n') + '\n';
    }
    if (action === 'rename') { const d2 = pick(DIRS); step.to = (d2 ? `${d2}/` : '') + pick(NAMES); }
    if (action === 'renameDir') { step.path = pick(DIRS.slice(1)); step.to = `${step.path}-${i}`; }
    out.push(step);
  }
  return out;
}

const DEFAULT_PLATFORMS: DevicePlatform[] = ['windows', 'android', 'macos'];

/** Выполняет шаги; в конце — все онлайн, три круга синхронизаций, инварианты. */
export async function runScenario(steps: Step[], platforms: DevicePlatform[] = DEFAULT_PLATFORMS, opts: { log?: LoggerPort; dump?: boolean; e2ee?: boolean } = {}): Promise<void> {
  const names = [...new Set(steps.map((s) => s.device))].sort();
  const w = await createWorld({ devices: names.map((n, i) => ({ name: n, platform: platforms[i % platforms.length]! })), log: opts.log, e2ee: opts.e2ee });
  try {
    for (const s of steps) {
      opts.log?.info(`STEP ${JSON.stringify(s)}`);
      await applyStep(w, s);
    }
    for (const d of w.devices) { d.online(); d.faults.dropEveryNth = undefined; d.faults.dropAfter = false; }
    for (let round = 0; round < 3; round++) for (const d of w.devices) { opts.log?.info(`FINAL SYNC ${d.name} round ${round}`); await d.sync(); }
    if (opts.dump) await dumpWorld(w);
    assertConverged(w.devices);
    await assertNothingLost(w);
    await assertServerConsistent(w);
  } finally {
    await w.closeWorld();
  }
}

export async function dumpWorld(w: World): Promise<void> {
  for (const d of w.devices) {
    console.log(`--- ${d.name} (${d.platform})`);
    for (const [p, b] of [...d.fs.snapshotAll()].sort()) console.log(`  ${JSON.stringify(p.normalize('NFC'))} ${Buffer.from(b).toString('hex').slice(0, 12)} ${JSON.stringify(new TextDecoder().decode(b).slice(0, 30))}`);
  }
  console.log('--- server entries');
  for (const e of await w.db.selectFrom('entries').select(['path', 'deleted', 'hash', 'seq']).orderBy('path').execute()) console.log(`  ${JSON.stringify(e.path)} del=${e.deleted} seq=${e.seq} ${e.hash?.slice(0, 12)}`);
}

async function applyStep(w: World, s: Step): Promise<void> {
  const d = w.device(s.device);
  switch (s.action) {
    case 'write': d.write(s.path!, s.text!); break;
    case 'append': {
      const cur = d.read(s.path!);
      if (cur !== null) d.write(s.path!, cur + s.text!);
      else d.write(s.path!, s.text!);
      break;
    }
    case 'delete': if (d.has(s.path!)) d.delete(s.path!); break;
    case 'rename': if (d.has(s.path!) && !d.has(s.to!) && !(await d.fs.stat(s.to!))) d.rename(s.path!, s.to!); break;
    case 'renameDir': if ((await d.fs.stat(s.path!))?.kind === 'dir' && !(await d.fs.stat(s.to!))) d.rename(s.path!, s.to!); break;
    case 'offline': d.offline(); break;
    case 'online': d.online(); break;
    // Ненадёжная сеть: каждый третий запрос падает уже после того, как дошёл до сервера.
    case 'flaky': d.faults.dropEveryNth = 3; d.faults.dropAfter = true; break;
    case 'stable': d.faults.dropEveryNth = undefined; d.faults.dropAfter = false; break;
    case 'sync': await d.sync(); break;
    case 'crash': await d.restart(); break;
  }
}

/** Дельта-дебаггинг по шагам: убираем всё, без чего сценарий всё ещё падает. */
export async function minimize(steps: Step[], fails: (s: Step[]) => Promise<boolean>): Promise<Step[]> {
  let current = steps;
  let chunk = Math.max(1, Math.floor(current.length / 2));
  while (chunk >= 1) {
    let reduced = false;
    for (let i = 0; i + chunk <= current.length; ) {
      const candidate = [...current.slice(0, i), ...current.slice(i + chunk)];
      if (candidate.length > 0 && (await fails(candidate))) { current = candidate; reduced = true; }
      else i += chunk;
    }
    if (!reduced) chunk = Math.floor(chunk / 2);
  }
  return current;
}
